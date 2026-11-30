// backend/src/models/PlatformConfig.js
const mongoose = require('mongoose');

const PlatformConfigSchema = new mongoose.Schema(
  {
    key: {
      type: String,
      default: 'global',
      unique: true,
      immutable: true,
    },
    // Set to 0 in MongoDB anytime to make Mentor or Org activation 100% free (auto-opens fields)
    mentorVerificationFee: {
      type: Number,
      default: 99,
      min: 0,
    },
    orgVerificationFee: {
      type: Number,
      default: 99,
      min: 0,
    },
    currency: {
      type: String,
      default: 'INR',
      trim: true,
    },
  },
  { timestamps: true }
);

PlatformConfigSchema.statics.getLiveConfig = async function () {
  let config = await this.findOne({ key: 'global' });
  if (!config) {
    config = await this.create({
      key: 'global',
      mentorVerificationFee: 99,
      orgVerificationFee: 99,
      currency: 'INR',
    });
  }
  return {
    mentorVerificationFee: Math.max(0, Math.round(Number(config.mentorVerificationFee) || 0)),
    orgVerificationFee: Math.max(0, Math.round(Number(config.orgVerificationFee) || 0)),
    currency: config.currency || 'INR',
  };
};

module.exports = mongoose.model('PlatformConfig', PlatformConfigSchema);