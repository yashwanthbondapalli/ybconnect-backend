// backend/src/utils/scheduler.js
const cron = require('node-cron');
const axios = require('axios');
const CallRequest = require('../models/CallRequest');
const User = require('../models/User');
const PushCampaign = require('../models/PushCampaign');
const sendEmail = require('./emailHelper');
const sendPushNotification = require('./pushHelper');
const { evaluateSessionState } = require('./livekitHelper');
const livekitController = require('../controllers/livekitController');

const hasValidPushToken = (userObj) =>
  typeof userObj?.expoPushToken === 'string' &&
  userObj.expoPushToken.startsWith('ExponentPushToken');

// Fallback messages used ONLY if you have no active PushCampaign documents in MongoDB
const FALLBACK_CAMPAIGNS = {
  afternoon: {
    title: 'Lunch Break Career Boost ⚡',
    body: 'Quick break? Check out fresh jobs, referrals & live mentors on YB Connect!',
    imageUrl: process.env.PUSH_BANNER_AFTERNOON || '',
    targetScreen: 'Home',
  },
  evening: {
    title: 'Right Advice, One Call Away 🚀',
    body: 'Stuck on a project, interview, or career step? Talk 1:1 with a verified mentor tonight!',
    imageUrl: process.env.PUSH_BANNER_EVENING || '',
    targetScreen: 'Home',
  },
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function broadcastPushNotification({
  title,
  body,
  imageUrl = '',
  targetScreen = 'Home',
  onlyEmail = '',
}) {
  try {
    const query = {
      isDeleted: { $ne: true },
      accountStatus: 'active',
      expoPushToken: { $exists: true, $nin: [null, ''] },
    };

    if (onlyEmail && onlyEmail.trim()) {
      query.email = onlyEmail.trim().toLowerCase();
    }

    const users = await User.collection
      .find(query, { projection: { expoPushToken: 1 } })
      .toArray();

    if (!users || users.length === 0) return 0;

    const cleanImageUrl =
      typeof imageUrl === 'string' && /^https:\/\//i.test(imageUrl.trim())
        ? imageUrl.trim()
        : '';

    const validPayloads = users
      .map((u) => u.expoPushToken)
      .filter(
        (token) =>
          typeof token === 'string' && token.startsWith('ExponentPushToken')
      )
      .map((token) => {
        const msg = {
          to: token,
          sound: 'default',
          priority: 'high',
          title,
          body,
          data: { screen: targetScreen || 'Home' },
        };

        if (cleanImageUrl) {
          msg.richContent = { image: cleanImageUrl };
        }

        return msg;
      });

    const BATCH_SIZE = 100;
    for (let i = 0; i < validPayloads.length; i += BATCH_SIZE) {
      const chunk = validPayloads.slice(i, i + BATCH_SIZE);
    const res = await axios
        .post('https://exp.host/--/api/v2/push/send', chunk, {
          headers: {
            Accept: 'application/json',
            'Content-Type': 'application/json',
          },
          timeout: 10000,
        })
        .catch((err) => {
          console.error(
            '❌ Expo push HTTP error:',
            err.response?.data || err.message
          );
          return null;
        });

      if (res?.data) {
        console.log('📬 Expo Push Response:', JSON.stringify(res.data));
      }

      if (i + BATCH_SIZE < validPayloads.length) {
        await sleep(200);
      }
    }

    return validPayloads.length;
  } catch (error) {
    console.error('❌ Error broadcasting push notifications:', error.message);
    return 0;
  }
}

// Picks the highest-priority / least-recently-sent active campaign from MongoDB for a given slot
async function runScheduledSlotCampaign(slotName) {
  try {
    const now = new Date();
    const campaign = await PushCampaign.findOne({
      isActive: true,
      slot: { $in: [slotName, 'any'] },
      $or: [{ scheduledFor: null }, { scheduledFor: { $lte: now } }],
    }).sort({ priority: -1, lastSentAt: 1, createdAt: 1 });

    if (!campaign) {
      const fallback = FALLBACK_CAMPAIGNS[slotName];
      if (fallback) {
        await broadcastPushNotification(fallback);
      }
      return;
    }

    const updateFields = { lastSentAt: now };
    if (campaign.isOneTime) {
      updateFields.isActive = false;
    }

    await PushCampaign.updateOne(
      { _id: campaign._id },
      {
        $set: updateFields,
        $inc: { sentCount: 1 },
      }
    );

    const deliveredCount = await broadcastPushNotification({
      title: campaign.title,
      body: campaign.body,
      imageUrl: campaign.imageUrl,
      targetScreen: campaign.targetScreen,
      onlyEmail: campaign.testEmail,
    });

    console.log(
      `📣 Sent [${slotName}] campaign "${campaign.title}" to ${deliveredCount} device(s).`
    );
  } catch (error) {
    console.error(`❌ Scheduled push error (${slotName}):`, error.message);
  }
}

// =========================================================================
// 1. SCHEDULED DAILY PUSHES FROM DB (12:30 PM & 7:30 PM IST)
// =========================================================================
cron.schedule(
  '30 12 * * *',
  async () => {
    await runScheduledSlotCampaign('afternoon');
  },
  { timezone: 'Asia/Kolkata' }
);

cron.schedule(
  '30 19 * * *',
  async () => {
    await runScheduledSlotCampaign('evening');
  },
  { timezone: 'Asia/Kolkata' }
);

// =========================================================================
// 2. INSTANT / VIRAL BLAST POLLER (Every 2 Mins — Atomic Lock Prevents Duplicates)
// =========================================================================
// cron.schedule('*/2 * * * *', async () => {
//   try {
//     const now = new Date();

//     // Atomically lock & deactivate the campaign BEFORE sending so it never double-fires
//     const instantCampaign = await PushCampaign.findOneAndUpdate(
//       {
//         isActive: true,
//         slot: 'instant',
//         $or: [{ scheduledFor: null }, { scheduledFor: { $lte: now } }],
//       },
//       {
//         $set: { isActive: false, lastSentAt: now },
//         $inc: { sentCount: 1 },
//       },
//       { sort: { priority: -1, createdAt: 1 }, returnDocument: 'after' }
//     );

//     if (!instantCampaign) return;

//     const deliveredCount = await broadcastPushNotification({
//       title: instantCampaign.title,
//       body: instantCampaign.body,
//       imageUrl: instantCampaign.imageUrl,
//       targetScreen: instantCampaign.targetScreen,
//       onlyEmail: instantCampaign.testEmail,
//     });

//     console.log(
//       `🔥 Sent INSTANT blast "${instantCampaign.title}" to ${deliveredCount} device(s).`
//     );
//   } catch (error) {
//     console.error('❌ Instant Push Cron Error:', error.message);
//   }
// });

// =========================================================================
// 3. 5-MINUTE SESSION REMINDER CRON (Every 2 Mins — Push First, Email Fallback)
// =========================================================================
cron.schedule('*/2 * * * *', async () => {
  try {
    const now = new Date();
    const inSevenMins = new Date(now.getTime() + 7 * 60 * 1000);

    const rawCandidates = await CallRequest.collection
      .find({
        status: 'accepted',
        paymentStatus: 'paid',
        scheduledAt: { $gt: now, $lte: inSevenMins },
        $or: [
          { reminderEmailSent: { $ne: true } },
          { reminderEmailSent: { $exists: false } },
        ],
      })
      .toArray();

    for (const item of rawCandidates) {
      const lockResult = await CallRequest.collection.updateOne(
        {
          _id: item._id,
          $or: [
            { reminderEmailSent: { $ne: true } },
            { reminderEmailSent: { $exists: false } },
          ],
        },
        { $set: { reminderEmailSent: true } }
      );

      if (!lockResult.modifiedCount) continue;

      const session = await CallRequest.findById(item._id)
        .populate('requester', 'name email expoPushToken')
        .populate('recipient', 'name email expoPushToken');

      if (!session || !session.requester || !session.recipient) continue;

      const durationMins = session.durationMinutes || 30;

      await Promise.all([
        sendPushNotification(
          session.recipient._id,
          '🚨 Session Starts in 5 Minutes!',
          `Your ${durationMins}m call with ${session.requester.name} is unlocked! Tap Bookings to start.`
        ),
        sendPushNotification(
          session.requester._id,
          '🚨 Session Starts in 5 Minutes!',
          `Your ${durationMins}m call with ${session.recipient.name} is unlocked! Tap Bookings to join.`
        ),
      ]).catch(() => {});

      const emailTasks = [];
      if (session.recipient.email && !hasValidPushToken(session.recipient)) {
        emailTasks.push(
          sendEmail({
            email: session.recipient.email,
            priority: 'normal',
            subject: '🚨 Your YB Connect Session Starts in 5 Minutes!',
            message: `Hi ${session.recipient.name},\n\nYour ${durationMins}-minute 1:1 session ("${session.topic}") with learner ${session.requester.name} starts in 5 minutes.\n\nOpen YB Connect -> Bookings -> Start Video Call.`,
          })
        );
      }
      if (session.requester.email && !hasValidPushToken(session.requester)) {
        emailTasks.push(
          sendEmail({
            email: session.requester.email,
            priority: 'normal',
            subject: '🚨 Your YB Connect Session Starts in 5 Minutes!',
            message: `Hi ${session.requester.name},\n\nYour ${durationMins}-minute 1:1 session ("${session.topic}") with ${session.recipient.name} starts in 5 minutes.\n\nOpen YB Connect -> Bookings -> Join Video Call.`,
          })
        );
      }

      if (emailTasks.length > 0) {
        await Promise.all(emailTasks).catch((err) => {
          console.error(`Reminder email error (${session._id}):`, err.message);
        });
      }
    }
  } catch (error) {
    console.error('❌ 5-Min Reminder Cron Error:', error.message);
  }
});

// =========================================================================
// 4. SESSION COMPLETION, ZOMBIE ROOM KILLER & UNPAID EXPIRY CRON (Every 2 Mins)
// =========================================================================
cron.schedule('*/2 * * * *', async () => {
  try {
    const now = new Date();
    const fiveMinsAgo = new Date(now.getTime() - 5 * 60 * 1000);

    await CallRequest.collection.updateMany(
      {
        status: { $in: ['pending', 'holding', 'offer_made', 'accepted'] },
        paymentStatus: 'pending',
        scheduledAt: { $lt: fiveMinsAgo },
      },
      {
        $set: {
          status: 'cancelled',
          cancelledBy: 'system',
          cancelReason: 'Expired without payment before scheduled start time',
          cancelledAt: now,
        },
      }
    );

    const rawReconcile = await CallRequest.collection
      .find({
        status: 'accepted',
        paymentStatus: 'paid',
        scheduledAt: { $lt: fiveMinsAgo },
      })
      .toArray();

    if (rawReconcile.length === 0) return;

    for (const rawItem of rawReconcile) {
      const session = await CallRequest.findById(rawItem._id)
        .populate('requester', 'name email')
        .populate('recipient', 'name email');

      if (!session) continue;

      const startMs = new Date(session.scheduledAt).getTime();
      const durationMins = Number(session.durationMinutes) || 30;
      const endMs = session.scheduledEndAt
        ? new Date(session.scheduledEndAt).getTime()
        : startMs + durationMins * 60 * 1000;

      if (now.getTime() < endMs + 5 * 60 * 1000) {
        continue;
      }

      await evaluateSessionState(session, {
        isFinalCheck: true,
        referenceTime: now,
      });
      session.markModified('videoSession');
      session.markModified('zoomMeeting');
      await session.save();

      const roomName =
        session.videoSession?.roomName || session.zoomMeeting?.meetingId;
      const isFinalized = session.status === 'completed';
      const isPastHardCutoff = now.getTime() >= endMs + 15 * 60 * 1000;

      if (
        roomName &&
        (isFinalized || isPastHardCutoff) &&
        typeof livekitController.forceCloseRoom === 'function'
      ) {
        await livekitController.forceCloseRoom(roomName);
      }

      const outcome =
        session.videoSession?.status || session.zoomMeeting?.status;

      if (outcome === 'expert_no_show' && session.requester) {
        const mentorName = session.recipient?.name || 'your mentor';
        await Promise.all([
          sendPushNotification(
            session.requester._id,
            '🔄 Refund Credited to Wallet',
            `Your session with ${mentorName} could not be completed. ₹${session.amount} has been credited to your Refund Wallet.`
          ),
          session.requester.email &&
            sendEmail({
              email: session.requester.email,
              priority: 'critical',
              subject: '🔄 Session Refund Credited to Your YB Connect Wallet',
              message: `Hi ${session.requester.name},\n\nBecause your scheduled session ("${session.topic}") with ${mentorName} was not completed by the mentor, 100% of your payment (₹${session.amount}) has been credited to your Refund Wallet.\n\nYou can withdraw it directly from your Dashboard in the YB Connect app.\n\nThank you,\nYour YB Connect Team`,
            }),
        ]).catch(() => {});
      }
    }
  } catch (error) {
    console.error('❌ Session Reconciliation Cron Error:', error.message);
  }
});

module.exports = {};