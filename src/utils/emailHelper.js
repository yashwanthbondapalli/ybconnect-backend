// backend/src/utils/emailHelper.js
const DAILY_BREVO_LIMIT = Number(process.env.BREVO_DAILY_LIMIT) || 300;
const CRITICAL_RESERVE_THRESHOLD = Math.max(50, DAILY_BREVO_LIMIT - 40); // Pause non-critical at 260/day (Brevo-only mode)
const BREVO_FAILOVER_THRESHOLD = Math.max(60, DAILY_BREVO_LIMIT - 10);   // Fail over at 290/day before Brevo queues

const SENDER_NAME = 'YB Connect';
const SENDER_EMAIL = process.env.EMAIL_FROM || 'noreply@ybconnect.in';

// Zoho India data center default (override with https://api.zeptomail.com/v1.1/email if using a US/Global Zoho account)
const ZEPTOMAIL_ENDPOINT =
  process.env.ZEPTOMAIL_API_URL || 'https://api.zeptomail.in/v1.1/email';

const getTodayIST = () =>
  new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date());

// Daily tracker synced with Brevo's (GMT+05:30) Kolkata timezone
let dailyTracker = {
  dateKey: getTodayIST(),
  brevoSentCount: 0,
  resendSentCount: 0,
  zeptoSentCount: 0,
  warned80: false,
  warnedReserve: false,
};

const refreshDailyBucket = () => {
  const todayIST = getTodayIST();
  if (dailyTracker.dateKey !== todayIST) {
    dailyTracker = {
      dateKey: todayIST,
      brevoSentCount: 0,
      resendSentCount: 0,
      zeptoSentCount: 0,
      warned80: false,
      warnedReserve: false,
    };
  }
};

const isCriticalSubject = (subject) => {
  return /(otp|verify|verification|reset|password|refund|payment|activated|receipt)/i.test(
    subject
  );
};

// ============================================================================
// PROVIDER 1: BREVO (300/day Free)
// ============================================================================
const sendViaBrevo = async ({ to, subject, textContent }) => {
  const apiKey = process.env.BREVO_API_KEY;
  if (!apiKey) throw new Error('BREVO_API_KEY is missing');

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 10000);

  try {
    const response = await fetch('https://api.brevo.com/v3/smtp/email', {
      method: 'POST',
      headers: {
        accept: 'application/json',
        'api-key': apiKey,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        sender: { name: SENDER_NAME, email: SENDER_EMAIL },
        to: [{ email: to }],
        subject,
        textContent,
      }),
      signal: controller.signal,
    });

    const rawText = await response.text();
    let data = {};
    try {
      data = JSON.parse(rawText || '{}');
    } catch {
      data = { message: rawText.slice(0, 200) };
    }

    if (response.ok && data.messageId) {
      dailyTracker.brevoSentCount += 1;

      if (
        !dailyTracker.warned80 &&
        dailyTracker.brevoSentCount >= Math.floor(DAILY_BREVO_LIMIT * 0.8)
      ) {
        dailyTracker.warned80 = true;
        console.warn(
          `⚠️ BREVO 80% ALERT: ${dailyTracker.brevoSentCount}/${DAILY_BREVO_LIMIT} emails sent today (${dailyTracker.dateKey} IST).`
        );
      }
      return true;
    }

    console.error('❌ BREVO API REJECTED EMAIL:', response.status, data);
    throw new Error(data.message || `Brevo rejected email (${response.status})`);
  } finally {
    clearTimeout(timeoutId);
  }
};

// ============================================================================
// PROVIDER 2: RESEND (100/day, 3,000/mo Free — Optional Backup / OTP Lane)
// ============================================================================
const sendViaResend = async ({ to, subject, textContent }) => {
  const apiKey = process.env.RESEND_API_KEY;
  if (!apiKey) throw new Error('RESEND_API_KEY is not configured');

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 10000);

  try {
    const response = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        from: `${SENDER_NAME} <${SENDER_EMAIL}>`,
        to: [to],
        subject,
        text: textContent,
      }),
      signal: controller.signal,
    });

    const rawText = await response.text();
    let data = {};
    try {
      data = JSON.parse(rawText || '{}');
    } catch {
      data = { message: rawText.slice(0, 200) };
    }

    if (response.ok && data.id) {
      dailyTracker.resendSentCount += 1;
      return true;
    }

    console.error('❌ RESEND API REJECTED EMAIL:', response.status, data);
    throw new Error(data.message || `Resend rejected email (${response.status})`);
  } finally {
    clearTimeout(timeoutId);
  }
};

// ============================================================================
// PROVIDER 3: ZOHO ZEPTOMAIL (Pay-As-You-Go — ₹150 per 10,000 Transactional Emails)
// ============================================================================
const sendViaZeptoMail = async ({ to, subject, textContent }) => {
  const rawKey = (process.env.ZEPTOMAIL_API_KEY || '').trim();
  if (!rawKey) throw new Error('ZEPTOMAIL_API_KEY is not configured');

  // Auto-handle whether the pasted token already starts with "Zoho-enczapikey"
  const authHeader = /^Zoho-enczapikey\s+/i.test(rawKey)
    ? rawKey
    : `Zoho-enczapikey ${rawKey}`;

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 10000);

  try {
    const response = await fetch(ZEPTOMAIL_ENDPOINT, {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
        Authorization: authHeader,
      },
      body: JSON.stringify({
        from: {
          address: SENDER_EMAIL,
          name: SENDER_NAME,
        },
        to: [
          {
            email_address: {
              address: to,
            },
          },
        ],
        subject,
        textbody: textContent,
      }),
      signal: controller.signal,
    });

    const rawText = await response.text();
    let data = {};
    try {
      data = JSON.parse(rawText || '{}');
    } catch {
      data = { message: rawText.slice(0, 200) };
    }

    if (response.ok && (data.message === 'OK' || data.request_id || Array.isArray(data.data))) {
      dailyTracker.zeptoSentCount += 1;
      return true;
    }

    console.error('❌ ZEPTOMAIL API REJECTED EMAIL:', response.status, data);
    throw new Error(
      data?.error?.message || data?.message || `ZeptoMail rejected email (${response.status})`
    );
  } finally {
    clearTimeout(timeoutId);
  }
};

// ============================================================================
// SMART MULTI-PROVIDER ROUTER & AUTOMATIC FAILOVER
// ============================================================================
const sendEmail = async (options) => {
  const hasBrevo = Boolean(process.env.BREVO_API_KEY);
  const hasResend = Boolean(process.env.RESEND_API_KEY);
  const hasZepto = Boolean(process.env.ZEPTOMAIL_API_KEY);

  if (!hasBrevo && !hasResend && !hasZepto) {
    console.error(
      '🚨 CRITICAL: No email provider key found (BREVO_API_KEY / RESEND_API_KEY / ZEPTOMAIL_API_KEY)!'
    );
    throw new Error('Email configuration error');
  }

  const recipientEmail = String(options?.email || options?.to || '')
    .trim()
    .toLowerCase();

  if (!recipientEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(recipientEmail)) {
    throw new Error('Invalid recipient email address');
  }

  const cleanSubject = String(options?.subject || 'YB Connect Notification')
    .replace(/[\r\n]+/g, ' ')
    .trim()
    .slice(0, 200);

  const textContent = String(options?.message || options?.text || '');

  refreshDailyBucket();

  const isCritical =
    options?.priority === 'critical' || isCriticalSubject(cleanSubject);

  // Only pause non-critical emails at 260/day when Brevo is your ONLY active provider
  const brevoOnlyMode = hasBrevo && !hasResend && !hasZepto;
  if (
    brevoOnlyMode &&
    !isCritical &&
    dailyTracker.brevoSentCount >= CRITICAL_RESERVE_THRESHOLD
  ) {
    if (!dailyTracker.warnedReserve) {
      dailyTracker.warnedReserve = true;
      console.warn(
        `⚠️ BREVO QUOTA GUARD (${dailyTracker.dateKey} IST): ${dailyTracker.brevoSentCount}/${DAILY_BREVO_LIMIT} sent. Pausing non-critical emails to protect OTPs & payments.`
      );
    }
    return false;
  }

  const providerMap = {
    brevo: hasBrevo ? { name: 'Brevo', fn: sendViaBrevo } : null,
    resend: hasResend ? { name: 'Resend', fn: sendViaResend } : null,
    zeptomail: hasZepto ? { name: 'ZeptoMail', fn: sendViaZeptoMail } : null,
  };

  // Build ordered failover chain
  const explicitPrimary = (process.env.PRIMARY_EMAIL_PROVIDER || '').trim().toLowerCase();
  const brevoNearCap = dailyTracker.brevoSentCount >= BREVO_FAILOVER_THRESHOLD;
  const orderKeys = [];

  const pushIfAvailable = (key) => {
    if (providerMap[key] && !orderKeys.includes(key)) {
      orderKeys.push(key);
    }
  };

  if (isCritical && process.env.PREFER_RESEND_FOR_OTP === 'true') {
    pushIfAvailable('resend');
  }

  if (explicitPrimary && providerMap[explicitPrimary]) {
    pushIfAvailable(explicitPrimary);
  }

  if (brevoNearCap) {
    // Avoid hitting Brevo's 300/day queue wall by trying ZeptoMail / Resend first
    pushIfAvailable('zeptomail');
    pushIfAvailable('resend');
    pushIfAvailable('brevo');
  } else {
    pushIfAvailable('brevo');
    pushIfAvailable('zeptomail');
    pushIfAvailable('resend');
  }

  const emailData = { to: recipientEmail, subject: cleanSubject, textContent };
  let lastError = null;

  for (const key of orderKeys) {
    const provider = providerMap[key];
    try {
      await provider.fn(emailData);
      return true;
    } catch (err) {
      lastError = err;
      console.warn(
        `⚠️ ${provider.name} failed (${err.message}). Trying next email provider...`
      );
    }
  }

  console.error('❌ All Email Providers Failed:', lastError?.message);
  throw new Error('Email could not be sent');
};

module.exports = sendEmail;