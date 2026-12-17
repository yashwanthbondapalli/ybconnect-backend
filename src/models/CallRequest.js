// backend/src/models/CallRequest.js
const mongoose = require('mongoose');

const ReviewSubSchema = new mongoose.Schema(
  {
    rating: { type: Number, min: 1, max: 5 },
    feedback: { type: String, maxLength: 500 },
    submittedAt: { type: Date },
  },
  { _id: false }
);

const CallRequestSchema = new mongoose.Schema(
  {
    requester: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    recipient: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    topic: { type: String, required: true, maxLength: 100 },
    message: { type: String, maxLength: 500 },

    // ⚡ BOOKING MODE & 💬 QUICK QUESTION (₹49–₹999 ASYNC Q&A)
    requestType: {
      type: String,
      enum: ['video_call', 'quick_question'],
      default: 'video_call',
    },
    isInstantBooking: { type: Boolean, default: false },
    quickQuestion: {
      questionText: { type: String, maxLength: 1500 },
      attachmentUrl: { type: String, maxLength: 500 },
      replyText: { type: String, maxLength: 2500 },
      replyLink: { type: String, maxLength: 500 },
      repliedAt: { type: Date },
      replyWindowHours: { type: Number, default: 48 },
      dueAt: { type: Date },
    },

    // Custom Offer / Negotiation Fields
    budget: {
      min: { type: Number },
      max: { type: Number },
    },
    proposedSlots: [{ type: Date }],

    // TTL expiration (auto-cleans abandoned unpaid instant-booking / quick-question holds)
    expiresAt: { type: Date },

    status: {
      type: String,
      enum: ['holding', 'pending', 'offer_made', 'accepted', 'rejected', 'completed', 'cancelled'],
      default: 'pending',
    },

    // 🚀 APPROVAL & CANCELLATION AUDIT FIELDS
    expertApprovedAt: { type: Date },
    cancelledBy: {
      type: String,
      enum: ['student', 'expert', 'system'],
    },
    cancelReason: { type: String, maxLength: 300 },
    cancelledAt: { type: Date },

    // 🚀 MENTOR RESCHEDULE PROPOSAL (1 CHANCE PER BOOKING)
    rescheduleCount: { type: Number, default: 0 },
    rescheduleProposal: {
      status: {
        type: String,
        enum: ['none', 'pending', 'accepted', 'declined'],
        default: 'none',
      },
      proposedBy: {
        type: String,
        enum: ['expert', 'student'],
      },
      proposedSlots: [{ type: Date }],
      reason: { type: String, maxLength: 300 },
      proposedAt: { type: Date },
      previousScheduledAt: { type: Date },
      respondedAt: { type: Date },
    },

    // 🚀 TIMING & DURATION FIELDS
    scheduledAt: { type: Date },
    scheduledEndAt: { type: Date },
    durationMinutes: {
      type: Number,
      enum: [10, 20, 30, 40, 60],
      default: 30,
    },
    timezone: { type: String, default: 'Asia/Kolkata' },

    // 🚀 ZERO-LOSS PRICING, SERVICE FEE & COMMISSION SNAPSHOT
    baseAmount: { type: Number, default: 0 },
    serviceAndVideoFee: { type: Number, default: 0 },
    amount: { type: Number }, // Total INR charged to learner (baseAmount + serviceAndVideoFee)
    financials: {
      baseAmount: { type: Number, default: 0 },
      serviceAndVideoFee: { type: Number, default: 0 },
      grossAmount: { type: Number, default: 0 },
      platformFeePercent: { type: Number, default: 10 },
      platformFeeAmount: { type: Number, default: 0 },
      expertNetAmount: { type: Number, default: 0 },
      currency: { type: String, default: 'INR' },
    },

reminderEmailSent: { type: Boolean, default: false },
    nudgesSent: { type: Number, default: 0 },
    googleCalendarEventId: { type: String, default: '' },

    // --- PAYMENT FIELDS ---
    paymentStatus: {
      type: String,
      enum: [
        'pending',
        'paid',
        'failed',
        'payout_ready',
        'payout_processing',
        'refund_processing',
        'refunded',
      ],
      default: 'pending',
    },
    razorpayOrderId: { type: String },
    razorpayPaymentId: { type: String },

    // 🚀 LIVEKIT VIDEO SESSION STATE MACHINE
    videoProvider: {
      type: String,
      enum: ['livekit', 'zoom'],
      default: 'livekit',
    },
    videoSession: {
      roomName: { type: String },
      roomSid: { type: String },
      status: {
        type: String,
        enum: [
          'waiting',
          'in_progress',
          'completed',
          'expert_no_show',
          'student_no_show',
          'both_no_show',
        ],
        default: 'waiting',
      },
      expertLastSeenAt: { type: Date },
      studentLastSeenAt: { type: Date },
      expertJoinedAt: { type: Date },
      studentJoinedAt: { type: Date },
      expertLastJoinedAt: { type: Date },
      studentLastJoinedAt: { type: Date },
      expertLeftAt: { type: Date },
      studentLeftAt: { type: Date },
      overlapStartedAt: { type: Date },
      expertPresentSeconds: { type: Number, default: 0 },
      studentPresentSeconds: { type: Number, default: 0 },
      bothConnectedSeconds: { type: Number, default: 0 },
      actualDurationMinutes: { type: Number, default: 0 },
      completionReason: { type: String },
      endedAt: { type: Date },
      processedWebhookIds: [{ type: String }],
    },

    // --- LEGACY ZOOM FIELDS (Kept synced with videoSession for 100% compatibility) ---
    zoomMeeting: {
      meetingId: { type: String },
      startUrl: { type: String },
      joinUrl: { type: String },
      expertJoinedAt: { type: Date },
      studentJoinedAt: { type: Date },
      lastParticipantJoinTime: { type: Date },
      durationSeconds: { type: Number, default: 0 },
      actualDurationMinutes: { type: Number, default: 0 },
      status: {
        type: String,
        enum: ['waiting', 'in_progress', 'completed', 'expert_no_show', 'student_no_show'],
        default: 'waiting',
      },
      review: ReviewSubSchema,
    },

    review: ReviewSubSchema,
  },
  { timestamps: true }
);

CallRequestSchema.pre('save', function () {
  const duration = Number(this.durationMinutes) || 30;
  this.durationMinutes = duration;

  if (this.scheduledAt) {
    this.scheduledEndAt = new Date(new Date(this.scheduledAt).getTime() + duration * 60 * 1000);
  }

  const totalCharge = typeof this.amount === 'number' && this.amount > 0 ? Math.round(this.amount) : 0;
  const savedFee =
    typeof this.serviceAndVideoFee === 'number' && this.serviceAndVideoFee >= 0
      ? Math.round(this.serviceAndVideoFee)
      : 0;
  const mentorBase =
    typeof this.baseAmount === 'number' && this.baseAmount > 0
      ? Math.round(this.baseAmount)
      : Math.max(0, totalCharge - savedFee);

  if (totalCharge > 0 || mentorBase > 0) {
    const gross = totalCharge > 0 ? totalCharge : mentorBase + savedFee;
    const base = mentorBase > 0 ? mentorBase : Math.max(0, gross - savedFee);
    const feePercent = this.financials?.platformFeePercent ?? 10;
    const feeAmount = Math.round((base * feePercent) / 100);

    this.baseAmount = base;
    this.serviceAndVideoFee = savedFee;
    this.amount = gross;

    this.financials = {
      baseAmount: base,
      serviceAndVideoFee: savedFee,
      grossAmount: gross,
      platformFeePercent: feePercent,
      platformFeeAmount: feeAmount,
      expertNetAmount: Math.max(0, base - feeAmount),
      currency: 'INR',
    };
  }
});

CallRequestSchema.index({ requester: 1 });
CallRequestSchema.index({ recipient: 1 });
CallRequestSchema.index({ requester: 1, recipient: 1 });
CallRequestSchema.index({ recipient: 1, status: 1, scheduledAt: 1, scheduledEndAt: 1 });
CallRequestSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

module.exports = mongoose.model('CallRequest', CallRequestSchema);