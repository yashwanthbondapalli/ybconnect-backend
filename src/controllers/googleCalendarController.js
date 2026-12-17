// backend/src/controllers/googleCalendarController.js
const Profile = require('../models/Profile');
const {
  isGoogleCalendarConfigured,
  encryptToken,
  buildGoogleAuthUrl,
  verifyOAuthState,
  exchangeCodeForTokens,
  fetchGoogleUserEmail,
  revokeGoogleToken,
} = require('../utils/googleCalendarHelper');

const renderCallbackHtml = ({ success, title, message }) => `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${title} — YB Connect</title>
</head>
<body style="margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#F8F7FC;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;padding:24px;">
  <div style="max-width:420px;width:100%;background:#FFFFFF;border:1px solid #E9E5F5;border-radius:24px;padding:32px 24px;text-align:center;box-shadow:0 10px 30px rgba(30,27,75,0.08);">
    <div style="width:60px;height:60px;border-radius:30px;margin:0 auto 16px;display:flex;align-items:center;justify-content:center;font-size:28px;background:${
      success ? '#ECFDF5' : '#FEF2F2'
    };color:${success ? '#059669' : '#DC2626'};">
      ${success ? '✓' : '!'}
    </div>
    <h1 style="margin:0 0 10px;font-size:21px;color:#1E1B4B;font-weight:800;">${title}</h1>
    <p style="margin:0 0 22px;font-size:14px;line-height:1.6;color:#475569;">${message}</p>
    <div style="display:inline-block;background:#5B3CE6;color:#FFFFFF;font-weight:700;font-size:13px;padding:12px 22px;border-radius:20px;">
      Return to the YB Connect App
    </div>
    <p style="margin:14px 0 0;font-size:12px;color:#94A3B8;">You can safely close this browser tab now.</p>
  </div>
</body>
</html>`;

// @desc    Generate signed Google OAuth consent URL for logged-in mentor
// @route   GET /api/v1/google-calendar/auth-url
exports.getAuthUrl = async (req, res) => {
  try {
    if (!isGoogleCalendarConfigured()) {
      return res.status(503).json({
        success: false,
        error: 'Google Calendar integration is not configured on the server yet.',
      });
    }

    const url = buildGoogleAuthUrl(req.user._id || req.user.id);
    return res.status(200).json({
      success: true,
      url,
    });
  } catch (error) {
    console.error('Google Calendar getAuthUrl error:', error.message);
    return res.status(500).json({
      success: false,
      error: 'Could not start Google Calendar connection.',
    });
  }
};

// @desc    Handle Google OAuth redirect, store encrypted tokens on Profile
// @route   GET /api/v1/google-calendar/callback
exports.handleOAuthCallback = async (req, res) => {
  try {
    const { code, state, error } = req.query || {};

    if (error) {
      return res.status(200).send(
        renderCallbackHtml({
          success: false,
          title: 'Connection Cancelled',
          message:
            'You did not grant Google Calendar permission. You can connect anytime from Edit Profile inside YB Connect.',
        })
      );
    }

    const userId = verifyOAuthState(state);
    if (!userId || !code) {
      return res.status(400).send(
        renderCallbackHtml({
          success: false,
          title: 'Session Expired',
          message:
            'This Google connection link expired or was invalid. Please go back to YB Connect and tap Connect Google Calendar again.',
        })
      );
    }

    const tokens = await exchangeCodeForTokens(code);
    if (!tokens?.access_token) {
      throw new Error('Google did not return an access token.');
    }

    const googleEmail = await fetchGoogleUserEmail(tokens.access_token);
    const existingProfile = await Profile.findOne({ user: userId }).select('googleCalendar');

    const encryptedRefresh = tokens.refresh_token
      ? encryptToken(tokens.refresh_token)
      : existingProfile?.googleCalendar?.refreshToken || '';

    if (!encryptedRefresh) {
      return res.status(400).send(
        renderCallbackHtml({
          success: false,
          title: 'Refresh Permission Needed',
          message:
            'Please try connecting again and approve offline access so YB Connect can automatically hide busy slots.',
        })
      );
    }

    const expiresInSec = Number(tokens.expires_in) || 3500;
    const now = new Date();

    await Profile.findOneAndUpdate(
      { user: userId },
      {
        $set: {
          'googleCalendar.isConnected': true,
          'googleCalendar.email': googleEmail || existingProfile?.googleCalendar?.email || '',
          'googleCalendar.calendarId': 'primary',
          'googleCalendar.accessToken': encryptToken(tokens.access_token),
          'googleCalendar.refreshToken': encryptedRefresh,
          'googleCalendar.tokenExpiry': new Date(now.getTime() + expiresInSec * 1000),
          'googleCalendar.connectedAt': existingProfile?.googleCalendar?.connectedAt || now,
          'googleCalendar.lastSyncedAt': now,
        },
        $setOnInsert: { role: 'student' },
      },
      { upsert: true, setDefaultsOnInsert: true }
    );

    return res.status(200).send(
      renderCallbackHtml({
        success: true,
        title: 'Google Calendar Connected!',
        message: `${
          googleEmail ? `Synced with ${googleEmail}. ` : ''
        }Busy times on your Google Calendar will now be hidden automatically, and confirmed YBC calls will be added to your calendar.`,
      })
    );
  } catch (err) {
    console.error('Google Calendar OAuth Callback Error:', err?.response?.data || err.message);
    return res.status(500).send(
      renderCallbackHtml({
        success: false,
        title: 'Could Not Connect',
        message:
          'Something went wrong while linking Google Calendar. Please close this tab and try again in the YB Connect app.',
      })
    );
  }
};

// @desc    Get current mentor's Google Calendar sync status
// @route   GET /api/v1/google-calendar/status
exports.getStatus = async (req, res) => {
  try {
    const profile = await Profile.findOne({ user: req.user._id || req.user.id })
      .select('googleCalendar.isConnected googleCalendar.email googleCalendar.connectedAt googleCalendar.lastSyncedAt')
      .lean();

    const gc = profile?.googleCalendar || {};
    return res.status(200).json({
      success: true,
      data: {
        configured: isGoogleCalendarConfigured(),
        isConnected: Boolean(gc.isConnected),
        email: gc.email || '',
        connectedAt: gc.connectedAt || null,
        lastSyncedAt: gc.lastSyncedAt || null,
      },
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      error: 'Could not check Google Calendar status.',
    });
  }
};

// @desc    Revoke Google tokens & disconnect Google Calendar
// @route   DELETE /api/v1/google-calendar/disconnect
exports.disconnectCalendar = async (req, res) => {
  try {
    const userId = req.user._id || req.user.id;
    const profile = await Profile.findOne({ user: userId }).select('googleCalendar');

    if (profile?.googleCalendar?.refreshToken) {
      await revokeGoogleToken(profile.googleCalendar.refreshToken);
    } else if (profile?.googleCalendar?.accessToken) {
      await revokeGoogleToken(profile.googleCalendar.accessToken);
    }

    await Profile.updateOne(
      { user: userId },
      {
        $set: {
          'googleCalendar.isConnected': false,
          'googleCalendar.email': '',
          'googleCalendar.accessToken': '',
          'googleCalendar.refreshToken': '',
          'googleCalendar.tokenExpiry': null,
          'googleCalendar.lastSyncedAt': null,
        },
      }
    );

    return res.status(200).json({
      success: true,
      message: 'Google Calendar disconnected.',
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      error: 'Could not disconnect Google Calendar.',
    });
  }
};