// backend/src/models/Idea.js
const mongoose = require('mongoose');

const IdeaSchema = new mongoose.Schema(
  {
    authorId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
    },
    authorName: { type: String, required: true },
    profileImage: { type: String, default: 'default-avatar.png' },
    designation: { type: String, default: '' },
    company: { type: String, default: '' },

    // Supports both Jobs and Community Events / Meetups in one clean feed
    postType: {
      type: String,
      enum: ['job', 'event'],
      default: 'job',
    },

    // SHARED STRUCTURED FIELDS (Job Title / Event Title & Company / Host Community)
    jobTitle: {
      type: String,
      trim: true,
      maxlength: [140, 'Title cannot exceed 140 characters'],
      default: '',
    },
    companyName: {
      type: String,
      trim: true,
      maxlength: [120, 'Company / Host name cannot exceed 120 characters'],
      default: '',
    },
    jobType: {
      type: String,
      enum: ['Full-Time', 'Internship', 'Referral', 'Contract', 'Freelance'],
      default: 'Full-Time',
    },
    workMode: {
      type: String,
      enum: ['Remote', 'Hybrid', 'On-Site', 'In-Person', 'Online'],
      default: 'On-Site',
    },
    location: {
      type: String,
      trim: true,
      maxlength: [140, 'Location cannot exceed 140 characters'],
      default: '',
    },
    stipendOrSalary: {
      type: String,
      trim: true,
      maxlength: [100, 'Salary / Entry fee cannot exceed 100 characters'],
      default: '',
    },
    experienceRequired: {
      type: String,
      trim: true,
      maxlength: [100, 'Experience cannot exceed 100 characters'],
      default: '',
    },
    skillsRequired: {
      type: [String],
      default: [],
    },
    applyLink: {
      type: String,
      trim: true,
      maxlength: [600, 'Link cannot exceed 600 characters'],
      default: '',
    },
    isLinkVerified: {
      type: Boolean,
      default: false,
    },

    // EVENT / MEETUP SPECIFIC FIELDS
    eventType: {
      type: String,
      enum: ['Meetup', 'Workshop', 'Hackathon', 'Webinar', 'Conference', 'Open Mic', ''],
      default: '',
    },
    eventDate: {
      type: String,
      trim: true,
      maxlength: 60,
      default: '',
    },
    eventTime: {
      type: String,
      trim: true,
      maxlength: 60,
      default: '',
    },
    eventBannerUrl: {
      type: String,
      trim: true,
      maxlength: 500,
      default: '',
    },

    category: {
      type: String,
      enum: [
        'Technology',
        'Engineering',
        'Design',
        'Business',
        'Startup',
        'Marketing',
        'Finance',
        'Career',
        'Other',
      ],
      default: 'Technology',
    },

    message: {
      type: String,
      required: [true, 'Description cannot be empty'],
      maxlength: [15000, 'Description cannot exceed 2000 words (15000 characters)'],
      trim: true,
    },

    likesCount: { type: Number, default: 0 },

    likedBy: [
      {
        type: mongoose.Schema.Types.ObjectId,
        ref: 'User',
      },
    ],
  },
  {
    timestamps: true,
    strict: false,
  }
);

IdeaSchema.index({ postType: 1, createdAt: -1 });
IdeaSchema.index({ createdAt: -1 });
IdeaSchema.index({ category: 1, createdAt: -1 });
IdeaSchema.index({ jobType: 1, createdAt: -1 });
IdeaSchema.index({ eventType: 1, createdAt: -1 });
IdeaSchema.index({ likesCount: -1 });

module.exports = mongoose.model('Idea', IdeaSchema);