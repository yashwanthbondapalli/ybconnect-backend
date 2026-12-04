// backend/src/controllers/requestController.js
const mongoose = require('mongoose');
const CallRequest = require('../models/CallRequest');
const Profile = require('../models/Profile');
const User = require('../models/User');
const sendEmail = require('../utils/emailHelper');
const sendPushNotification = require('../utils/pushHelper');
const { ensureBookingVideoSession } = require('../utils/livekitHelper');

const DEFAULT_FLOOR_BY_DURATION = {
  10: 10, // Change to 199 before Play Store launch if you no longer need ₹10 test calls
  20: 299,
  30: 499,
  40: 599,
  60: 999,
};

const NUDGE_COOLDOWN_MS = 2 * 60 * 1000; // 2 minutes between nudges
const nudgeCooldownMap = new Map();

const hasValidPushToken = (userObj) =>
  typeof userObj?.expoPushToken === 'string' &&
  userObj.expoPushToken.startsWith('ExponentPushToken');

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

/**
 * Checks whether `[startMs, endMs]` overlaps any already-accepted booking for the expert
 */
const findOverlappingBooking = async (expertId, startMs, endMs, excludeRequestId = null) => {
  const windowLookback = new Date(startMs - 2 * 60 * 60 * 1000);
  const windowLookahead = new Date(endMs + 2 * 60 * 60 * 1000);

  const query = {
    recipient: new mongoose.Types.ObjectId(expertId),
    status: 'accepted',
    scheduledAt: { $gte: windowLookback, $lte: windowLookahead },
  };
  if (excludeRequestId) {
    query._id = { $ne: new mongoose.Types.ObjectId(excludeRequestId) };
  }

  const candidates = await CallRequest.collection.find(query).toArray();
  const nowMs = Date.now();

  return candidates.find((item) => {
    const existingStartMs = new Date(item.scheduledAt).getTime();
    if (existingStartMs < nowMs && item.paymentStatus !== 'paid') {
      return false;
    }
    const durMins = Number(item.durationMinutes) || 30;
    const existingEndMs = item.scheduledEndAt
      ? new Date(item.scheduledEndAt).getTime()
      : existingStartMs + durMins * 60 * 1000;
    return startMs < existingEndMs && endMs > existingStartMs;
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
// CASE 2: STUDENT REQUESTS A SPECIFIC SLOT & PACKAGE (APPROVAL-FIRST)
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

    const slotEndMs = slotStartMs + requestedDuration * 60 * 1000;

    const overlappingRequest = await findOverlappingBooking(recipientId, slotStartMs, slotEndMs);
    if (overlappingRequest) {
      return res.status(409).json({
        success: false,
        error: 'This time slot is already booked! Please pick another time.',
      });
    }

    const callRequest = new CallRequest({
      requester: req.user.id,
      recipient: recipientId,
      topic: topic.trim(),
      message: message ? message.trim() : '',
      amount,
      durationMinutes: requestedDuration,
      scheduledAt: new Date(slotStartMs),
      scheduledEndAt: new Date(slotEndMs),
      status: 'pending',
      paymentStatus: 'pending',
      expiresAt: undefined,
    });

    ensureBookingVideoSession(callRequest);
    await callRequest.save();

    const populated = await CallRequest.findById(callRequest._id)
      .populate('requester', 'name email')
      .populate('recipient', 'name email expoPushToken');

    // Push-first; fallback to email only if Mentor lacks an active push token
    try {
      const istString = formatIST(slotStartMs);
      const notifyTasks = [
        sendPushNotification(
          recipientId,
          '📩 New Session Request!',
          `${populated.requester.name} requested a ${requestedDuration}m call (₹${amount}) on ${istString}. Tap to Accept or Decline!`
        ),
      ];

      if (populated.recipient?.email && !hasValidPushToken(populated.recipient)) {
        notifyTasks.push(
          sendEmail({
            email: populated.recipient.email,
            priority: 'normal',
            subject: `📩 New Booking Request from ${populated.requester.name}`,
            message: `Hi ${populated.recipient.name},\n\n${populated.requester.name} has requested a 1:1 mentorship session with you!\n\nDetails:\n- Topic: ${populated.topic}\n- Message: ${populated.message || 'N/A'}\n- Package: ${requestedDuration} Minutes (₹${amount})\n- Requested Time: ${istString} (IST)\n\nOpen YB Connect -> Bookings -> Accept or Decline.`,
          })
        );
      }

      await Promise.all(notifyTasks);
    } catch (notifyErr) {
      console.error('Failed to send new request notification:', notifyErr.message);
    }

    res.status(201).json({ success: true, data: callRequest });
  } catch (error) {
    next(error);
  }
};

// ==========================================
// FETCH BOOKINGS FOR LOGGED-IN USER (Capped + Stripped of Heavy Webhook Arrays)
// ==========================================
exports.getRequests = async (req, res, next) => {
  try {
    let requests = await CallRequest.find({
      $or: [{ requester: req.user.id }, { recipient: req.user.id }],
    })
      .select('-videoSession.processedWebhookIds')
      .populate('requester', 'name slug profileImage')
      .populate('recipient', 'name slug profileImage')
      .sort({ createdAt: -1 })
      .limit(60)
      .lean();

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
          callRequest._id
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
            error: 'This session is already paid. Use Emergency Cancel instead.',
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

        if (callRequest.paymentStatus === 'paid' && startMs > 0) {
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
            : 'Emergency cancellation by mentor';
        callRequest.cancelledAt = new Date();

        if (wasPaid) {
          callRequest.paymentStatus = 'failed';
          ensureBookingVideoSession(callRequest);
          callRequest.videoSession.status = 'expert_no_show';
          callRequest.videoSession.completionReason = 'expert_emergency_cancelled';
          callRequest.zoomMeeting.status = 'expert_no_show';
          callRequest.markModified('videoSession');
          callRequest.markModified('zoomMeeting');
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
          callRequest._id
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

    // 3. PUSH-FIRST NOTIFICATIONS (Email fallback if no push token; Critical email always for Paid Refund)
    try {
      const student = callRequest.requester;
      const expert = callRequest.recipient;
      const istTime = formatIST(callRequest.scheduledAt);
      const dur = callRequest.durationMinutes || 30;
      const studentHasPush = hasValidPushToken(student);

      if (notificationAction === 'mentor_accepted') {
        const tasks = [
          sendPushNotification(
            student._id,
            '✅ Request Accepted! Complete Payment',
            `${expert.name} accepted your ${dur}m session for ${istTime}. Tap Bookings to pay ₹${callRequest.amount} and confirm!`
          ),
        ];
        if (student.email && !studentHasPush) {
          tasks.push(
            sendEmail({
              email: student.email,
              priority: 'normal',
              subject: `✅ ${expert.name} Accepted Your Session Request!`,
              message: `Hi ${student.name.split(' ')[0]},\n\n${expert.name} accepted your ${dur}-minute 1:1 session ("${callRequest.topic}") for ${istTime} (IST).\nSession Fee: ₹${callRequest.amount}\n\nOpen YB Connect -> Bookings -> Pay ₹${callRequest.amount} to confirm.`,
            })
          );
        }
        await Promise.all(tasks);
      } else if (notificationAction === 'mentor_rejected') {
        const tasks = [
          sendPushNotification(
            student._id,
            'Session Request Declined',
            `${expert.name} is unavailable for "${callRequest.topic}" at that time. No payment was charged.`
          ),
        ];
        if (student.email && !studentHasPush) {
          tasks.push(
            sendEmail({
              email: student.email,
              priority: 'normal',
              subject: `Update on your session request with ${expert.name}`,
              message: `Hi ${student.name.split(' ')[0]},\n\n${expert.name} was unable to accept your session request for "${callRequest.topic}" (${istTime}).\nReason: ${callRequest.cancelReason}\n\nNo payment was charged.`,
            })
          );
        }
        await Promise.all(tasks);
      } else if (notificationAction === 'mentor_cancelled_paid') {
        // Financial refund -> ALWAYS send Push + Critical Email
        await Promise.all([
          sendPushNotification(
            student._id,
            '⚠️ Session Cancelled • 100% Refund Credited',
            `${expert.name} had an emergency and cancelled the session on ${istTime}. ₹${callRequest.amount} is now in your Refund Wallet.`
          ),
          student.email &&
            sendEmail({
              email: student.email,
              priority: 'critical',
              subject: `⚠️ Session Cancelled by ${expert.name} - 100% Refund Credited`,
              message: `Hi ${student.name.split(' ')[0]},\n\nUnfortunately, ${expert.name} had to cancel your upcoming session ("${callRequest.topic}") scheduled for ${istTime} (IST).\n\nReason: "${callRequest.cancelReason}"\n\n💰 100% Refund Issued: Your full payment of ₹${callRequest.amount} has been automatically credited to your YB Connect Refund Wallet. You can withdraw it directly from your Dashboard in the app.\n\nWe apologize for the inconvenience.\nYour YB Connect Team`,
            }),
        ]);
      } else if (notificationAction === 'mentor_cancelled_unpaid') {
        await sendPushNotification(
          student._id,
          'Session Cancelled by Mentor',
          `${expert.name} cancelled the unpaid session for "${callRequest.topic}".`
        );
      } else if (notificationAction === 'mentor_offer_made') {
        const tasks = [
          sendPushNotification(
            student._id,
            'Offer Received! 🔔',
            `${expert.name} sent you an offer of ₹${callRequest.amount} (${dur}m). Tap to review and pick a slot!`
          ),
        ];
        if (student.email && !studentHasPush) {
          tasks.push(
            sendEmail({
              email: student.email,
              priority: 'normal',
              subject: `🔔 Action Required: ${expert.name} sent you an offer!`,
              message: `Hi ${student.name.split(' ')[0]},\n\n${expert.name} reviewed your request and proposed time slots for ₹${callRequest.amount} (${dur} mins).\n\nOpen YB Connect -> Bookings to select a time and pay.`,
            })
          );
        }
        await Promise.all(tasks);
      }
    } catch (notifyErr) {
      console.error('⚠️ Notification dispatch warning:', notifyErr.message);
    }

    res.status(200).json({ success: true, data: callRequest });
  } catch (error) {
    next(error);
  }
};

// @desc    Submit a rating and review for a completed session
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

    const isRequester = request.requester._id.toString() === req.user.id;
    const isRecipient = request.recipient._id.toString() === req.user.id;

    // Security check: only participants of this booking can send reminders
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

    // 2-minute anti-spam cooldown per booking/user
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

    // Save Brevo quota: send nudge email ONLY if receiver has no active push token
    if (receiver.email && !hasValidPushToken(receiver)) {
      try {
        await sendEmail({
          email: receiver.email,
          priority: 'normal',
          subject: `🔔 Urgent: ${senderFirstName} is waiting in your YB Connect call!`,
          message: `Hi ${receiver.name.split(' ')[0]},\n\n${finalNotificationMsg}\n\nOpen the YB Connect app and go to your Bookings tab to join the video call.\n\nThank you,\nYour YB Connect Team`,
        });
      } catch (emailErr) {}
    }

    res.status(200).json({ success: true, nudgesSent: request.nudgesSent });
  } catch (error) {
    next(error);
  }
};