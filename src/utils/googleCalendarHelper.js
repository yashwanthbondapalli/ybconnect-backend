// backend/src/utils/googleCalendarHelper.js
const axios = require('axios');
const crypto = require('crypto');
const Profile = require('../models/Profile');

const GOOGLE_AUTH_BASE = 'https://accounts.google.com/o/oauth2/v2/auth';
const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token';
const GOOGLE_REVOKE_URL = 'https://oauth2.googleapis.com/revoke';
const GOOGLE_USERINFO_URL = 'https://www.googleapis.com/oauth2/v2/userinfo';
const GOOGLE_CALENDAR_API = 'https://www.googleapis.com/calendar/v3';

const GOOGLE_SCOPES = [
  'https://www.googleapis.com/auth/calendar.freebusy',
  'https://www.googleapis.com/auth/calendar.events.owned',
  'https://www.googleapis.com/auth/userinfo.email',
];

const getOAuthConfig = () => ({
  clientId: (process.env.GOOGLE_CALENDAR_CLIENT_ID || '').trim(),
  clientSecret: (process.env.GOOGLE_CALENDAR_CLIENT_SECRET || '').trim(),
  redirectUri: (process.env.GOOGLE_CALENDAR_REDIRECT_URI || '').trim(),
});

const isGoogleCalendarConfigured = () => {
  const { clientId, clientSecret, redirectUri } = getOAuthConfig();
  return Boolean(clientId && clientSecret && redirectUri);
};

// ============================================================================
// 1. TOKEN ENCRYPTION (AES-256-GCM) & SIGNED OAUTH STATE (CSRF PROTECTION)
// ============================================================================
const getEncryptionKey = () => {
  const rawSecret =
    process.env.GOOGLE_CALENDAR_TOKEN_SECRET ||
    process.env.JWT_SECRET ||
    process.env.GOOGLE_CALENDAR_CLIENT_SECRET ||
    'ybc_default_calendar_key';
  return crypto.createHash('sha256').update(rawSecret).digest();
};

const encryptToken = (plainText) => {
  if (!plainText || typeof plainText !== 'string') return '';
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', getEncryptionKey(), iv);
  const encrypted = Buffer.concat([
    cipher.update(plainText, 'utf8'),
    cipher.final(),
  ]);
  const authTag = cipher.getAuthTag();
  return `${iv.toString('hex')}:${authTag.toString('hex')}:${encrypted.toString('hex')}`;
};

const decryptToken = (cipherPayload) => {
  if (!cipherPayload || typeof cipherPayload !== 'string') return '';
  const parts = cipherPayload.split(':');
  if (parts.length !== 3) return '';
  try {
    const iv = Buffer.from(parts[0], 'hex');
    const authTag = Buffer.from(parts[1], 'hex');
    const encrypted = Buffer.from(parts[2], 'hex');
    const decipher = crypto.createDecipheriv('aes-256-gcm', getEncryptionKey(), iv);
    decipher.setAuthTag(authTag);
    return Buffer.concat([decipher.update(encrypted), decipher.final()]).toString('utf8');
  } catch {
    return '';
  }
};

const signOAuthState = (userId) => {
  const payload = Buffer.from(
    JSON.stringify({ userId: String(userId), ts: Date.now() })
  ).toString('base64url');
  const sig = crypto
    .createHmac('sha256', getEncryptionKey())
    .update(payload)
    .digest('base64url');
  return `${payload}.${sig}`;
};

const verifyOAuthState = (stateStr) => {
  if (!stateStr || typeof stateStr !== 'string' || !stateStr.includes('.')) {
    return null;
  }
  const [payload, sig] = stateStr.split('.');
  const expectedSig = crypto
    .createHmac('sha256', getEncryptionKey())
    .update(payload)
    .digest('base64url');

  const sigBuf = Buffer.from(sig, 'utf8');
  const expBuf = Buffer.from(expectedSig, 'utf8');
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
    return null;
  }

  try {
    const parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    // State expires after 15 minutes
    if (!parsed?.userId || !parsed?.ts || Date.now() - parsed.ts > 15 * 60 * 1000) {
      return null;
    }
    return String(parsed.userId);
  } catch {
    return null;
  }
};

// ============================================================================
// 2. OAUTH URL BUILDER, CODE EXCHANGE & AUTO-REFRESH
// ============================================================================
const buildGoogleAuthUrl = (userId) => {
  const { clientId, redirectUri } = getOAuthConfig();
  const state = signOAuthState(userId);

  const params = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri,
    response_type: 'code',
    scope: GOOGLE_SCOPES.join(' '),
    access_type: 'offline',
    prompt: 'consent',
    include_granted_scopes: 'true',
    state,
  });

  return `${GOOGLE_AUTH_BASE}?${params.toString()}`;
};

const exchangeCodeForTokens = async (code) => {
  const { clientId, clientSecret, redirectUri } = getOAuthConfig();
  const params = new URLSearchParams({
    code: String(code),
    client_id: clientId,
    client_secret: clientSecret,
    redirect_uri: redirectUri,
    grant_type: 'authorization_code',
  });

  const res = await axios.post(GOOGLE_TOKEN_URL, params.toString(), {
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    timeout: 8000,
  });
  return res.data; // { access_token, refresh_token, expires_in, scope, token_type }
};

const fetchGoogleUserEmail = async (accessToken) => {
  try {
    const res = await axios.get(GOOGLE_USERINFO_URL, {
      headers: { Authorization: `Bearer ${accessToken}` },
      timeout: 5000,
    });
    return res.data?.email || '';
  } catch {
    return '';
  }
};

const revokeGoogleToken = async (encryptedToken) => {
  const plain = decryptToken(encryptedToken);
  if (!plain) return;
  try {
    await axios.post(
      GOOGLE_REVOKE_URL,
      new URLSearchParams({ token: plain }).toString(),
      {
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        timeout: 5000,
      }
    );
  } catch {
    // Best-effort revoke
  }
};

// Returns a valid Google access token, refreshing automatically if expired
const getValidAccessToken = async (profile) => {
  const gc = profile?.googleCalendar;
  if (!gc?.isConnected || !gc?.refreshToken) return null;

  const existingAccess = decryptToken(gc.accessToken);
  const expiryMs = gc.tokenExpiry ? new Date(gc.tokenExpiry).getTime() : 0;

  // Still valid for at least 2 more minutes
  if (existingAccess && expiryMs - Date.now() > 2 * 60 * 1000) {
    return existingAccess;
  }

  const refreshToken = decryptToken(gc.refreshToken);
  if (!refreshToken) return null;

  const { clientId, clientSecret } = getOAuthConfig();
  try {
    const params = new URLSearchParams({
      client_id: clientId,
      client_secret: clientSecret,
      refresh_token: refreshToken,
      grant_type: 'refresh_token',
    });

    const res = await axios.post(GOOGLE_TOKEN_URL, params.toString(), {
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      timeout: 6000,
    });

    const newAccess = res.data?.access_token;
    const expiresIn = Number(res.data?.expires_in) || 3500;
    if (!newAccess) return null;

    const newExpiry = new Date(Date.now() + expiresIn * 1000);
    await Profile.updateOne(
      { _id: profile._id },
      {
        $set: {
          'googleCalendar.accessToken': encryptToken(newAccess),
          'googleCalendar.tokenExpiry': newExpiry,
          'googleCalendar.lastSyncedAt': new Date(),
        },
      }
    );

    return newAccess;
  } catch (err) {
    const errCode = err?.response?.data?.error;
    // If mentor revoked access in Google settings, disconnect cleanly
    if (errCode === 'invalid_grant') {
      await Profile.updateOne(
        { _id: profile._id },
        {
          $set: {
            'googleCalendar.isConnected': false,
            'googleCalendar.accessToken': '',
            'googleCalendar.refreshToken': '',
            'googleCalendar.tokenExpiry': null,
          },
        }
      ).catch(() => {});
    }
    return null;
  }
};

// ============================================================================
// 3. BUSY-TIME CHECKER (HIDES CONFLICTING SLOTS — NEVER READS PRIVATE TITLES)
// ============================================================================
const getBusyIntervals = async (profile, timeMinIso, timeMaxIso) => {
  try {
    if (!isGoogleCalendarConfigured() || !profile?.googleCalendar?.isConnected) {
      return [];
    }

    const accessToken = await getValidAccessToken(profile);
    if (!accessToken) return [];

    const calendarId = profile.googleCalendar.calendarId || 'primary';
    const res = await axios.post(
      `${GOOGLE_CALENDAR_API}/freeBusy`,
      {
        timeMin: timeMinIso,
        timeMax: timeMaxIso,
        timeZone: 'Asia/Kolkata',
        items: [{ id: calendarId }],
      },
      {
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
        },
        timeout: 3500, // Fast fail-open so slot loading never hangs
      }
    );

    const busyList = res.data?.calendars?.[calendarId]?.busy || [];
    return busyList
      .map((item) => ({
        startMs: new Date(item.start).getTime(),
        endMs: new Date(item.end).getTime(),
      }))
      .filter(
        (b) => Number.isFinite(b.startMs) && Number.isFinite(b.endMs) && b.endMs > b.startMs
      );
  } catch (err) {
    console.warn('⚠️ Google Calendar freeBusy fallback:', err?.message || err);
    return [];
  }
};

// ============================================================================
// 4. AUTO-CREATE, RESCHEDULE & DELETE YBC CALL EVENTS ON GOOGLE CALENDAR
// ============================================================================
const createCalendarEvent = async (
  profile,
  { topic, scheduledAt, durationMinutes, learnerName, learnerEmail, mentorName, requestId }
) => {
  try {
    if (!isGoogleCalendarConfigured() || !profile?.googleCalendar?.isConnected || !scheduledAt) {
      return null;
    }

    const accessToken = await getValidAccessToken(profile);
    if (!accessToken) return null;

    const startDate = new Date(scheduledAt);
    const durMins = Number(durationMinutes) || 30;
    const endDate = new Date(startDate.getTime() + durMins * 60 * 1000);
    const calendarId = encodeURIComponent(profile.googleCalendar.calendarId || 'primary');

    const eventBody = {
      summary: `YBC 1:1 Call: ${topic || 'Mentorship Session'} (${learnerName || 'Learner'})`,
      description: [
        `Booked via YB Connect (Your Bridge to Connect)`,
        `Mentor: ${mentorName || 'Mentor'}`,
        `Learner: ${learnerName || 'Learner'}`,
        `Duration: ${durMins} Minutes`,
        `Booking Ref: #${String(requestId || '').slice(-6).toUpperCase()}`,
        ``,
        `How to join: Open the YB Connect app → Bookings tab 5 minutes before start time (or copy the Laptop Link inside Bookings).`,
      ].join('\n'),
      start: {
        dateTime: startDate.toISOString(),
        timeZone: 'Asia/Kolkata',
      },
      end: {
        dateTime: endDate.toISOString(),
        timeZone: 'Asia/Kolkata',
      },
      reminders: {
        useDefault: false,
        overrides: [
          { method: 'popup', minutes: 30 },
          { method: 'popup', minutes: 10 },
        ],
      },
    };

    if (learnerEmail && typeof learnerEmail === 'string' && learnerEmail.includes('@')) {
      eventBody.attendees = [{ email: learnerEmail.trim(), displayName: learnerName || 'Learner' }];
    }

    const res = await axios.post(
      `${GOOGLE_CALENDAR_API}/calendars/${calendarId}/events?sendUpdates=all`,
      eventBody,
      {
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
        },
        timeout: 6000,
      }
    );

    return res.data?.id || null;
  } catch (err) {
    console.warn('⚠️ Google Calendar createEvent failed:', err?.response?.data || err?.message);
    return null;
  }
};

const updateCalendarEvent = async (profile, eventId, { scheduledAt, durationMinutes, topic }) => {
  try {
    if (!eventId || !profile?.googleCalendar?.isConnected || !scheduledAt) return false;
    const accessToken = await getValidAccessToken(profile);
    if (!accessToken) return false;

    const startDate = new Date(scheduledAt);
    const durMins = Number(durationMinutes) || 30;
    const endDate = new Date(startDate.getTime() + durMins * 60 * 1000);
    const calendarId = encodeURIComponent(profile.googleCalendar.calendarId || 'primary');

    const patchBody = {
      start: { dateTime: startDate.toISOString(), timeZone: 'Asia/Kolkata' },
      end: { dateTime: endDate.toISOString(), timeZone: 'Asia/Kolkata' },
    };
    if (topic) {
      patchBody.summary = `YBC 1:1 Call (Rescheduled): ${topic}`;
    }

    await axios.patch(
      `${GOOGLE_CALENDAR_API}/calendars/${calendarId}/events/${encodeURIComponent(
        eventId
      )}?sendUpdates=all`,
      patchBody,
      {
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
        },
        timeout: 6000,
      }
    );

    return true;
  } catch (err) {
    console.warn('⚠️ Google Calendar updateEvent failed:', err?.response?.data || err?.message);
    return false;
  }
};

const deleteCalendarEvent = async (profile, eventId) => {
  try {
    if (!eventId || !profile?.googleCalendar?.isConnected) return false;
    const accessToken = await getValidAccessToken(profile);
    if (!accessToken) return false;

    const calendarId = encodeURIComponent(profile.googleCalendar.calendarId || 'primary');
    await axios.delete(
      `${GOOGLE_CALENDAR_API}/calendars/${calendarId}/events/${encodeURIComponent(
        eventId
      )}?sendUpdates=all`,
      {
        headers: { Authorization: `Bearer ${accessToken}` },
        timeout: 6000,
      }
    );
    return true;
  } catch (err) {
    console.warn('⚠️ Google Calendar deleteEvent failed:', err?.response?.data || err?.message);
    return false;
  }
};

module.exports = {
  isGoogleCalendarConfigured,
  encryptToken,
  decryptToken,
  buildGoogleAuthUrl,
  verifyOAuthState,
  exchangeCodeForTokens,
  fetchGoogleUserEmail,
  revokeGoogleToken,
  getBusyIntervals,
  createCalendarEvent,
  updateCalendarEvent,
  deleteCalendarEvent,
};