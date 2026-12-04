// backend/src/models/PushCampaign.js
const mongoose = require('mongoose');

const PushCampaignSchema = new mongoose.Schema(
  {
    title: {
      type: String,
      required: true,
      trim: true,
      maxlength: 100,
    },
    body: {
      type: String,
      required: true,
      trim: true,
      maxlength: 240,
    },
    imageUrl: {
      type: String,
      default: '',
      trim: true,
    },
    // 'afternoon' = 12:30 PM IST | 'evening' = 7:30 PM IST | 'any' = either slot | 'instant' = fires within 2 mins
    slot: {
      type: String,
      enum: ['afternoon', 'evening', 'any', 'instant'],
      default: 'any',
    },
    targetScreen: {
      type: String,
      default: 'Home',
      trim: true,
    },
    isActive: {
      type: Boolean,
      default: true,
    },
    // If true, automatically turns off after sending once (great for festivals / one-off viral memes)
    isOneTime: {
      type: Boolean,
      default: false,
    },
    // Higher number goes first (e.g., set 10 to push a trending campaign ahead of normal 0 campaigns)
    priority: {
      type: Number,
      default: 0,
    },
    // Optional: for 'instant' blasts, schedule a future date/time (leave null to send immediately)
    scheduledFor: {
      type: Date,
      default: null,
    },
    // Put your own account email to preview on ONLY your phone; leave '' to send to all users
    testEmail: {
      type: String,
      default: '',
      trim: true,
      lowercase: true,
    },
    sentCount: {
      type: Number,
      default: 0,
    },
    lastSentAt: {
      type: Date,
      default: null,
    },
  },
  { timestamps: true }
);

PushCampaignSchema.index({ isActive: 1, slot: 1, priority: -1, lastSentAt: 1 });

module.exports = mongoose.model('PushCampaign', PushCampaignSchema);