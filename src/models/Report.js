// backend/src/models/Report.js
const mongoose = require('mongoose');

const reportSchema = new mongoose.Schema(
  {
    reporter: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
      index: true,
    },
    reportedUser: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
      index: true,
    },
    contentId: {
      type: String,
      required: true,
      trim: true,
      maxlength: 100,
      index: true,
    },
    contentType: {
      type: String,
      required: true,
      trim: true,
      maxlength: 50,
      default: 'post',
    },
    reportedContentSnapshot: {
      type: String,
      default: '',
      trim: true,
      maxlength: 2000,
    },
    reasonCategory: {
      type: String,
      required: true,
      trim: true,
      maxlength: 100,
    },
    userComment: {
      type: String,
      default: '',
      trim: true,
      maxlength: 1000,
    },
    status: {
      type: String,
      enum: ['pending', 'reviewed', 'resolved', 'dismissed'],
      default: 'pending',
    },
  },
  { timestamps: true }
);

// Prevent duplicate reports by the same user on the same content
reportSchema.index({ reporter: 1, contentId: 1 }, { unique: true });

module.exports = mongoose.models.Report || mongoose.model('Report', reportSchema);