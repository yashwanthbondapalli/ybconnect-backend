// backend/src/controllers/requestController.js
const mongoose = require('mongoose');
const CallRequest = require('../models/CallRequest');
const Profile = require('../models/Profile');
const User = require('../models/User');
const sendEmail = require('../utils/emailHelper');
const sendPushNotification = require('../utils/pushHelper');
const { ensureBookingVideoSession } = require('../utils/livekitHelper');
const {
  getBusyIntervals,
  updateCalendarEvent,
  deleteCalendarEvent,
} = require('../utils/googleCalendarHelper');

const DEFAULT_FLOOR_BY_DURATION = {
  10: 10, // Change to 199 before Play Store launch if you no longer need ₹10 test calls
  20: 299,
  30: 499,
  40: 599,
  60: 999,
};

const NUDGE_COOLDOWN_MS = 2 * 60 * 1000; // 2 minutes between nudges
const nudgeCooldownMap = new Map();

const formatIST = (dateInput) => {
  if (!dateInput) return 'TBD';
  return new Date(dateInput).toLocaleString('en-IN', {
    timeZone: 'Asia/Kolkata',
    weekday: 'short',
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: true,
  });
};

// Automatically refunds 100% to learner Refund Wallet if a paid Quick Question passes its reply deadline
const expireOverdueQuickQuestions = async (userId = null) => {
  try {
    const filter = {
      requestType: 'quick_question',
      status: 'accepted',
      paymentStatus: 'paid',
      'quickQuestion.dueAt': { $lte: new Date() },
    };
    if (userId && mongoose.Types.ObjectId.isValid(String(userId))) {
      const oid = new mongoose.Types.ObjectId(String(userId));
      filter.$or = [{ requester: oid }, { recipient: oid }];
    }

    await CallRequest.collection.updateMany(filter, {
      $set: {
        status: 'cancelled',
        cancelledBy: 'expert',
        cancelReason:
          'Mentor did not reply before the deadline. 100% credited to Refund Wallet.',
        cancelledAt: new Date(),
        paymentStatus: 'failed',
      },
    });
  } catch (err) {
    console.error('Quick question expiry check warning:', err.message);
  }
};
exports.expireOverdueQuickQuestions = expireOverdueQuickQuestions;

// Serializes concurrent booking/accept checks per mentor to prevent millisecond double-booking races
const expertSlotLockChains = new Map();
const withExpertSlotLock = async (expertId, taskFn) => {
  const key = String(expertId);
  const prevChain = expertSlotLockChains.get(key) || Promise.resolve();
  let releaseNext;
  const currentStep = new Promise((resolve) => {
    releaseNext = resolve;
  });
  const chained = prevChain.then(() => currentStep);
  expertSlotLockChains.set(key, chained);

  await prevChain;
  try {
    return await taskFn();
  } finally {
    releaseNext();
    if (expertSlotLockChains.get(key) === chained) {
      expertSlotLockChains.delete(key);
    }
  }
};

/**
 * Checks whether `[startMs, endMs]` overlaps any active video call request or booking for the expert.
 * Ignores Quick Questions and expired temporary holds.
 */
const findOverlappingBooking = async (
  expertId,
  startMs,
  endMs,
  excludeRequestId = null,
  { includePending = true, bufferMinutes = 0 } = {}
) => {
  const bufferMs = Math.max(0, Number(bufferMinutes) || 0) * 60 * 1000;
  const windowLookback = new Date(startMs - 2 * 60 * 60 * 1000);
  const windowLookahead = new Date(endMs + 2 * 60 * 60 * 1000);

  const statusesToCheck = includePending
    ? ['pending', 'holding', 'accepted', 'completed']
    : ['accepted', 'completed'];

  const query = {
    recipient: new mongoose.Types.ObjectId(String(expertId)),
    status: { $in: statusesToCheck },
    scheduledAt: { $gte: windowLookback, $lte: windowLookahead },
  };
  if (excludeRequestId) {
    query._id = { $ne: new mongoose.Types.ObjectId(String(excludeRequestId)) };
  }

  const candidates = await CallRequest.collection.find(query).toArray();
  const nowMs = Date.now();

  return candidates.find((item) => {
    if (!item.scheduledAt) return false;
    if (item.requestType === 'quick_question') return false;

    if (
      item.status === 'holding' &&
      item.expiresAt &&
      new Date(item.expiresAt).getTime() <= nowMs
    ) {
      return false;
    }

    if (['failed', 'refunded', 'refund_processing'].includes(item.paymentStatus)) {
      return false;
    }

    const isPaid = [
      'paid',
      'payout_ready',
      'payout_processing',
      'payout_completed',
    ].includes(item.paymentStatus);

    const existingStartMs = new Date(item.scheduledAt).getTime();
    if (Number.isNaN(existingStartMs)) return false;

    if (existingStartMs < nowMs && !isPaid) {
      return false;
    }

    const durMins = Number(item.durationMinutes) || 30;
    const existingEndMs = item.scheduledEndAt
      ? new Date(item.scheduledEndAt).getTime()
      : existingStartMs + durMins * 60 * 1000;

    return startMs < existingEndMs + bufferMs && endMs + bufferMs > existingStartMs;
  });
};

// ==========================================
// CASE 1: CUSTOM OPEN REQUEST
// ==========================================
exports.createCallRequest = async (req, res, next) => {
  try {
    const { recipientId, topic, message, budgetMin, budgetMax, durationMinutes } = req.body;

    if (req.user.id === recipientId) {
      return res.status(400).json({ success: false, error: 'Cannot request yourself.' });
    }

    const validDuration = [10, 20, 30, 40, 60].includes(Number(durationMinutes))
      ? Number(durationMinutes)
      : 30;

    const callRequest = await CallRequest.create({
      requester: req.user.id,
      recipient: recipientId,
      requestType: 'video_call',
      topic,
      message,
      durationMinutes: validDuration,
      status: 'pending',
      budget: { min: budgetMin, max: budgetMax },
    });

    await sendPushNotification(
      recipientId,
      'New Mentorship Request! 🚀',
      `Someone wants to book a ${validDuration}-min session with you for "${topic}". Tap Bookings to review!`
    );

    res.status(201).json({ success: true, data: callRequest });
  } catch (error) {
    next(error);
  }
};

// ==========================================
// CASE 2: STUDENT BOOKS A SPECIFIC SLOT (AUTO-ACCEPT 1-STEP OR APPROVAL-FIRST)
// @route POST /api/v1/requests/instant-hold
// ==========================================
exports.createInstantHold = async (req, res, next) => {
  try {
    const { recipientId, topic, message, scheduledAt, durationMinutes } = req.body;

    if (req.user.id === recipientId) {
      return res.status(400).json({ success: false, error: 'Cannot book yourself.' });
    }

    const expertProfile = await Profile.findOne({ user: recipientId });
    if (!expertProfile) {
      return res.status(404).json({ success: false, error: 'Mentor profile not found.' });
    }

    const requestedDuration = [10, 20, 30, 40, 60].includes(Number(durationMinutes))
      ? Number(durationMinutes)
      : Number(expertProfile.scheduleRules?.sessionDuration) || 30;

    const minFloor = DEFAULT_FLOOR_BY_DURATION[requestedDuration] || 199;
    let amount = minFloor;

    if (Array.isArray(expertProfile.sessionPricing) && expertProfile.sessionPricing.length > 0) {
      const tier = expertProfile.sessionPricing.find(
        (t) => Number(t.duration) === requestedDuration
      );
      if (tier) {
        if (tier.isEnabled === false) {
          return res.status(400).json({
            success: false,
            error: `This mentor does not currently offer ${requestedDuration}-minute sessions.`,
          });
        }
        amount = Math.max(minFloor, Number(tier.price) || minFloor);
      }
    } else if (requestedDuration === 30 && Number(expertProfile.hourlyRate) >= minFloor) {
      amount = Number(expertProfile.hourlyRate);
    }

    const slotStartMs = new Date(scheduledAt).getTime();
    if (Number.isNaN(slotStartMs)) {
      return res.status(400).json({ success: false, error: 'Invalid slot timestamp.' });
    }

    if (slotStartMs < Date.now() + 5 * 60 * 1000) {
      return res.status(400).json({
        success: false,
        error: 'Please select a time slot at least 10 minutes in the future.',
      });
    }

    if (typeof topic !== 'string' || !topic.trim()) {
      return res.status(400).json({
        success: false,
        error: 'Please enter a topic for your session.',
      });
    }

    const slotEndMs = slotStartMs + requestedDuration * 60 * 1000;
    const bufferMinutes = Math.max(
      0,
      Number(expertProfile.scheduleRules?.bufferDuration) || 0
    );

    const lockOutcome = await withExpertSlotLock(recipientId, async () => {
      const overlappingRequest = await findOverlappingBooking(
        recipientId,
        slotStartMs,
        slotEndMs,
        null,
        { includePending: true, bufferMinutes }
      );

      if (overlappingRequest) {
        const isBooked =
          overlappingRequest.status === 'accepted' ||
          overlappingRequest.status === 'completed' ||
          ['paid', 'payout_ready', 'payout_processing', 'payout_completed'].includes(
            overlappingRequest.paymentStatus
          );
        const isMine =
          String(overlappingRequest.requester || '') === String(req.user.id);

        let conflictMessage =
          'This time slot already has a pending request awaiting mentor approval. Please pick another open time.';
        if (isBooked) {
          conflictMessage = isMine
            ? 'You already have a confirmed booking for this time slot.'
            : 'This time slot is already booked! Please pick another open time.';
        } else if (isMine) {
          conflictMessage =
            'You already requested this time slot! Check or withdraw it from your Bookings tab.';
        }

        return { conflict: true, error: conflictMessage };
      }

if (expertProfile.googleCalendar?.isConnected) {
        const bufferMs = bufferMinutes * 60 * 1000;
        const googleBusy = await getBusyIntervals(
          expertProfile,
          new Date(slotStartMs - bufferMs - 5 * 60 * 1000).toISOString(),
          new Date(slotEndMs + bufferMs + 5 * 60 * 1000).toISOString()
        );
        const busyConflict = googleBusy.some(
          (b) => slotStartMs < b.endMs + bufferMs && slotEndMs + bufferMs > b.startMs
        );
        if (busyConflict) {
          return {
            conflict: true,
            error:
              'The mentor just became busy on their Google Calendar during this slot. Please pick another open time.',
          };
        }
      }

      const isInstantAutoAccept = Boolean(expertProfile.autoAcceptBookings);

      const created = new CallRequest({
        requester: req.user.id,
        recipient: recipientId,
        requestType: 'video_call',
        isInstantBooking: isInstantAutoAccept,
        topic: topic.trim().slice(0, 100),
        message: typeof message === 'string' ? message.trim().slice(0, 500) : '',
        amount,
        durationMinutes: requestedDuration,
        scheduledAt: new Date(slotStartMs),
        scheduledEndAt: new Date(slotEndMs),
        status: isInstantAutoAccept ? 'holding' : 'pending',
        paymentStatus: 'pending',
        expiresAt: isInstantAutoAccept
          ? new Date(Date.now() + 12 * 60 * 1000)
          : undefined,
      });

      ensureBookingVideoSession(created);
      await created.save();
      return {
        conflict: false,
        instantBooking: isInstantAutoAccept,
        callRequest: created,
      };
    });

    if (lockOutcome.conflict) {
      return res.status(409).json({
        success: false,
        error: lockOutcome.error,
      });
    }

    const callRequest = lockOutcome.callRequest;

    // For approval-first mentors, notify immediately; for Auto-Accept, confirmation fires right after payment
    if (!lockOutcome.instantBooking) {
      const populated = await CallRequest.findById(callRequest._id)
        .populate('requester', 'name')
        .populate('recipient', 'name');

      try {
        const istString = formatIST(slotStartMs);
        await sendPushNotification(
          recipientId,
          '📩 New Session Request!',
          `${populated.requester.name} requested a ${requestedDuration}m call (₹${amount}) on ${istString}. Tap to Accept or Decline!`
        );
      } catch (notifyErr) {
        console.error('Failed to send new request notification:', notifyErr.message);
      }
    }

    res.status(201).json({
      success: true,
      instantBooking: Boolean(lockOutcome.instantBooking),
      data: callRequest,
    });
  } catch (error) {
    next(error);
  }
};

// ==========================================
// FETCH BOOKINGS & QUICK QUESTIONS FOR LOGGED-IN USER
// ==========================================
exports.getRequests = async (req, res, next) => {
  try {
    await expireOverdueQuickQuestions(req.user.id);

    let requests = await CallRequest.find({
      $or: [{ requester: req.user.id }, { recipient: req.user.id }],
    })
      .select('-videoSession.processedWebhookIds')
      .populate('requester', 'name slug profileImage')
      .populate('recipient', 'name slug profileImage')
      .sort({ createdAt: -1 })
      .limit(60)
      .lean();

    const nowMs = Date.now();
    requests = requests.filter(
      (r) =>
        !(
          r.status === 'holding' &&
          r.paymentStatus === 'pending' &&
          r.expiresAt &&
          new Date(r.expiresAt).getTime() <= nowMs
        )
    );

    requests = requests.map((reqData) => {
      if (reqData.zoomMeeting && reqData.zoomMeeting.review && !reqData.review) {
        reqData.review = reqData.zoomMeeting.review;
      }

      const isRequester = reqData.requester?._id?.toString() === req.user.id;
      const isPaid = ['paid', 'payout_ready', 'payout_processing'].includes(reqData.paymentStatus);

      if (isRequester && !isPaid) {
        if (reqData.zoomMeeting) {
          reqData.zoomMeeting.joinUrl = 'hidden_until_paid';
          reqData.zoomMeeting.startUrl = 'hidden';
        }
        if (reqData.videoSession) {
          reqData.videoSession.roomName = 'hidden_until_paid';
        }
      }
      return reqData;
    });

    res.status(200).json({ success: true, data: requests });
  } catch (error) {
    next(error);
  }
};

// =========================================================================
// UPDATE STATUS (MENTOR ACCEPT / REJECT / 1-HR EMERGENCY CANCEL / STUDENT CANCEL)
// @route PUT /api/v1/requests/:id/status
// =========================================================================
exports.updateRequestStatus = async (req, res, next) => {
  try {
    const {
      status,
      scheduledAt,
      amount,
      proposedSlots,
      durationMinutes,
      cancelReason,
    } = req.body;

    let callRequest = await CallRequest.findById(req.params.id);
    if (!callRequest) {
      return res.status(404).json({ success: false, error: 'Booking request not found.' });
    }

    const isRecipient = callRequest.recipient.toString() === req.user.id;
    const isRequester = callRequest.requester.toString() === req.user.id;

    if (!isRecipient && !isRequester) {
      return res.status(403).json({ success: false, error: 'Unauthorized' });
    }

    if (['completed', 'rejected', 'cancelled'].includes(callRequest.status)) {
      return res.status(400).json({
        success: false,
        error: `This booking is already ${callRequest.status}.`,
      });
    }

    let notificationAction = null;

    // 1. MENTOR (EXPERT) ACTIONS
    if (isRecipient) {
      if (status === 'accepted') {
        if (!callRequest.scheduledAt) {
          return res.status(400).json({
            success: false,
            error: 'No scheduled time found on this request. Please propose a time slot instead.',
          });
        }

        const startMs = new Date(callRequest.scheduledAt).getTime();
        const durMins = Number(callRequest.durationMinutes) || 30;
        const endMs = startMs + durMins * 60 * 1000;

        if (startMs <= Date.now()) {
          return res.status(400).json({
            success: false,
            error: 'The requested time slot has already passed.',
          });
        }

        const conflict = await findOverlappingBooking(
          callRequest.recipient,
          startMs,
          endMs,
          callRequest._id,
          { includePending: false }
        );
        if (conflict) {
          return res.status(409).json({
            success: false,
            error: 'You already have another accepted session during this time window.',
          });
        }

        callRequest.status = 'accepted';
        callRequest.expertApprovedAt = new Date();
        callRequest.expiresAt = undefined;
        ensureBookingVideoSession(callRequest);
        notificationAction = 'mentor_accepted';
      } else if (status === 'rejected') {
        if (callRequest.paymentStatus === 'paid') {
          return res.status(400).json({
            success: false,
            error: 'This session is already paid. Use Cancel & Refund instead.',
          });
        }
        callRequest.status = 'rejected';
        callRequest.cancelledBy = 'expert';
        callRequest.cancelReason = cancelReason ? cancelReason.trim() : 'Declined by mentor';
        callRequest.cancelledAt = new Date();
        notificationAction = 'mentor_rejected';
      } else if (status === 'cancelled') {
        const startMs = callRequest.scheduledAt
          ? new Date(callRequest.scheduledAt).getTime()
          : 0;
        const oneHourMs = 60 * 60 * 1000;

        if (
          callRequest.requestType !== 'quick_question' &&
          callRequest.paymentStatus === 'paid' &&
          startMs > 0
        ) {
          const timeRemainingMs = startMs - Date.now();
          if (timeRemainingMs < oneHourMs) {
            return res.status(400).json({
              success: false,
              error:
                'Emergency cancellations are locked within 1 hour of the session start time.',
            });
          }
        }

        const wasPaid = callRequest.paymentStatus === 'paid';

        callRequest.status = 'cancelled';
        callRequest.cancelledBy = 'expert';
        callRequest.cancelReason =
          cancelReason && cancelReason.trim() !== ''
            ? cancelReason.trim()
            : callRequest.requestType === 'quick_question'
            ? 'Declined by mentor — 100% refunded'
            : 'Emergency cancellation by mentor';
        callRequest.cancelledAt = new Date();

        if (wasPaid) {
          callRequest.paymentStatus = 'failed';
          if (callRequest.requestType !== 'quick_question') {
            ensureBookingVideoSession(callRequest);
            callRequest.videoSession.status = 'expert_no_show';
            callRequest.videoSession.completionReason = 'expert_emergency_cancelled';
            callRequest.zoomMeeting.status = 'expert_no_show';
            callRequest.markModified('videoSession');
            callRequest.markModified('zoomMeeting');
          }
          notificationAction = 'mentor_cancelled_paid';
        } else {
          notificationAction = 'mentor_cancelled_unpaid';
        }
      } else if (status === 'offer_made') {
        if (!amount || !proposedSlots || proposedSlots.length === 0) {
          return res.status(400).json({
            success: false,
            error: 'Please provide a session fee and at least one time slot.',
          });
        }

        const validDuration = [10, 20, 30, 40, 60].includes(Number(durationMinutes))
          ? Number(durationMinutes)
          : Number(callRequest.durationMinutes) || 30;

        const minFloor = DEFAULT_FLOOR_BY_DURATION[validDuration] || 10;
        if (Number(amount) < minFloor) {
          return res.status(400).json({
            success: false,
            error: `Minimum allowed fee for a ${validDuration}-minute session is ₹${minFloor}.`,
          });
        }

        callRequest.amount = Math.round(Number(amount));
        callRequest.durationMinutes = validDuration;
        callRequest.proposedSlots = proposedSlots;
        callRequest.status = 'offer_made';
        notificationAction = 'mentor_offer_made';
      } else {
        return res.status(400).json({ success: false, error: 'Invalid mentor status update.' });
      }
    }

    // 2. STUDENT (REQUESTER) ACTIONS
    else if (isRequester) {
      if (status === 'accepted') {
        if (callRequest.status !== 'offer_made') {
          return res.status(400).json({
            success: false,
            error: 'This request is awaiting mentor approval first.',
          });
        }
        if (!scheduledAt) {
          return res.status(400).json({
            success: false,
            error: 'Please select one of the proposed time slots.',
          });
        }

        const selectedTimeMs = new Date(scheduledAt).getTime();
        const durMins = Number(callRequest.durationMinutes) || 30;
        const endTimeMs = selectedTimeMs + durMins * 60 * 1000;

        const conflict = await findOverlappingBooking(
          callRequest.recipient,
          selectedTimeMs,
          endTimeMs,
          callRequest._id,
          { includePending: true }
        );
        if (conflict) {
          return res.status(409).json({
            success: false,
            error: 'This time slot overlaps with another confirmed booking.',
          });
        }

        callRequest.scheduledAt = new Date(selectedTimeMs);
        callRequest.scheduledEndAt = new Date(endTimeMs);
        callRequest.status = 'accepted';
        callRequest.expertApprovedAt = new Date();
        ensureBookingVideoSession(callRequest);
      } else if (status === 'cancelled') {
        if (callRequest.paymentStatus === 'paid') {
          return res.status(400).json({
            success: false,
            error: 'Paid sessions cannot be cancelled by the student.',
          });
        }
        callRequest.status = 'cancelled';
        callRequest.cancelledBy = 'student';
        callRequest.cancelReason = cancelReason ? cancelReason.trim() : 'Withdrawn by student';
        callRequest.cancelledAt = new Date();
      } else {
        return res.status(403).json({
          success: false,
          error: 'Students can only withdraw unpaid requests or accept custom offers.',
        });
      }
    }

    await callRequest.save();

    callRequest = await CallRequest.findById(req.params.id)
      .select('-videoSession.processedWebhookIds')
      .populate('requester', 'name email slug profileImage expoPushToken')
      .populate('recipient', 'name email slug profileImage expoPushToken');

    // 3. PUSH-ONLY NOTIFICATIONS (Email strictly reserved for paid-session refunds)
    try {
      const student = callRequest.requester;
      const expert = callRequest.recipient;
      const istTime = formatIST(callRequest.scheduledAt);
      const dur = callRequest.durationMinutes || 30;
      const isQuickQ = callRequest.requestType === 'quick_question';

      if (notificationAction === 'mentor_accepted') {
        await sendPushNotification(
          student._id,
          '✅ Request Accepted! Complete Payment',
          `${expert.name} accepted your ${dur}m session for ${istTime}. Tap Bookings to pay ₹${callRequest.amount} and confirm!`
        );
      } else if (notificationAction === 'mentor_rejected') {
        await sendPushNotification(
          student._id,
          'Session Request Declined',
          `${expert.name} is unavailable for "${callRequest.topic}" at that time. No payment was charged.`
        );
    } else if (notificationAction === 'mentor_cancelled_paid') {
        await Promise.all([
          !isQuickQ &&
            callRequest.googleCalendarEventId &&
            (async () => {
              const mentorProfile = await Profile.findOne({
                user: expert._id,
              }).select('googleCalendar');
              if (mentorProfile?.googleCalendar?.isConnected) {
                await deleteCalendarEvent(mentorProfile, callRequest.googleCalendarEventId);
                await CallRequest.updateOne(
                  { _id: callRequest._id },
                  { $set: { googleCalendarEventId: '' } }
                );
              }
            })(),
          sendPushNotification(
            student._id,
            isQuickQ
              ? '💬 Quick Question Declined • 100% Refund Credited'
              : '⚠️ Session Cancelled • 100% Refund Credited',
            isQuickQ
              ? `${expert.name} could not answer "${callRequest.topic}". ₹${callRequest.amount} is now in your Refund Wallet.`
              : `${expert.name} had an emergency and cancelled the session on ${istTime}. ₹${callRequest.amount} is now in your Refund Wallet.`
          ),
          student.email &&
            sendEmail({
              email: student.email,
              priority: 'critical',
              subject: isQuickQ
                ? `💰 Quick Question Refunded (₹${callRequest.amount}) — YBC`
                : `⚠️ Session Cancelled by ${expert.name} - 100% Refund Credited`,
              message: isQuickQ
                ? `Hi ${student.name.split(' ')[0]},\n\n${expert.name} was unable to answer your Quick Question ("${callRequest.topic}").\n\nReason: "${callRequest.cancelReason}"\n\n💰 100% Refund Issued: Your full payment of ₹${callRequest.amount} has been automatically credited to your YBC Refund Wallet. Open My Wallet in the app to claim it directly to your UPI.\n\nYour YBC Team`
                : `Hi ${student.name.split(' ')[0]},\n\nUnfortunately, ${expert.name} had to cancel your upcoming session ("${callRequest.topic}") scheduled for ${istTime} (IST).\n\nReason: "${callRequest.cancelReason}"\n\n💰 100% Refund Issued: Your full payment of ₹${callRequest.amount} has been automatically credited to your YB Connect Refund Wallet. You can withdraw it directly from your Dashboard in the app.\n\nWe apologize for the inconvenience.\nYour YB Connect Team`,
            }),
        ]);
      } else if (notificationAction === 'mentor_cancelled_unpaid') {
        await sendPushNotification(
          student._id,
          'Session Cancelled by Mentor',
          `${expert.name} cancelled the unpaid session for "${callRequest.topic}".`
        );
      } else if (notificationAction === 'mentor_offer_made') {
        await sendPushNotification(
          student._id,
          'Offer Received! 🔔',
          `${expert.name} sent you an offer of ₹${callRequest.amount} (${dur}m). Tap to review and pick a slot!`
        );
      }
    } catch (notifyErr) {
      console.error('⚠️ Notification dispatch warning:', notifyErr.message);
    }

    res.status(200).json({ success: true, data: callRequest });
  } catch (error) {
    next(error);
  }
};

// @desc    Submit a rating and review for a completed session or quick question
// @route   POST /api/v1/requests/:id/review
exports.submitReview = async (req, res, next) => {
  try {
    const { rating, feedback } = req.body;
    const request = await CallRequest.findById(req.params.id);

    if (!request) {
      return res.status(404).json({ success: false, error: 'Request not found' });
    }

    if (request.requester.toString() !== req.user.id) {
      return res.status(403).json({ success: false, error: 'Only the student can leave a review.' });
    }

    if (request.status !== 'completed') {
      return res.status(400).json({
        success: false,
        error: 'You can only review completed sessions.',
      });
    }

    if (
      request.videoSession?.status === 'student_no_show' ||
      request.zoomMeeting?.status === 'student_no_show'
    ) {
      return res.status(400).json({
        success: false,
        error: 'Reviews cannot be submitted for unattended sessions.',
      });
    }

    const reviewObj = {
      rating: Math.min(5, Math.max(1, Number(rating) || 5)),
      feedback: typeof feedback === 'string' ? feedback.trim().slice(0, 1000) : '',
      submittedAt: new Date(),
    };

    const updatedRequest = await CallRequest.findByIdAndUpdate(
      req.params.id,
      {
        $set: {
          review: reviewObj,
          'zoomMeeting.review': reviewObj,
        },
      },
      { new: true }
    );

    res.status(200).json({ success: true, data: updatedRequest });
  } catch (error) {
    next(error);
  }
};

// @desc    Get all reviews for a mentor (Batched 3-query lookup — fixes N+1 DB overload)
// @route   GET /api/v1/requests/expert/:expertId/reviews
exports.getExpertReviews = async (req, res, next) => {
  try {
    const { expertId } = req.params;
    if (!mongoose.Types.ObjectId.isValid(expertId)) {
      return res.status(400).json({ success: false, error: 'Invalid expert ID' });
    }

    const rawReviews = await CallRequest.collection
      .find(
        {
          recipient: new mongoose.Types.ObjectId(expertId),
          status: 'completed',
          $or: [
            { 'review.rating': { $exists: true } },
            { 'zoomMeeting.review.rating': { $exists: true } },
          ],
        },
        {
          projection: {
            requester: 1,
            review: 1,
            'zoomMeeting.review': 1,
            createdAt: 1,
          },
        }
      )
      .toArray();

    const requesterIds = [
      ...new Set(rawReviews.map((item) => String(item.requester)).filter(Boolean)),
    ].map((id) => new mongoose.Types.ObjectId(id));

    const [usersList, profilesList] =
      requesterIds.length > 0
        ? await Promise.all([
            User.find({ _id: { $in: requesterIds } }).select('name slug').lean(),
            Profile.find({ user: { $in: requesterIds } }).select('user profileImage').lean(),
          ])
        : [[], []];

    const userMap = new Map(usersList.map((u) => [String(u._id), u]));
    const profileMap = new Map(profilesList.map((p) => [String(p.user), p]));

    const reviews = rawReviews
      .map((item) => {
        const uid = String(item.requester);
        const reqUser = userMap.get(uid);
        const reqProfile = profileMap.get(uid);
        const resolvedReview = item.review || item.zoomMeeting?.review || null;
        return {
          _id: item._id,
          review: resolvedReview,
          requester: {
            _id: item.requester,
            name: reqUser?.name || 'User',
            slug: reqUser?.slug || '',
            profileImage: reqProfile?.profileImage || 'default-avatar.png',
          },
        };
      })
      .sort((a, b) => {
        const dateA = new Date(a.review?.submittedAt || 0).getTime();
        const dateB = new Date(b.review?.submittedAt || 0).getTime();
        return dateB - dateA;
      });

    let averageRating = 0;
    if (reviews.length > 0) {
      const totalRating = reviews.reduce((sum, reqItem) => sum + (reqItem.review?.rating || 0), 0);
      averageRating = Number((totalRating / reviews.length).toFixed(1));
    }

    res.status(200).json({
      success: true,
      count: reviews.length,
      stats: {
        averageRating,
        totalReviews: reviews.length,
      },
      data: reviews.slice(0, 50),
    });
  } catch (error) {
    next(error);
  }
};

// @desc    Delete a submitted review (Student only)
// @route   DELETE /api/v1/requests/:id/review
exports.deleteReview = async (req, res, next) => {
  try {
    const request = await CallRequest.findById(req.params.id);

    if (!request) {
      return res.status(404).json({ success: false, error: 'Request not found' });
    }

    if (request.requester.toString() !== req.user.id) {
      return res.status(403).json({
        success: false,
        error: 'You can only delete your own reviews.',
      });
    }

    const updatedRequest = await CallRequest.findByIdAndUpdate(
      req.params.id,
      {
        $unset: {
          review: 1,
          'zoomMeeting.review': 1,
        },
      },
      { new: true }
    );

    res.status(200).json({ success: true, data: updatedRequest });
  } catch (error) {
    next(error);
  }
};

// ==========================================
// SEND MEETING REMINDER NUDGE (MAX 5, AUTH-LOCKED, 2-MIN COOLDOWN, PUSH-FIRST)
// ==========================================
exports.sendNudge = async (req, res, next) => {
  try {
    const { customMessage } = req.body;
    const request = await CallRequest.findById(req.params.id)
      .populate('requester', 'name email expoPushToken')
      .populate('recipient', 'name email expoPushToken');

    if (!request) {
      return res.status(404).json({ success: false, error: 'Request not found' });
    }

    if (request.requestType === 'quick_question') {
      return res.status(400).json({
        success: false,
        error: 'Video call reminders are only available for 1:1 video calls.',
      });
    }

    const isRequester = request.requester._id.toString() === req.user.id;
    const isRecipient = request.recipient._id.toString() === req.user.id;

    if (!isRequester && !isRecipient) {
      return res.status(403).json({
        success: false,
        error: 'Unauthorized: You are not part of this session.',
      });
    }

    if (
      request.status !== 'accepted' ||
      !['paid', 'payout_ready'].includes(request.paymentStatus)
    ) {
      return res.status(400).json({
        success: false,
        error: 'Reminders can only be sent for confirmed paid sessions.',
      });
    }

    if ((request.nudgesSent || 0) >= 5) {
      return res.status(400).json({ success: false, error: 'Maximum reminders sent.' });
    }

    const cooldownKey = `${request._id}_${req.user.id}`;
    const lastSentAt = nudgeCooldownMap.get(cooldownKey) || 0;
    const elapsedMs = Date.now() - lastSentAt;
    if (elapsedMs < NUDGE_COOLDOWN_MS) {
      const waitSec = Math.ceil((NUDGE_COOLDOWN_MS - elapsedMs) / 1000);
      return res.status(429).json({
        success: false,
        error: `Please wait ${waitSec} seconds before sending another reminder.`,
      });
    }
    nudgeCooldownMap.set(cooldownKey, Date.now());
    if (nudgeCooldownMap.size > 500) {
      nudgeCooldownMap.clear();
    }

    const sender = isRequester ? request.requester : request.recipient;
    const receiver = isRequester ? request.recipient : request.requester;

    const senderFirstName = sender.name.split(' ')[0];
    const defaultMsg = `${senderFirstName} is waiting for you in the YB Connect video call room. Please join now!`;
    const finalNotificationMsg =
      typeof customMessage === 'string' && customMessage.trim() !== ''
        ? `${senderFirstName} says: "${customMessage.trim().slice(0, 200)}"`
        : defaultMsg;

    request.nudgesSent = (request.nudgesSent || 0) + 1;
    await request.save();

    try {
      await sendPushNotification(receiver._id, 'Video Call Reminder! ⏰', finalNotificationMsg);
    } catch (pushErr) {}

    res.status(200).json({ success: true, nudgesSent: request.nudgesSent });
  } catch (error) {
    next(error);
  }
};

// =========================================================================
// MENTOR PROPOSES RESCHEDULE (MAX 1 CHANCE PER CALL, LOCKED < 15 MIN BEFORE CALL)
// @route POST /api/v1/requests/:id/reschedule
// =========================================================================
exports.proposeReschedule = async (req, res, next) => {
  try {
    const { proposedSlots, reason } = req.body;

    let callRequest = await CallRequest.findById(req.params.id);
    if (!callRequest) {
      return res.status(404).json({ success: false, error: 'Booking not found.' });
    }

    if (callRequest.requestType === 'quick_question') {
      return res.status(400).json({
        success: false,
        error: 'Quick Questions cannot be rescheduled.',
      });
    }

    if (callRequest.recipient.toString() !== req.user.id) {
      return res.status(403).json({
        success: false,
        error: 'Only the mentor can propose a reschedule.',
      });
    }

    if (callRequest.status !== 'accepted' || callRequest.paymentStatus !== 'paid') {
      return res.status(400).json({
        success: false,
        error: 'Only confirmed paid upcoming sessions can be rescheduled.',
      });
    }

    const sessionState = callRequest.videoSession?.status || 'waiting';
    if (
      sessionState !== 'waiting' ||
      (callRequest.videoSession?.bothConnectedSeconds || 0) > 0
    ) {
      return res.status(400).json({
        success: false,
        error: 'Calls that have already started or finished cannot be rescheduled.',
      });
    }

    if ((callRequest.rescheduleCount || 0) >= 1) {
      return res.status(400).json({
        success: false,
        error:
          'This booking has already been rescheduled once. Use Cancel & Refund if you cannot attend.',
      });
    }

    if (callRequest.rescheduleProposal?.status === 'pending') {
      return res.status(400).json({
        success: false,
        error:
          'A reschedule request is already waiting for the learner to respond.',
      });
    }

    const currentStartMs = callRequest.scheduledAt
      ? new Date(callRequest.scheduledAt).getTime()
      : 0;
    const fifteenMinsMs = 15 * 60 * 1000;
    if (currentStartMs > 0 && currentStartMs - Date.now() < fifteenMinsMs) {
      return res.status(400).json({
        success: false,
        error:
          'Rescheduling is locked within 15 minutes of the scheduled start time.',
      });
    }

    if (!Array.isArray(proposedSlots) || proposedSlots.length === 0 || proposedSlots.length > 3) {
      return res.status(400).json({
        success: false,
        error: 'Please propose between 1 and 3 new time slots.',
      });
    }

    const durMins = Number(callRequest.durationMinutes) || 30;
    const parsedDates = [];
    const seenMs = new Set();

    for (const rawSlot of proposedSlots) {
      const slotMs = new Date(rawSlot).getTime();
      if (Number.isNaN(slotMs)) {
        return res.status(400).json({
          success: false,
          error: 'One of the proposed time slots is invalid.',
        });
      }
      if (slotMs < Date.now() + 15 * 60 * 1000) {
        return res.status(400).json({
          success: false,
          error: 'Every proposed slot must be at least 15 minutes in the future.',
        });
      }
      if (seenMs.has(slotMs)) continue;
      seenMs.add(slotMs);

      const conflict = await findOverlappingBooking(
        callRequest.recipient,
        slotMs,
        slotMs + durMins * 60 * 1000,
        callRequest._id,
        { includePending: false }
      );
      if (conflict) {
        return res.status(409).json({
          success: false,
          error: `Proposed slot (${formatIST(slotMs)}) overlaps with another confirmed call.`,
        });
      }
      parsedDates.push(new Date(slotMs));
    }

    const cleanReason =
      typeof reason === 'string' && reason.trim()
        ? reason.trim().slice(0, 300)
        : 'Schedule clash — mentor proposed new time slots';

    callRequest.rescheduleProposal = {
      status: 'pending',
      proposedBy: 'expert',
      proposedSlots: parsedDates.sort((a, b) => a.getTime() - b.getTime()),
      reason: cleanReason,
      proposedAt: new Date(),
      previousScheduledAt: callRequest.scheduledAt,
    };
    callRequest.markModified('rescheduleProposal');
    await callRequest.save();

    callRequest = await CallRequest.findById(req.params.id)
      .select('-videoSession.processedWebhookIds')
      .populate('requester', 'name email slug profileImage expoPushToken')
      .populate('recipient', 'name email slug profileImage expoPushToken');

    try {
      const student = callRequest.requester;
      const expert = callRequest.recipient;
      const slotsListText = parsedDates.map((d, i) => `${i + 1}. ${formatIST(d)} IST`).join('\n');

      await Promise.all([
        sendPushNotification(
          student._id,
          '📅 Reschedule Request from Mentor',
          `${expert.name} proposed ${parsedDates.length} new time(s) for "${callRequest.topic}". Tap Bookings to pick a slot or claim a 100% refund.`
        ),
        student.email &&
          sendEmail({
            email: student.email,
            priority: 'critical',
            subject: `📅 ${expert.name} requested to reschedule your 1:1 call`,
            message: `Hi ${student.name.split(' ')[0]},\n\n${expert.name} requested to reschedule your ${durMins}-min session ("${callRequest.topic}").\n\nReason: "${cleanReason}"\n\nProposed New Time(s):\n${slotsListText}\n\nOpen the YBC app → Bookings tab to confirm a new time (₹0 extra charge) or decline for an automatic 100% Refund Wallet credit.\n\nYour YBC Team`,
          }),
      ]);
    } catch (notifyErr) {
      console.error('Reschedule notification warning:', notifyErr.message);
    }

    res.status(200).json({ success: true, data: callRequest });
  } catch (error) {
    next(error);
  }
};

// =========================================================================
// LEARNER RESPONDS TO RESCHEDULE (ACCEPT NEW SLOT OR DECLINE FOR 100% REFUND)
// @route PUT /api/v1/requests/:id/reschedule/respond
// =========================================================================
exports.respondToReschedule = async (req, res, next) => {
  try {
    const { action, selectedSlot } = req.body;

    if (!['accept', 'decline'].includes(action)) {
      return res.status(400).json({
        success: false,
        error: 'Action must be either "accept" or "decline".',
      });
    }

    let callRequest = await CallRequest.findById(req.params.id);
    if (!callRequest) {
      return res.status(404).json({ success: false, error: 'Booking not found.' });
    }

    if (callRequest.requester.toString() !== req.user.id) {
      return res.status(403).json({
        success: false,
        error: 'Only the learner can respond to a mentor reschedule request.',
      });
    }

    if (callRequest.status !== 'accepted' || callRequest.paymentStatus !== 'paid') {
      return res.status(400).json({
        success: false,
        error: 'This booking is no longer an active paid session.',
      });
    }

    if (callRequest.rescheduleProposal?.status !== 'pending') {
      return res.status(400).json({
        success: false,
        error: 'There is no pending reschedule request on this booking.',
      });
    }

    const durMins = Number(callRequest.durationMinutes) || 30;

    if (action === 'accept') {
      if (!selectedSlot) {
        return res.status(400).json({
          success: false,
          error: 'Please choose one of the mentor’s proposed time slots.',
        });
      }

      const selectedMs = new Date(selectedSlot).getTime();
      if (Number.isNaN(selectedMs) || selectedMs < Date.now() + 5 * 60 * 1000) {
        return res.status(400).json({
          success: false,
          error: 'Selected time slot is no longer in the future. You may decline for a 100% refund.',
        });
      }

      const validMatch = (callRequest.rescheduleProposal.proposedSlots || []).some(
        (d) => Math.abs(new Date(d).getTime() - selectedMs) < 60 * 1000
      );
      if (!validMatch) {
        return res.status(400).json({
          success: false,
          error: 'Selected slot does not match the mentor’s proposed options.',
        });
      }

      const endMs = selectedMs + durMins * 60 * 1000;

      const lockResult = await withExpertSlotLock(callRequest.recipient, async () => {
        const conflict = await findOverlappingBooking(
          callRequest.recipient,
          selectedMs,
          endMs,
          callRequest._id,
          { includePending: false }
        );
        if (conflict) {
          return { conflict: true };
        }

        callRequest.scheduledAt = new Date(selectedMs);
        callRequest.scheduledEndAt = new Date(endMs);
        callRequest.reminderEmailSent = false;
        callRequest.rescheduleCount = (callRequest.rescheduleCount || 0) + 1;
        callRequest.rescheduleProposal.status = 'accepted';
        callRequest.rescheduleProposal.respondedAt = new Date();
        callRequest.markModified('rescheduleProposal');
        ensureBookingVideoSession(callRequest);
        await callRequest.save();
        return { conflict: false };
      });

      if (lockResult.conflict) {
        return res.status(409).json({
          success: false,
          error: 'That slot was just booked by someone else. Please pick another proposed slot or claim a 100% refund.',
        });
      }
    } else {
      const proposalReason = callRequest.rescheduleProposal?.reason || 'Schedule change';
      callRequest.status = 'cancelled';
      callRequest.cancelledBy = 'expert';
      callRequest.cancelReason = `Mentor requested reschedule (${proposalReason}) — Learner chose 100% refund`;
      callRequest.cancelledAt = new Date();
      callRequest.paymentStatus = 'failed';
      ensureBookingVideoSession(callRequest);
      callRequest.videoSession.status = 'expert_no_show';
      callRequest.videoSession.completionReason = 'expert_reschedule_declined_refund';
      callRequest.zoomMeeting.status = 'expert_no_show';
      callRequest.rescheduleProposal.status = 'declined';
      callRequest.rescheduleProposal.respondedAt = new Date();
      callRequest.markModified('videoSession');
      callRequest.markModified('zoomMeeting');
      callRequest.markModified('rescheduleProposal');
      await callRequest.save();
    }

    callRequest = await CallRequest.findById(req.params.id)
      .select('-videoSession.processedWebhookIds')
      .populate('requester', 'name email slug profileImage expoPushToken')
      .populate('recipient', 'name email slug profileImage expoPushToken');

    try {
      const student = callRequest.requester;
      const expert = callRequest.recipient;
      const newIst = formatIST(callRequest.scheduledAt);

if (action === 'accept') {
        await Promise.all([
          sendPushNotification(
            expert._id,
            '✅ Reschedule Confirmed!',
            `${student.name} confirmed the new time: ${newIst} IST for "${callRequest.topic}".`
          ),
          callRequest.googleCalendarEventId &&
            (async () => {
              const mentorProfile = await Profile.findOne({
                user: expert._id,
              }).select('googleCalendar');
              if (mentorProfile?.googleCalendar?.isConnected) {
                await updateCalendarEvent(mentorProfile, callRequest.googleCalendarEventId, {
                  scheduledAt: callRequest.scheduledAt,
                  durationMinutes: durMins,
                  topic: callRequest.topic,
                });
              }
            })(),
        ]);
      } else {
        await Promise.all([
          callRequest.googleCalendarEventId &&
            (async () => {
              const mentorProfile = await Profile.findOne({
                user: expert._id,
              }).select('googleCalendar');
              if (mentorProfile?.googleCalendar?.isConnected) {
                await deleteCalendarEvent(mentorProfile, callRequest.googleCalendarEventId);
                await CallRequest.updateOne(
                  { _id: callRequest._id },
                  { $set: { googleCalendarEventId: '' } }
                );
              }
            })(),
          sendPushNotification(
            expert._id,
            'Reschedule Declined • Session Refunded',
            `${student.name} could not make the new times for "${callRequest.topic}". 100% refund was issued to the learner.`
          ),
          sendPushNotification(
            student._id,
            '💰 100% Refund Credited to Wallet',
            `Your ₹${callRequest.amount} for "${callRequest.topic}" is now in your Refund Wallet ready to withdraw.`
          ),
          student.email &&
            sendEmail({
              email: student.email,
              priority: 'critical',
              subject: `💰 100% Refund Credited (₹${callRequest.amount}) — YBC`,
              message: `Hi ${student.name.split(' ')[0]},\n\nSince the rescheduled times did not work for your session ("${callRequest.topic}") with ${expert.name}, your booking has been cancelled and 100% of ₹${callRequest.amount} has been credited to your YBC Refund Wallet.\n\nOpen My Wallet in the app to claim it directly to your UPI.\n\nYour YBC Team`,
            }),
        ]);
      }
    } catch (notifyErr) {
      console.error('Reschedule response notification warning:', notifyErr.message);
    }

    res.status(200).json({ success: true, data: callRequest });
  } catch (error) {
    next(error);
  }
};

// =========================================================================
// CREATE QUICK QUESTION / RESUME CHECK (₹49–₹999 ASYNC Q&A, ZERO VIDEO COST)
// @route POST /api/v1/requests/quick-question
// =========================================================================
exports.createQuickQuestion = async (req, res, next) => {
  try {
    const { recipientId, topic, questionText, attachmentUrl } = req.body || {};

    if (!recipientId || !mongoose.Types.ObjectId.isValid(recipientId)) {
      return res.status(400).json({ success: false, error: 'Valid mentor ID is required.' });
    }
    if (String(req.user.id) === String(recipientId)) {
      return res.status(400).json({ success: false, error: 'Cannot send a question to yourself.' });
    }
    if (typeof topic !== 'string' || !topic.trim()) {
      return res.status(400).json({ success: false, error: 'Please enter a short question title.' });
    }
    if (typeof questionText !== 'string' || questionText.trim().length < 10) {
      return res.status(400).json({
        success: false,
        error: 'Please write at least 10 characters explaining your question.',
      });
    }

    const expertProfile = await Profile.findOne({ user: recipientId }).lean();
    if (!expertProfile || expertProfile.role !== 'expert') {
      return res.status(404).json({ success: false, error: 'Mentor profile not found.' });
    }

    if (!expertProfile.quickQuestion?.isEnabled) {
      return res.status(400).json({
        success: false,
        error: 'This mentor has not enabled Quick Questions right now.',
      });
    }

    const price = Math.max(
      49,
      Math.min(999, Math.round(Number(expertProfile.quickQuestion.price) || 99))
    );
    const replyWindowHours = [24, 48, 72].includes(
      Number(expertProfile.quickQuestion.replyWindowHours)
    )
      ? Number(expertProfile.quickQuestion.replyWindowHours)
      : 48;

    const cleanAttachment =
      typeof attachmentUrl === 'string' && attachmentUrl.trim()
        ? attachmentUrl.trim().slice(0, 500)
        : '';

    const created = await CallRequest.create({
      requester: req.user.id,
      recipient: recipientId,
      requestType: 'quick_question',
      isInstantBooking: true,
      topic: topic.trim().slice(0, 100),
      message: questionText.trim().slice(0, 500),
      amount: price,
      status: 'holding',
      paymentStatus: 'pending',
      expiresAt: new Date(Date.now() + 15 * 60 * 1000),
      quickQuestion: {
        questionText: questionText.trim().slice(0, 1500),
        attachmentUrl: cleanAttachment,
        replyWindowHours,
      },
    });

    res.status(201).json({ success: true, data: created });
  } catch (error) {
    next(error);
  }
};

// =========================================================================
// MENTOR REPLIES TO QUICK QUESTION (COMPLETES & UNLOCKS 90% PAYOUT)
// @route POST /api/v1/requests/:id/quick-reply
// =========================================================================
exports.replyToQuickQuestion = async (req, res, next) => {
  try {
    const { replyText, replyLink } = req.body || {};

    if (typeof replyText !== 'string' || replyText.trim().length < 10) {
      return res.status(400).json({
        success: false,
        error: 'Please write a helpful reply of at least 10 characters.',
      });
    }

    let callRequest = await CallRequest.findById(req.params.id);
    if (!callRequest) {
      return res.status(404).json({ success: false, error: 'Quick Question not found.' });
    }

    if (callRequest.recipient.toString() !== req.user.id) {
      return res.status(403).json({
        success: false,
        error: 'Only the mentor can reply to this Quick Question.',
      });
    }

    if (callRequest.requestType !== 'quick_question') {
      return res.status(400).json({
        success: false,
        error: 'This booking is not a Quick Question.',
      });
    }

    if (callRequest.status !== 'accepted' || callRequest.paymentStatus !== 'paid') {
      return res.status(400).json({
        success: false,
        error: 'This Quick Question is not active for reply.',
      });
    }

    if (
      callRequest.quickQuestion?.dueAt &&
      new Date(callRequest.quickQuestion.dueAt).getTime() <= Date.now()
    ) {
      await expireOverdueQuickQuestions(req.user.id);
      return res.status(400).json({
        success: false,
        error: 'The reply deadline passed and 100% was refunded to the learner.',
      });
    }

    const cleanReply = replyText.trim().slice(0, 2500);
    const cleanReplyLink =
      typeof replyLink === 'string' && replyLink.trim()
        ? replyLink.trim().slice(0, 500)
        : '';

    callRequest.quickQuestion = {
      ...(callRequest.quickQuestion?.toObject?.() || callRequest.quickQuestion || {}),
      replyText: cleanReply,
      replyLink: cleanReplyLink,
      repliedAt: new Date(),
    };
    callRequest.status = 'completed';
    callRequest.paymentStatus = 'payout_ready';
    callRequest.markModified('quickQuestion');
    await callRequest.save();

    callRequest = await CallRequest.findById(req.params.id)
      .select('-videoSession.processedWebhookIds')
      .populate('requester', 'name email slug profileImage expoPushToken')
      .populate('recipient', 'name email slug profileImage expoPushToken');

    try {
      const student = callRequest.requester;
      const expert = callRequest.recipient;
      await Promise.all([
        sendPushNotification(
          student._id,
          `💬 ${expert.name} Replied to Your Question!`,
          `Tap Bookings to read ${expert.name}'s answer to "${callRequest.topic}".`
        ),
        student.email &&
          sendEmail({
            email: student.email,
            priority: 'critical',
            subject: `💬 ${expert.name} replied to your Quick Question on YBC`,
            message: `Hi ${student.name.split(' ')[0]},\n\n${expert.name} has answered your Quick Question ("${callRequest.topic}"):\n\n"${cleanReply}"${
              cleanReplyLink ? `\n\nResource Link: ${cleanReplyLink}` : ''
            }\n\nOpen the YBC app → Bookings tab to read it anytime and leave a rating.\n\nYour YBC Team`,
          }),
      ]);
    } catch (notifyErr) {
      console.error('Quick reply notification warning:', notifyErr.message);
    }

    res.status(200).json({ success: true, data: callRequest });
  } catch (error) {
    next(error);
  }
};