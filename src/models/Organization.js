// backend/src/models/Organization.js
const mongoose = require('mongoose');

const ORG_TYPES = [
  'Startup',
  'Company',
  'Cafe / Restaurant',
  'Store / Brand',
  'Studio / Agency',
  'College Club',
  'Community',
  'Institute / Academy',
  'NGO / Non-Profit',
];

const OrganizationSchema = new mongoose.Schema(
  {
    owner: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
      index: true,
    },
    slug: {
      type: String,
      required: true,
      unique: true,
      lowercase: true,
      trim: true,
    },

    // LIFETIME VERIFICATION & ONE-TIME FEE GATE (NO RENEWAL)
    status: {
      type: String,
      enum: ['pending', 'interview_scheduled', 'approved_unpaid', 'approved', 'rejected'],
      default: 'pending',
      index: true,
    },
    verification: {
      contactName: { type: String, trim: true, maxLength: 80 },
      contactPhone: { type: String, trim: true, maxLength: 15 },
      proofUrl: { type: String, trim: true, maxLength: 300 },
      pitch: { type: String, trim: true, maxLength: 1000 },
      preferredInterviewTime: { type: String, trim: true, maxLength: 120 },
      interviewScheduledAt: { type: String, trim: true, maxLength: 120 },
      interviewLink: { type: String, trim: true, maxLength: 300 },
      adminNotes: { type: String, trim: true, maxLength: 500 },
      submittedAt: { type: Date },
      reviewedAt: { type: Date },
    },
    feeStatus: {
      isPaid: { type: Boolean, default: false },
      amountPaid: { type: Number, default: 0 },
      pendingOrderId: { type: String, trim: true, default: '' },
      razorpayOrderId: { type: String, trim: true, default: '' },
      razorpayPaymentId: { type: String, trim: true, default: '' },
      paidAt: { type: Date },
      waivedByAdmin: { type: Boolean, default: false },
    },

    // PUBLIC BRAND IDENTITY & HERO
    name: { type: String, required: true, trim: true, maxLength: 100 },
    orgType: {
      type: String,
      enum: ORG_TYPES,
      default: 'Community',
    },
    heroHeadline: { type: String, trim: true, maxLength: 60, default: '' }, // e.g. "Build Smarter Together" / "Good Food, Great Mood"
    tagline: { type: String, trim: true, maxLength: 100, default: '' },
    primaryCtaLabel: { type: String, trim: true, maxLength: 30, default: '' }, // e.g. "Order Now", "Explore Work", "Join Club"
    category: { type: String, trim: true, maxLength: 80, default: '' },
    city: { type: String, trim: true, maxLength: 80, default: '' },
    logoUrl: { type: String, trim: true, default: 'default-org.png' },
    coverImageUrl: { type: String, trim: true, default: '' }, // Optional real hero banner photo (shrunk to KB)
    coverTheme: {
      type: String,
      enum: ['blue', 'slate', 'emerald', 'purple', 'amber', 'espresso'],
      default: 'blue',
    },

    // FLOATING 3-STAT BAR (e.g. "500+ Employees", "25+ Countries", "4.8 Rating" or "2K+ Members", "9 Editions")
    keyStats: [
      {
        value: { type: String, trim: true, maxLength: 20 },
        label: { type: String, trim: true, maxLength: 30 },
        icon: { type: String, trim: true, maxLength: 40, default: 'sparkles-outline' },
      },
    ],

    // QUICK FACTS
    foundedYear: { type: String, trim: true, maxLength: 10, default: '' },
    size: { type: String, trim: true, maxLength: 40, default: '' },
    operatingMode: {
      type: String,
      enum: ['Online', 'Offline', 'Hybrid'],
      default: 'Hybrid',
    },

    // LOCAL / PHYSICAL STORE & OFFICE DETAILS (Cafes, Restaurants, Stores, Studios, Institutes)
    locationDetails: {
      fullAddress: { type: String, trim: true, maxLength: 250, default: '' },
      mapUrl: { type: String, trim: true, maxLength: 300, default: '' },
      openingHours: { type: String, trim: true, maxLength: 80, default: '' }, // e.g. "9:00 AM – 11:00 PM (Daily)"
      publicPhone: { type: String, trim: true, maxLength: 20, default: '' },
    },

    // ABOUT, OFFERINGS / SOLUTIONS / MENU CATEGORIES & HIGHLIGHTS
    about: { type: String, trim: true, maxLength: 1500, default: '' },
    whatWeDo: { type: [String], default: [] }, // Solutions (Tech), Menu Categories (Cafe), Programs (Community)
    whoShouldJoin: { type: String, trim: true, maxLength: 500, default: '' },
    highlights: { type: String, trim: true, maxLength: 1500, default: '' },

    // DYNAMIC CATALOG ITEMS (Menu Items w/ Price for Cafe • Products for Store • Courses for Institute • Events for Club)
    catalogItems: [
      {
        title: { type: String, trim: true, maxLength: 70 },
        category: { type: String, trim: true, maxLength: 35, default: '' }, // e.g. "Coffee", "Burgers", "Workshop", "SaaS"
        price: { type: String, trim: true, maxLength: 20, default: '' }, // e.g. "199", "Free", "499"
        badge: { type: String, trim: true, maxLength: 24, default: '' }, // e.g. "Bestseller", "Veg", "Live"
        description: { type: String, trim: true, maxLength: 220, default: '' },
        imageUrl: { type: String, trim: true, default: '' },
        link: { type: String, trim: true, maxLength: 300, default: '' },
      },
    ],

    // PROMO / CAREERS / OFFER BANNER (e.g. "Grow Your Career" or "Get 20% OFF")
    promoBanner: {
      isEnabled: { type: Boolean, default: false },
      badge: { type: String, trim: true, maxLength: 24, default: '' },
      title: { type: String, trim: true, maxLength: 80, default: '' },
      subtitle: { type: String, trim: true, maxLength: 160, default: '' },
      ctaLabel: { type: String, trim: true, maxLength: 25, default: '' },
      ctaLink: { type: String, trim: true, maxLength: 300, default: '' },
      imageUrl: { type: String, trim: true, default: '' },
    },

    // FEATURED GALLERY / PORTFOLIO / PAST EVENTS (UP TO 6)
    showcase: [
      {
        title: { type: String, trim: true, maxLength: 80 },
        description: { type: String, trim: true, maxLength: 350 },
        tag: { type: String, trim: true, maxLength: 30 },
        imageUrl: { type: String, trim: true },
        link: { type: String, trim: true, maxLength: 300 },
      },
    ],

    // PUBLIC CONTACT & OFFICIAL LINKS
    contactEmail: { type: String, trim: true, maxLength: 120, default: '' },
    joinLink: { type: String, trim: true, maxLength: 300, default: '' },
    socialLinks: {
      website: { type: String, trim: true, default: '' },
      linkedin: { type: String, trim: true, default: '' },
      instagram: { type: String, trim: true, default: '' },
      youtube: { type: String, trim: true, default: '' },
      xUrl: { type: String, trim: true, default: '' },
    },
  },
  { timestamps: true }
);

module.exports = mongoose.model('Organization', OrganizationSchema);