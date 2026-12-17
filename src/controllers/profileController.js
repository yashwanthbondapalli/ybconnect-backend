// backend/src/controllers/profileController.js
const mongoose = require('mongoose');
const crypto = require('crypto');
const Razorpay = require('razorpay');
const cloudinary = require('cloudinary').v2;
const Profile = require('../models/Profile');
const User = require('../models/User');
const CallRequest = require('../models/CallRequest');
const Organization = require('../models/Organization');
const PlatformConfig = require('../models/PlatformConfig');
const generateUniqueSlug = require('../utils/generateSlug');
const Idea = require('../models/Idea');
const sendEmail = require('../utils/emailHelper');
const sendPushNotification = require('../utils/pushHelper');
const { getBusyIntervals } = require('../utils/googleCalendarHelper');

cloudinary.config({
  cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
  api_key: process.env.CLOUDINARY_API_KEY,
  api_secret: process.env.CLOUDINARY_API_SECRET,
});

const getRazorpayClient = () => {
  if (!process.env.RAZORPAY_KEY_ID || !process.env.RAZORPAY_KEY_SECRET) {
    const err = new Error('Payment gateway is not configured on the server.');
    err.statusCode = 503;
    throw err;
  }
  return new Razorpay({
    key_id: process.env.RAZORPAY_KEY_ID,
    key_secret: process.env.RAZORPAY_KEY_SECRET,
  });
};

const PRICING_FLOORS = {
  10: 10,
  20: 299,
  30: 499,
  40: 599,
  60: 999,
};

const DEFAULT_TIERS = [10, 20, 30, 40, 60].map((d) => ({
  duration: d,
  price: PRICING_FLOORS[d],
  minPrice: PRICING_FLOORS[d],
  isEnabled: true,
}));

const PUBLIC_PROFILE_EXCLUSIONS =
  '-accountNumber -ifscCode -razorpayAccountId -phoneNumber -zoomCredentials -googleCalendar -mentorApplication -mentorFeeStatus';

const PUBLIC_ORG_CARD_FIELDS = '_id name slug orgType tagline category city logoUrl coverTheme';

const fetchApprovedOrgsForUser = async (userId) => {
  if (!userId || !mongoose.Types.ObjectId.isValid(userId)) return [];
  try {
    return await Organization.find({ owner: userId, status: 'approved' })
      .select(PUBLIC_ORG_CARD_FIELDS)
      .sort({ createdAt: -1 })
      .lean();
  } catch (e) {
    return [];
  }
};

const EMPTY_MENTOR_STATS = {
  completedCalls: 0,
  showedUpCalls: 0,
  noShowCalls: 0,
  showUpRate: 0,
  averageRating: 0,
  totalReviews: 0,
  ratingBreakdown: { 5: 0, 4: 0, 3: 0, 2: 0, 1: 0 },
};

const fetchMentorCallStats = async (userId) => {
  if (!userId || !mongoose.Types.ObjectId.isValid(String(userId))) {
    return { ...EMPTY_MENTOR_STATS, ratingBreakdown: { ...EMPTY_MENTOR_STATS.ratingBreakdown } };
  }

  try {
    const recipientId = new mongoose.Types.ObjectId(String(userId));
    const [result] = await CallRequest.collection
      .aggregate([
        { $match: { recipient: recipientId } },
        {
          $project: {
            isCompleted: {
              $or: [
                { $eq: ['$status', 'completed'] },
                { $eq: ['$videoSession.status', 'completed'] },
                { $eq: ['$zoomMeeting.status', 'completed'] },
              ],
            },
            isExpertNoShow: {
              $or: [
                { $in: ['$videoSession.status', ['expert_no_show', 'both_no_show']] },
                { $eq: ['$zoomMeeting.status', 'expert_no_show'] },
              ],
            },
            didExpertShowUp: {
              $or: [
                { $ne: [{ $ifNull: ['$videoSession.expertJoinedAt', null] }, null] },
                { $ne: [{ $ifNull: ['$zoomMeeting.expertJoinedAt', null] }, null] },
                { $eq: ['$status', 'completed'] },
                { $eq: ['$videoSession.status', 'completed'] },
                { $eq: ['$videoSession.status', 'student_no_show'] },
                { $eq: ['$zoomMeeting.status', 'completed'] },
                { $eq: ['$zoomMeeting.status', 'student_no_show'] },
              ],
            },
            resolvedRating: {
              $ifNull: ['$review.rating', '$zoomMeeting.review.rating'],
            },
          },
        },
        {
          $group: {
            _id: null,
            completedCalls: { $sum: { $cond: ['$isCompleted', 1, 0] } },
            showedUpCalls: {
              $sum: {
                $cond: [
                  { $and: ['$didExpertShowUp', { $not: ['$isExpertNoShow'] }] },
                  1,
                  0,
                ],
              },
            },
            noShowCalls: { $sum: { $cond: ['$isExpertNoShow', 1, 0] } },
            ratingSum: {
              $sum: {
                $cond: [{ $gt: ['$resolvedRating', 0] }, '$resolvedRating', 0],
              },
            },
            totalReviews: {
              $sum: { $cond: [{ $gt: ['$resolvedRating', 0] }, 1, 0] },
            },
            star5: { $sum: { $cond: [{ $gte: ['$resolvedRating', 4.5] }, 1, 0] } },
            star4: {
              $sum: {
                $cond: [
                  {
                    $and: [
                      { $gte: ['$resolvedRating', 3.5] },
                      { $lt: ['$resolvedRating', 4.5] },
                    ],
                  },
                  1,
                  0,
                ],
              },
            },
            star3: {
              $sum: {
                $cond: [
                  {
                    $and: [
                      { $gte: ['$resolvedRating', 2.5] },
                      { $lt: ['$resolvedRating', 3.5] },
                    ],
                  },
                  1,
                  0,
                ],
              },
            },
            star2: {
              $sum: {
                $cond: [
                  {
                    $and: [
                      { $gte: ['$resolvedRating', 1.5] },
                      { $lt: ['$resolvedRating', 2.5] },
                    ],
                  },
                  1,
                  0,
                ],
              },
            },
            star1: {
              $sum: {
                $cond: [
                  {
                    $and: [
                      { $gt: ['$resolvedRating', 0] },
                      { $lt: ['$resolvedRating', 1.5] },
                    ],
                  },
                  1,
                  0,
                ],
              },
            },
          },
        },
      ])
      .toArray();

    if (!result) {
      return { ...EMPTY_MENTOR_STATS, ratingBreakdown: { ...EMPTY_MENTOR_STATS.ratingBreakdown } };
    }

    const totalReviews = Number(result.totalReviews) || 0;
    const averageRating =
      totalReviews > 0 ? Number((result.ratingSum / totalReviews).toFixed(1)) : 0;
    const showedUpCalls = Number(result.showedUpCalls) || 0;
    const noShowCalls = Number(result.noShowCalls) || 0;
    const attendanceDenom = showedUpCalls + noShowCalls;
    const showUpRate =
      attendanceDenom > 0 ? Math.round((showedUpCalls / attendanceDenom) * 100) : 0;

    return {
      completedCalls: Number(result.completedCalls) || 0,
      showedUpCalls,
      noShowCalls,
      showUpRate,
      averageRating,
      totalReviews,
      ratingBreakdown: {
        5: Number(result.star5) || 0,
        4: Number(result.star4) || 0,
        3: Number(result.star3) || 0,
        2: Number(result.star2) || 0,
        1: Number(result.star1) || 0,
      },
    };
  } catch (err) {
    console.error('⚠️ fetchMentorCallStats warning:', err.message);
    return { ...EMPTY_MENTOR_STATS, ratingBreakdown: { ...EMPTY_MENTOR_STATS.ratingBreakdown } };
  }
};

const escapeRegex = (str) => {
  if (typeof str !== 'string') return '';
  return str.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
};

const safeJsonParse = (val, fallback) => {
  if (typeof val !== 'string') return val !== undefined ? val : fallback;
  try {
    return JSON.parse(val);
  } catch (e) {
    return fallback;
  }
};

const sanitizeString = (val, maxLen = 300) => {
  if (typeof val !== 'string') return '';
  return val.trim().slice(0, maxLen);
};

const sanitizeStringArray = (val, maxItems = 25, maxItemLen = 80) => {
  const rawList = Array.isArray(val)
    ? val
    : typeof val === 'string'
    ? val.split(',')
    : [];

  const seen = new Set();
  const cleaned = [];

  for (const item of rawList) {
    const str = String(item || '').trim().slice(0, maxItemLen);
    if (!str) continue;
    const key = str.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    cleaned.push(str);
    if (cleaned.length >= maxItems) break;
  }

  return cleaned;
};

const extractCloudinaryPublicId = (imageUrl) => {
  if (typeof imageUrl !== 'string' || !imageUrl.includes('res.cloudinary.com')) {
    return null;
  }
  const cleanUrl = imageUrl.split('?')[0];
  const match = cleanUrl.match(/\/upload\/(?:v\d+\/)?(.+?)\.[a-zA-Z0-9]+$/);
  return match ? match[1] : null;
};

const destroyCloudinaryAsset = async (publicId) => {
  if (!publicId || !process.env.CLOUDINARY_API_SECRET) return;
  try {
    await cloudinary.uploader.destroy(publicId, { invalidate: true });
  } catch (err) {
    console.error(`Cloudinary destroy warning (${publicId}):`, err.message);
  }
};

const normalizeSessionPricing = (rawPricing, fallbackRate) => {
  if (!Array.isArray(rawPricing) || rawPricing.length === 0) {
    return DEFAULT_TIERS.map((tier) => {
      if (tier.duration === 30 && Number(fallbackRate) >= tier.minPrice) {
        return { ...tier, price: Math.round(Number(fallbackRate)) };
      }
      return { ...tier };
    });
  }

  const normalized = [10, 20, 30, 40, 60].map((duration) => {
    const minFloor = PRICING_FLOORS[duration];
    const match = rawPricing.find((item) => Number(item.duration) === duration);
    if (!match) {
      return {
        duration,
        price: minFloor,
        minPrice: minFloor,
        isEnabled: true,
      };
    }

    const enteredPrice = Math.round(Number(match.price) || minFloor);
    if (enteredPrice < minFloor) {
      const err = new Error(
        `Price for a ${duration}-minute session cannot be less than ₹${minFloor}.`
      );
      err.statusCode = 400;
      throw err;
    }

    return {
      duration,
      price: enteredPrice,
      minPrice: minFloor,
      isEnabled: match.isEnabled !== false,
    };
  });

  if (!normalized.some((t) => t.isEnabled)) {
    const err = new Error('Please keep at least one session duration enabled.');
    err.statusCode = 400;
    throw err;
  }

  return normalized;
};

const buildCleanScheduleRules = (scheduleRules) => {
  if (!scheduleRules) return undefined;
  const parsedRules = safeJsonParse(scheduleRules, {});
  const cleanDays = Array.isArray(parsedRules.days)
    ? parsedRules.days
        .map((d) => ({
          dayOfWeek: Number(d.dayOfWeek),
          timeWindows: Array.isArray(d.timeWindows)
            ? d.timeWindows.filter((w) => w && w.start && w.end && w.start < w.end)
            : [],
        }))
        .filter((d) => !isNaN(d.dayOfWeek) && d.timeWindows.length > 0)
    : [];

  return {
    timezone: parsedRules.timezone || 'Asia/Kolkata',
    scheduleMode: parsedRules.scheduleMode || 'uniform',
    sessionDuration: Number(parsedRules.sessionDuration) || 30,
    bufferDuration: Math.max(0, Number(parsedRules.bufferDuration) || 0),
    noticePeriodHours:
      parsedRules.noticePeriodHours !== undefined
        ? Number(parsedRules.noticePeriodHours)
        : 0.166,
    days: cleanDays,
    dateOverrides: Array.isArray(parsedRules.dateOverrides) ? parsedRules.dateOverrides : [],
    blackoutDates: Array.isArray(parsedRules.blackoutDates) ? parsedRules.blackoutDates : [],
  };
};

const buildCleanQuickQuestion = (raw, fallback = {}) => {
  const parsed = safeJsonParse(raw, {});
  const isEnabled = Boolean(parsed?.isEnabled);
  const rawPrice = Math.round(Number(parsed?.price ?? fallback?.price ?? 99));
  const price = Math.max(49, Math.min(999, Number.isFinite(rawPrice) ? rawPrice : 99));
  const rawHours = Number(parsed?.replyWindowHours ?? fallback?.replyWindowHours ?? 48);
  const replyWindowHours = [24, 48, 72].includes(rawHours) ? rawHours : 48;
  const promptHint = sanitizeString(
    parsed?.promptHint ?? fallback?.promptHint ?? '',
    200
  );
  return { isEnabled, price, replyWindowHours, promptHint };
};

// @desc    Get current logged-in user's own profile (Auto-unlocks if fee === 0 + attaches owned orgs)
// @route   GET /api/v1/profile/me
exports.getCurrentUserProfile = async (req, res, next) => {
  try {
    const profile = await Profile.findOne({ user: req.user.id }).populate('user', [
      'name',
      'email',
      'slug',
      'phoneNumber',
      'role',
    ]);

    if (!profile) {
      return res.status(404).json({
        success: false,
        error: 'There is no profile for this user',
      });
    }

    // If admin set mentorVerificationFee to 0 in MongoDB, auto-unlock approved_unpaid mentors & go live
    if (profile.mentorApplicationStatus === 'approved_unpaid') {
      const { mentorVerificationFee } = await PlatformConfig.getLiveConfig();
      if (mentorVerificationFee <= 0 || profile.mentorFeeStatus?.isPaid) {
        const paidAt = profile.mentorFeeStatus?.paidAt || new Date();
        profile.mentorApplicationStatus = 'approved';
        profile.role = 'expert';
        profile.mentorFeeStatus = {
          ...(profile.mentorFeeStatus?.toObject?.() || profile.mentorFeeStatus || {}),
          isPaid: true,
          amountPaid: profile.mentorFeeStatus?.amountPaid || 0,
          paidAt,
          waivedByAdmin: true,
        };
        await Profile.updateOne(
          { _id: profile._id },
          {
            $set: {
              role: 'expert',
              mentorApplicationStatus: 'approved',
              'mentorFeeStatus.isPaid': true,
              'mentorFeeStatus.waivedByAdmin': true,
              'mentorFeeStatus.paidAt': paidAt,
            },
          }
        );
      }
    }

    // Automatically mark any approved Expert online when they open the app
    if (profile.role === 'expert' && profile.mentorApplicationStatus === 'approved') {
      const now = new Date();
      profile.isLive = true;
      profile.liveConnectionStatus = 'available';
      profile.lastActiveAt = now;
      await Profile.updateOne(
        { _id: profile._id },
        {
          $set: {
            isLive: true,
            liveConnectionStatus: 'available',
            lastActiveAt: now,
          },
        }
      );
    }

    const [ownedOrganizations, mentorStats] = await Promise.all([
      fetchApprovedOrgsForUser(req.user.id),
      profile.role === 'expert' ? fetchMentorCallStats(req.user.id) : Promise.resolve(null),
    ]);

    res.status(200).json({
      success: true,
      data: {
        ...profile.toJSON(),
        ownedOrganizations,
        ...(mentorStats ? { mentorStats } : {}),
      },
    });
  } catch (error) {
    next(error);
  }
};

// @desc    Submit Full Mentor Profile for Approval ("Request Approval" Button)
// @route   POST /api/v1/profile/mentor-application
exports.submitMentorApplication = async (req, res, next) => {
  try {
    const body = req.body || {};
    const rawName = body.fullName || body.name;
    const rawPhone = body.phoneNumber;
    const rawDesignation = body.designation;
    const rawCompany = body.companyName;
    const rawCategory = body.category;
    const rawYears = body.yearsOfExperience;
    const rawLinkedin = body.linkedinUrl || body.socialLinks?.linkedin;
    const rawPortfolio = body.portfolioUrl || body.socialLinks?.website || '';
    const rawPitch = body.whyMentor || body.whyBookMe || body.bio;

    if (
      typeof rawName !== 'string' ||
      !rawName.trim() ||
      typeof rawPhone !== 'string' ||
      rawPhone.trim().length < 10 ||
      typeof rawDesignation !== 'string' ||
      !rawDesignation.trim() ||
      typeof rawCategory !== 'string' ||
      !rawCategory.trim() ||
      typeof rawLinkedin !== 'string' ||
      !rawLinkedin.trim() ||
      typeof rawPitch !== 'string' ||
      !rawPitch.trim()
    ) {
      return res.status(400).json({
        success: false,
        error:
          'Please fill in Name, 10-digit Phone, Domain, Role/Title, LinkedIn URL, and About/Mentorship details before requesting approval.',
      });
    }

    const existingProfile = await Profile.findOne({ user: req.user.id });

    if (existingProfile?.mentorApplicationStatus === 'approved') {
      return res.status(400).json({
        success: false,
        error: 'Your Mentor profile is already approved and live!',
      });
    }

    if (existingProfile?.mentorApplicationStatus === 'approved_unpaid') {
      return res.status(400).json({
        success: false,
        error: 'Your Mentor profile is already approved! Complete activation to go live.',
      });
    }

    const cleanName = rawName.trim().slice(0, 80);
    const currentUser = await User.findById(req.user.id);
    if (currentUser && (currentUser.name !== cleanName || !currentUser.slug)) {
      const newSlug = await generateUniqueSlug(cleanName);
      await User.findByIdAndUpdate(req.user.id, {
        name: cleanName,
        slug: newSlug,
      });
    }

    // Validate & normalize full mentor pricing & schedule so everything is ready the moment they activate
    let validatedPricing = existingProfile?.sessionPricing || DEFAULT_TIERS;
    let derivedBaseRate = Number(body.hourlyRate) || existingProfile?.hourlyRate || 499;
    if (body.sessionPricing !== undefined) {
      const parsedPricing = safeJsonParse(body.sessionPricing, []);
      validatedPricing = normalizeSessionPricing(parsedPricing, body.hourlyRate);
      const thirtyMinTier = validatedPricing.find((t) => t.duration === 30 && t.isEnabled);
      const lowestEnabledTier = validatedPricing
        .filter((t) => t.isEnabled)
        .sort((a, b) => a.price - b.price)[0];
      derivedBaseRate = thirtyMinTier
        ? thirtyMinTier.price
        : lowestEnabledTier
        ? lowestEnabledTier.price
        : 499;
    }

    const cleanCompany = sanitizeString(rawCompany, 100) || 'Independent';
    const applicationPayload = {
      fullName: cleanName,
      phoneNumber: rawPhone.trim().slice(0, 15),
      designation: sanitizeString(rawDesignation, 100),
      companyName: cleanCompany,
      category: sanitizeString(rawCategory, 80),
      yearsOfExperience: Math.max(0, Math.min(60, Number(rawYears) || 0)),
      linkedinUrl: sanitizeString(rawLinkedin, 300),
      portfolioUrl: sanitizeString(rawPortfolio, 300),
      preferredInterviewTime:
        sanitizeString(body.preferredInterviewTime, 120) || 'Flexible (IST)',
      whyMentor: sanitizeString(rawPitch, 1000),
      submittedAt: new Date(),
    };

    // Save ALL submitted Mentor profile fields onto Profile while keeping role: 'student' until approved + paid
    const setPayload = {
      role: 'student',
      mentorApplicationStatus: 'pending',
      mentorApplication: applicationPayload,
      phoneNumber: applicationPayload.phoneNumber,
      designation: applicationPayload.designation,
      companyName: cleanCompany,
      category: applicationPayload.category,
      yearsOfExperience: applicationPayload.yearsOfExperience,
      hourlyRate: derivedBaseRate,
      sessionPricing: validatedPricing,
      'zoomCredentials.isConnected': true,
    };

    if (body.shortDescription !== undefined) {
      setPayload.shortDescription = sanitizeString(body.shortDescription, 150);
    }
    if (body.city !== undefined) setPayload.city = sanitizeString(body.city, 80);
    if (body.bio !== undefined) setPayload.bio = sanitizeString(body.bio, 800);
    if (body.whyBookMe !== undefined) {
      setPayload.whyBookMe = sanitizeString(body.whyBookMe, 800);
    }
    if (body.workType !== undefined) setPayload.workType = sanitizeString(body.workType, 60);
    if (body.availabilityTag !== undefined) {
      setPayload.availabilityTag = sanitizeString(body.availabilityTag, 60);
    }
    if (body.sessionPrepNote !== undefined) {
      setPayload.sessionPrepNote = sanitizeString(body.sessionPrepNote, 400);
    }
    if (body.university !== undefined) {
      setPayload.university = sanitizeString(body.university, 140);
    }
    if (body.major !== undefined) setPayload.major = sanitizeString(body.major, 120);
    if (body.certifications !== undefined) {
      setPayload.certifications = sanitizeString(body.certifications, 2000);
    }
    if (body.achievements !== undefined) {
      setPayload.achievements = sanitizeString(body.achievements, 1500);
    }
    if (body.skills !== undefined) setPayload.skills = sanitizeStringArray(body.skills, 25, 50);
    if (body.languages !== undefined) {
      setPayload.languages = sanitizeStringArray(body.languages, 15, 40);
    }
    if (body.industries !== undefined) {
      setPayload.industries = sanitizeStringArray(body.industries, 20, 50);
    }
    if (body.targetAudience !== undefined) {
      setPayload.targetAudience = sanitizeStringArray(body.targetAudience, 10, 50);
    }
    if (body.helpTopics !== undefined) {
      setPayload.helpTopics = sanitizeStringArray(body.helpTopics, 8, 80);
    }
    if (body.availability && typeof body.availability === 'object') {
      setPayload.availability = body.availability;
    }
    if (body.scheduleRules) {
      setPayload.scheduleRules = buildCleanScheduleRules(body.scheduleRules);
    }
    if (body.autoAcceptBookings !== undefined) {
      setPayload.autoAcceptBookings = Boolean(body.autoAcceptBookings);
    }
    if (body.quickQuestion !== undefined) {
      setPayload.quickQuestion = buildCleanQuickQuestion(
        body.quickQuestion,
        existingProfile?.quickQuestion
      );
    }

    if (
      typeof body.profileImage === 'string' &&
      (body.profileImage === 'default-avatar.png' ||
        body.profileImage.startsWith('https://'))
    ) {
      setPayload.profileImage = body.profileImage.trim();
    }
    if (typeof body.coverImage === 'string') {
      setPayload.coverImage = body.coverImage.startsWith('https://')
        ? body.coverImage.trim().slice(0, 500)
        : '';
    }

    const incomingLinks = body.socialLinks || {};
    const proofLinks = body.proofLinks || {};
    const existingLinks = existingProfile?.socialLinks || {};
    setPayload.socialLinks = {
      linkedin: applicationPayload.linkedinUrl,
      website: sanitizeString(
        incomingLinks.website ?? applicationPayload.portfolioUrl ?? existingLinks.website ?? '',
        300
      ),
      youtube: sanitizeString(
        incomingLinks.youtube ?? proofLinks.youtube ?? existingLinks.youtube ?? '',
        300
      ),
      instagram: sanitizeString(
        incomingLinks.instagram ?? proofLinks.instagram ?? existingLinks.instagram ?? '',
        300
      ),
      xUrl: sanitizeString(
        incomingLinks.xUrl ?? proofLinks.xUrl ?? existingLinks.xUrl ?? '',
        300
      ),
      github: existingLinks.github || '',
      leetcode: existingLinks.leetcode || '',
    };

    const updatedProfile = await Profile.findOneAndUpdate(
      { user: req.user.id },
      { $set: setPayload },
      { new: true, upsert: true, setDefaultsOnInsert: true }
    ).populate('user', 'name email slug phoneNumber');

    try {
      const adminEmail =
        process.env.ADMIN_EMAIL || process.env.EMAIL_USER || 'ybconnect10@gmail.com';

      await Promise.all([
        currentUser?.email &&
          sendEmail({
            email: currentUser.email,
            subject: '🛡️ YB Connect Mentor Approval Request Received',
            message: `Hi ${cleanName},\n\nWe received your complete Mentor profile for review!\n\n- Role: ${applicationPayload.designation} at ${cleanCompany}\n- Domain: ${applicationPayload.category} (${applicationPayload.yearsOfExperience} yrs exp)\n- City: ${updatedProfile.city || 'India'}\n\nOnce our team reviews and approves your details, you will get an instant notification in the app to activate and go live.\n\nWarm regards,\nYB Connect Verification Team`,
          }),
        sendEmail({
          email: adminEmail,
          subject: `🚀 New Mentor Approval Request: ${cleanName} (${cleanCompany})`,
          message: `New Full Mentor Profile Submitted for Approval!\n\n- User ID: ${req.user.id}\n- Name: ${cleanName}\n- Email: ${currentUser?.email || 'N/A'}\n- Phone: ${applicationPayload.phoneNumber}\n- Role: ${applicationPayload.designation} @ ${cleanCompany}\n- Domain: ${applicationPayload.category}\n- Experience: ${applicationPayload.yearsOfExperience} years\n- City: ${updatedProfile.city || 'N/A'}\n- Bio: ${updatedProfile.bio || 'N/A'}\n- Skills: ${(updatedProfile.skills || []).join(', ') || 'N/A'}\n- LinkedIn: ${applicationPayload.linkedinUrl}\n- Website: ${setPayload.socialLinks.website || 'N/A'}\n- YouTube: ${setPayload.socialLinks.youtube || 'N/A'}\n- Instagram: ${setPayload.socialLinks.instagram || 'N/A'}\n- Pitch: ${applicationPayload.whyMentor}`,
        }),
      ]);
    } catch (emailErr) {
      console.error('Mentor application email warning:', emailErr.message);
    }

    return res.status(200).json({
      success: true,
      message: 'Approval request submitted! We will review your profile shortly.',
      data: updatedProfile,
    });
  } catch (error) {
    next(error);
  }
};

// @desc    Admin Review Endpoint (If fee > 0 -> approved_unpaid; if 0 or waiveFee -> approved & role: 'expert')
// @route   PUT /api/v1/profile/mentor-application/:userId/review
exports.reviewMentorApplication = async (req, res, next) => {
  try {
    const { userId } = req.params;
    if (!mongoose.Types.ObjectId.isValid(userId)) {
      return res.status(400).json({ success: false, error: 'Invalid userId.' });
    }

    const { status, adminNotes, interviewScheduledAt, interviewLink, waiveFee } =
      req.body || {};

    if (
      !['pending', 'interview_scheduled', 'approved_unpaid', 'approved', 'rejected'].includes(
        status
      )
    ) {
      return res.status(400).json({
        success: false,
        error:
          'Invalid status. Use pending, interview_scheduled, approved_unpaid, approved, or rejected.',
      });
    }

    const existing = await Profile.findOne({ user: userId });
    if (!existing) {
      return res.status(404).json({ success: false, error: 'Applicant profile not found.' });
    }

    const { mentorVerificationFee } = await PlatformConfig.getLiveConfig();
    let finalStatus = status;

    const updateFields = {
      'mentorApplication.reviewedAt': new Date(),
    };

    if (status === 'approved') {
      const isFreeOrAlreadyPaid =
        Boolean(waiveFee) ||
        mentorVerificationFee <= 0 ||
        Boolean(existing.mentorFeeStatus?.isPaid);

      if (isFreeOrAlreadyPaid) {
        finalStatus = 'approved';
        updateFields.role = 'expert';
        updateFields['mentorFeeStatus.isPaid'] = true;
        updateFields['mentorFeeStatus.waivedByAdmin'] =
          Boolean(waiveFee) || mentorVerificationFee <= 0;
        if (!existing.mentorFeeStatus?.paidAt) {
          updateFields['mentorFeeStatus.paidAt'] = new Date();
        }
      } else {
        finalStatus = 'approved_unpaid';
      }
    }

    updateFields.mentorApplicationStatus = finalStatus;

    if (typeof adminNotes === 'string') {
      updateFields['mentorApplication.adminNotes'] = adminNotes.trim().slice(0, 500);
    }
    if (typeof interviewScheduledAt === 'string') {
      updateFields['mentorApplication.interviewScheduledAt'] = interviewScheduledAt
        .trim()
        .slice(0, 120);
    }
    if (typeof interviewLink === 'string') {
      updateFields['mentorApplication.interviewLink'] = interviewLink.trim().slice(0, 300);
    }

    const profile = await Profile.findOneAndUpdate(
      { user: userId },
      { $set: updateFields },
      { new: true }
    ).populate('user', 'name email slug');

    try {
      const candidateName = profile.user?.name || 'Mentor Candidate';
      const candidateEmail = profile.user?.email;

      if (finalStatus === 'interview_scheduled') {
        await Promise.all([
          sendPushNotification(
            userId,
            '📅 Verification Call Scheduled!',
            `Your quick verification call is scheduled${
              interviewScheduledAt ? ` for ${interviewScheduledAt}` : ''
            }. Open Edit Profile for details!`
          ),
          candidateEmail &&
            sendEmail({
              email: candidateEmail,
              subject: '📅 Your YB Connect Mentor Verification Call is Scheduled!',
              message: `Hi ${candidateName},\n\nWe scheduled a quick verification call for your Mentor profile.\n\n- Time: ${
                interviewScheduledAt || 'As coordinated with our team'
              }\n${interviewLink ? `- Meeting Link: ${interviewLink}\n` : ''}${
                adminNotes ? `- Note: ${adminNotes}\n` : ''
              }\nBest regards,\nYB Connect Team`,
            }),
        ]);
      } else if (finalStatus === 'approved_unpaid') {
        await Promise.all([
          sendPushNotification(
            userId,
            '🎉 Mentor Profile Approved!',
            `Open Edit Profile -> Mentor to complete the one-time ₹${mentorVerificationFee} activation and go live!`
          ),
          candidateEmail &&
            sendEmail({
              email: candidateEmail,
              subject: '🎉 Approved! Complete One-Time Activation to Go Live on YB Connect',
              message: `Hi ${candidateName},\n\nGreat news! Your Mentor profile has been approved.\n\nFinal Step: Open YB Connect -> Edit Profile -> Mentor and complete the one-time ₹${mentorVerificationFee} activation (no renewal fees ever). Your profile will go live immediately after payment!\n\nWarm regards,\nYB Connect Team`,
            }),
        ]);
      } else if (finalStatus === 'approved') {
        await Promise.all([
          sendPushNotification(
            userId,
            '🎉 You Are Live as a Verified Mentor!',
            'Your Mentor profile is now approved and live on YB Connect!'
          ),
          candidateEmail &&
            sendEmail({
              email: candidateEmail,
              subject: '🎉 Congratulations! Your YB Connect Mentor Profile Is Live',
              message: `Hi ${candidateName},\n\nCongratulations! Your Mentor profile is now approved and live on YB Connect.\n\nWarm regards,\nYB Connect Team`,
            }),
        ]);
      } else if (finalStatus === 'rejected') {
        await Promise.all([
          sendPushNotification(
            userId,
            'Update on Your Mentor Request',
            'Open Edit Profile -> Mentor to view feedback and update your details.'
          ),
          candidateEmail &&
            sendEmail({
              email: candidateEmail,
              subject: 'Update on Your YB Connect Mentor Request',
              message: `Hi ${candidateName},\n\nThank you for applying as a mentor on YB Connect.${
                adminNotes ? `\n\nFeedback from our team: ${adminNotes}` : ''
              }\n\nYou can edit your details and request approval again anytime.\n\nBest regards,\nYB Connect Team`,
            }),
        ]);
      }
    } catch (notifyErr) {
      console.error('Review notification error:', notifyErr.message);
    }

    return res.status(200).json({
      success: true,
      message: `Mentor application status updated to "${finalStatus}".`,
      data: profile,
    });
  } catch (error) {
    next(error);
  }
};

// @desc    Create One-Time Razorpay Order for Approved Mentor Lifetime Unlock (Auto-publishes if fee === 0)
// @route   POST /api/v1/profile/mentor-activation/create-order
exports.createMentorActivationOrder = async (req, res, next) => {
  try {
    const profile = await Profile.findOne({ user: req.user.id }).populate(
      'user',
      'name email slug phoneNumber'
    );

    if (!profile) {
      return res.status(404).json({ success: false, error: 'Profile not found.' });
    }

    if (profile.mentorApplicationStatus === 'approved') {
      return res.status(200).json({
        success: true,
        alreadyUnlocked: true,
        data: profile,
      });
    }

    if (profile.mentorApplicationStatus !== 'approved_unpaid') {
      return res.status(400).json({
        success: false,
        error: 'Mentor profile must be approved before activation.',
      });
    }

    const { mentorVerificationFee, currency } = await PlatformConfig.getLiveConfig();

    // If fee was set to 0 in MongoDB, unlock & publish as 'expert' immediately!
    if (mentorVerificationFee <= 0) {
      profile.role = 'expert';
      profile.mentorApplicationStatus = 'approved';
      profile.mentorFeeStatus = {
        isPaid: true,
        amountPaid: 0,
        pendingOrderId: '',
        razorpayOrderId: '',
        razorpayPaymentId: '',
        paidAt: new Date(),
        waivedByAdmin: true,
      };
      await profile.save();

      return res.status(200).json({
        success: true,
        freeUnlocked: true,
        message: 'Mentor profile unlocked and live for free!',
        data: profile,
      });
    }

    const razorpay = getRazorpayClient();
    const amountPaise = mentorVerificationFee * 100;
    const order = await razorpay.orders.create({
      amount: amountPaise,
      currency: currency || 'INR',
      receipt: `m_act_${String(req.user.id).slice(-8)}_${Date.now().toString().slice(-6)}`,
      notes: {
        purpose: 'mentor_lifetime_activation',
        userId: String(req.user.id),
      },
    });

    await Profile.updateOne(
      { _id: profile._id },
      { $set: { 'mentorFeeStatus.pendingOrderId': order.id } }
    );

    return res.status(200).json({
      success: true,
      freeUnlocked: false,
      data: {
        orderId: order.id,
        amount: mentorVerificationFee,
        amountPaise,
        currency: order.currency || 'INR',
        keyId: process.env.RAZORPAY_KEY_ID,
      },
    });
  } catch (error) {
    next(error);
  }
};

// @desc    Verify One-Time Razorpay Payment & Publish Mentor Profile Live for Life
// @route   POST /api/v1/profile/mentor-activation/verify
exports.verifyMentorActivationPayment = async (req, res, next) => {
  try {
    const { razorpay_order_id, razorpay_payment_id, razorpay_signature } = req.body || {};

    if (!razorpay_order_id || !razorpay_payment_id || !razorpay_signature) {
      return res.status(400).json({
        success: false,
        error: 'Incomplete payment verification payload.',
      });
    }

    const profile = await Profile.findOne({ user: req.user.id }).populate(
      'user',
      'name email slug phoneNumber'
    );
    if (!profile) {
      return res.status(404).json({ success: false, error: 'Profile not found.' });
    }

    if (profile.mentorApplicationStatus === 'approved') {
      return res.status(200).json({
        success: true,
        message: 'Mentor profile is already unlocked and live.',
        data: profile,
      });
    }

    if (
      !profile.mentorFeeStatus?.pendingOrderId ||
      profile.mentorFeeStatus.pendingOrderId !== String(razorpay_order_id)
    ) {
      return res.status(400).json({
        success: false,
        error: 'Order mismatch. Please restart activation.',
      });
    }

    const expectedSignature = crypto
      .createHmac('sha256', process.env.RAZORPAY_KEY_SECRET)
      .update(`${razorpay_order_id}|${razorpay_payment_id}`)
      .digest('hex');

    const sigBuf = Buffer.from(String(razorpay_signature), 'utf8');
    const expBuf = Buffer.from(expectedSignature, 'utf8');

    if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
      return res.status(400).json({
        success: false,
        error: 'Invalid payment signature. Activation rejected.',
      });
    }

    const { mentorVerificationFee } = await PlatformConfig.getLiveConfig();

    const updatedProfile = await Profile.findOneAndUpdate(
      { _id: profile._id },
      {
        $set: {
          role: 'expert',
          mentorApplicationStatus: 'approved',
          'mentorFeeStatus.isPaid': true,
          'mentorFeeStatus.amountPaid': mentorVerificationFee,
          'mentorFeeStatus.pendingOrderId': '',
          'mentorFeeStatus.razorpayOrderId': String(razorpay_order_id),
          'mentorFeeStatus.razorpayPaymentId': String(razorpay_payment_id),
          'mentorFeeStatus.paidAt': new Date(),
          'mentorFeeStatus.waivedByAdmin': false,
        },
      },
      { new: true }
    ).populate('user', 'name email slug phoneNumber');

    try {
      if (updatedProfile.user?.email) {
        await sendEmail({
          email: updatedProfile.user.email,
          subject: '🎉 Your Verified Mentor Profile Is Now Live — YB Connect',
          message: `Hi ${updatedProfile.user.name},\n\nYour one-time activation payment (₹${mentorVerificationFee}) was received (Payment ID: ${razorpay_payment_id}).\n\nYour Verified Mentor profile is now LIVE for life with zero renewal fees!\n\nWarm regards,\nYB Connect Team`,
        });
      }
    } catch (emailErr) {
      console.error('Mentor activation email warning:', emailErr.message);
    }

    const ownedOrganizations = await fetchApprovedOrgsForUser(req.user.id);

    return res.status(200).json({
      success: true,
      message: 'Payment verified! Your Verified Mentor profile is now live.',
      data: {
        ...updatedProfile.toJSON(),
        ownedOrganizations,
      },
    });
  } catch (error) {
    next(error);
  }
};

// @desc    Create or Update Profile (Student Profile, Approved Mentor Edits & Draft Services/Portfolio)
// @route   POST /api/v1/profile/me
exports.upsertProfile = async (req, res, next) => {
  try {
    const {
      role,
      yearOfStudy,
      university,
      major,
      minor,
      learnerStage,
      learningGoals,
      studentLookingFor,
      techInterests,
      techSkills,
      softSkills,
      studentProjects,
      internships,
      certifications,
      leadership,
      interests,
      name,
      phoneNumber,
      designation,
      companyName,
      shortDescription,
      whyBookMe,
      workType,
      availabilityTag,
      targetAudience,
      helpTopics,
      sessionPrepNote,
      category,
      city,
      bio,
      skills,
      industries,
      experience,
      servicesOffered,
      portfolio,
      availability,
      scheduleRules,
      sessionPricing,
      autoAcceptBookings,
      quickQuestion,
      yearsOfExperience,
      languages,
      achievements,
      hourlyRate,
      profileImage,
      coverImage,
      socialLinks,
    } = req.body || {};

    if (typeof name === 'string' && name.trim() !== '') {
      const cleanName = name.trim().slice(0, 80);
      const currentUser = await User.findById(req.user.id);

      if (currentUser && (currentUser.name !== cleanName || !currentUser.slug)) {
        const newSlug = await generateUniqueSlug(cleanName);
        await User.findByIdAndUpdate(req.user.id, {
          name: cleanName,
          slug: newSlug,
        });
      }
    }

    const existingProfile = await Profile.findOne({ user: req.user.id });

    // Only approved + paid mentors can hold public role 'expert'; unapproved users stay 'student'
    // while still able to save Services/Experience/Portfolio drafts before requesting approval.
    const isApprovedMentor = existingProfile?.mentorApplicationStatus === 'approved';
    const requestedRole = role || existingProfile?.role || 'student';
    const effectiveRole =
      isApprovedMentor && requestedRole === 'expert' ? 'expert' : 'student';

    let validatedPricing = existingProfile?.sessionPricing || DEFAULT_TIERS;
    let derivedBaseRate = Number(hourlyRate) || existingProfile?.hourlyRate || 499;

    if (sessionPricing !== undefined) {
      const parsedPricing = safeJsonParse(sessionPricing, []);
      validatedPricing = normalizeSessionPricing(parsedPricing, hourlyRate);

      const thirtyMinTier = validatedPricing.find((t) => t.duration === 30 && t.isEnabled);
      const lowestEnabledTier = validatedPricing
        .filter((t) => t.isEnabled)
        .sort((a, b) => a.price - b.price)[0];
      derivedBaseRate = thirtyMinTier
        ? thirtyMinTier.price
        : lowestEnabledTier
        ? lowestEnabledTier.price
        : 499;
    }

    let safeProfileImage = existingProfile?.profileImage || 'default-avatar.png';
    if (
      typeof profileImage === 'string' &&
      (profileImage === 'default-avatar.png' || profileImage.startsWith('https://'))
    ) {
      safeProfileImage = profileImage.trim();
    }

    const profileFields = {
      user: req.user.id,
      role: effectiveRole,
      hourlyRate: derivedBaseRate,
      sessionPricing: validatedPricing,
      profileImage: safeProfileImage,
      'zoomCredentials.isConnected': true,
    };

    if (coverImage !== undefined) {
      profileFields.coverImage =
        typeof coverImage === 'string' && coverImage.startsWith('https://')
          ? coverImage.trim().slice(0, 500)
          : '';
    }

    if (designation !== undefined) profileFields.designation = sanitizeString(designation, 100);
    if (companyName !== undefined) profileFields.companyName = sanitizeString(companyName, 100);
    if (shortDescription !== undefined) {
      profileFields.shortDescription = sanitizeString(shortDescription, 150);
    }
    if (whyBookMe !== undefined) profileFields.whyBookMe = sanitizeString(whyBookMe, 800);
    if (workType !== undefined) profileFields.workType = sanitizeString(workType, 60);
    if (availabilityTag !== undefined) {
      profileFields.availabilityTag = sanitizeString(availabilityTag, 60);
    }
    if (sessionPrepNote !== undefined) {
      profileFields.sessionPrepNote = sanitizeString(sessionPrepNote, 400);
    }
    if (category !== undefined) profileFields.category = sanitizeString(category, 80);
    if (city !== undefined) profileFields.city = sanitizeString(city, 80);
    if (bio !== undefined) profileFields.bio = sanitizeString(bio, 800);
    if (achievements !== undefined) profileFields.achievements = sanitizeString(achievements, 1500);

    if (yearsOfExperience !== undefined && yearsOfExperience !== '') {
      profileFields.yearsOfExperience = Math.max(0, Math.min(60, Number(yearsOfExperience) || 0));
    }

    if (university !== undefined) profileFields.university = sanitizeString(university, 140);
    if (major !== undefined) profileFields.major = sanitizeString(major, 120);
    if (minor !== undefined) profileFields.minor = sanitizeString(minor, 120);
    if (yearOfStudy !== undefined) profileFields.yearOfStudy = sanitizeString(yearOfStudy, 40);
    if (certifications !== undefined) {
      profileFields.certifications = sanitizeString(certifications, 2000);
    }

    if (learnerStage !== undefined) profileFields.learnerStage = sanitizeString(learnerStage, 60);
    if (learningGoals !== undefined) {
      profileFields.learningGoals = sanitizeString(learningGoals, 400);
    }
    if (studentLookingFor !== undefined) {
      profileFields.studentLookingFor = sanitizeString(studentLookingFor, 800);
    }
    if (techInterests !== undefined) {
      profileFields.techInterests = sanitizeString(techInterests, 500);
    }
    if (studentProjects !== undefined) {
      profileFields.studentProjects = sanitizeString(studentProjects, 2000);
    }
    if (internships !== undefined) profileFields.internships = sanitizeString(internships, 2000);
    if (leadership !== undefined) profileFields.leadership = sanitizeString(leadership, 2000);

    if (typeof phoneNumber === 'string' && phoneNumber.trim() !== '') {
      profileFields.phoneNumber = phoneNumber.trim().slice(0, 15);
    }
    if (availability && typeof availability === 'object') {
      profileFields.availability = availability;
    }

    if (scheduleRules) {
      profileFields.scheduleRules = buildCleanScheduleRules(scheduleRules);
    }

    if (autoAcceptBookings !== undefined) {
      profileFields.autoAcceptBookings = Boolean(autoAcceptBookings);
    }
    if (quickQuestion !== undefined) {
      profileFields.quickQuestion = buildCleanQuickQuestion(
        quickQuestion,
        existingProfile?.quickQuestion
      );
    }

    if (skills !== undefined) profileFields.skills = sanitizeStringArray(skills, 25, 50);
    if (techSkills !== undefined) {
      profileFields.techSkills = sanitizeStringArray(techSkills, 25, 50);
    }
    if (softSkills !== undefined) {
      profileFields.softSkills = sanitizeStringArray(softSkills, 20, 50);
    }
    if (languages !== undefined) profileFields.languages = sanitizeStringArray(languages, 15, 40);
    if (industries !== undefined) {
      profileFields.industries = sanitizeStringArray(industries, 20, 50);
    }
    if (interests !== undefined) profileFields.interests = sanitizeStringArray(interests, 20, 50);
    if (targetAudience !== undefined) {
      profileFields.targetAudience = sanitizeStringArray(targetAudience, 10, 50);
    }
    if (helpTopics !== undefined) {
      profileFields.helpTopics = sanitizeStringArray(helpTopics, 8, 80);
    }

    if (experience !== undefined) {
      profileFields.experience = safeJsonParse(experience, []);
    }
    if (servicesOffered !== undefined) {
      profileFields.servicesOffered = safeJsonParse(servicesOffered, []);
    }
    if (portfolio !== undefined) {
      profileFields.portfolio = safeJsonParse(portfolio, []);
    }

    if (socialLinks && typeof socialLinks === 'object') {
      const existingLinks = existingProfile?.socialLinks || {};
      profileFields.socialLinks = {
        linkedin:
          socialLinks.linkedin !== undefined
            ? sanitizeString(socialLinks.linkedin, 300)
            : existingLinks.linkedin || '',
        website:
          socialLinks.website !== undefined
            ? sanitizeString(socialLinks.website, 300)
            : existingLinks.website || '',
        youtube:
          socialLinks.youtube !== undefined
            ? sanitizeString(socialLinks.youtube, 300)
            : existingLinks.youtube || '',
        instagram:
          socialLinks.instagram !== undefined
            ? sanitizeString(socialLinks.instagram, 300)
            : existingLinks.instagram || '',
        xUrl:
          socialLinks.xUrl !== undefined
            ? sanitizeString(socialLinks.xUrl, 300)
            : existingLinks.xUrl || '',
        github:
          socialLinks.github !== undefined
            ? sanitizeString(socialLinks.github, 300)
            : existingLinks.github || '',
        leetcode:
          socialLinks.leetcode !== undefined
            ? sanitizeString(socialLinks.leetcode, 300)
            : existingLinks.leetcode || '',
      };
    }

    const profile = await Profile.findOneAndUpdate(
      { user: req.user.id },
      { $set: profileFields },
      { returnDocument: 'after', upsert: true, setDefaultsOnInsert: true }
    ).populate('user', 'name email slug phoneNumber');

    if (portfolio !== undefined && Array.isArray(existingProfile?.portfolio)) {
      try {
        const newPublicIds = new Set(
          (Array.isArray(profileFields.portfolio) ? profileFields.portfolio : [])
            .map((item) => extractCloudinaryPublicId(item?.imageUrl))
            .filter(Boolean)
        );

        const removedPublicIds = existingProfile.portfolio
          .map((item) => extractCloudinaryPublicId(item?.imageUrl))
          .filter((pubId) => pubId && !newPublicIds.has(pubId));

        if (removedPublicIds.length > 0) {
          await Promise.all(removedPublicIds.map((pubId) => destroyCloudinaryAsset(pubId)));
        }
      } catch (cleanupErr) {
        console.error('Portfolio Cloudinary cleanup warning:', cleanupErr.message);
      }
    }

    if (existingProfile?.profileImage && safeProfileImage) {
      const oldAvatarPubId = extractCloudinaryPublicId(existingProfile.profileImage);
      const newAvatarPubId = extractCloudinaryPublicId(safeProfileImage);
      if (oldAvatarPubId && oldAvatarPubId !== newAvatarPubId) {
        await destroyCloudinaryAsset(oldAvatarPubId);
      }
    }

    if (profileFields.coverImage !== undefined && existingProfile?.coverImage) {
      const oldCoverPubId = extractCloudinaryPublicId(existingProfile.coverImage);
      const newCoverPubId = extractCloudinaryPublicId(profileFields.coverImage);
      if (oldCoverPubId && oldCoverPubId !== newCoverPubId) {
        await destroyCloudinaryAsset(oldCoverPubId);
      }
    }

    try {
      await Idea.updateMany(
        { authorId: req.user.id },
        {
          $set: {
            authorName: profile.user.name,
            designation: profile.designation,
            company: profile.companyName,
            profileImage: profile.profileImage,
          },
        }
      );
    } catch (syncError) {
      console.error('Failed to sync past ideas:', syncError);
    }

    const ownedOrganizations = await fetchApprovedOrgsForUser(req.user.id);

    res.status(200).json({
      success: true,
      data: {
        ...profile.toJSON(),
        ownedOrganizations,
      },
    });
  } catch (error) {
    console.error('Profile Upsert Error:', error);
    next(error);
  }
};

// @desc    Get profile by user ID (Public View — Private Fields Excluded + Verified Orgs Attached)
// @route   GET /api/v1/profile/user/:userId
exports.getProfileByUserId = async (req, res, next) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.userId)) {
      return res.status(400).json({ success: false, error: 'Invalid user ID' });
    }

    const profile = await Profile.findOne({ user: req.params.userId })
      .select(PUBLIC_PROFILE_EXCLUSIONS)
      .populate('user', 'name slug');

    if (!profile) {
      return res.status(404).json({ success: false, error: 'Profile not found for this user' });
    }

    const [ownedOrganizations, mentorStats] = await Promise.all([
      fetchApprovedOrgsForUser(req.params.userId),
      profile.role === 'expert'
        ? fetchMentorCallStats(req.params.userId)
        : Promise.resolve(null),
    ]);

    res.status(200).json({
      success: true,
      data: {
        ...profile.toJSON(),
        ownedOrganizations,
        ...(mentorStats ? { mentorStats } : {}),
      },
    });
  } catch (error) {
    next(error);
  }
};

// @desc    Get profile by slug (Public View — Private Fields Excluded + Verified Orgs Attached)
// @route   GET /api/v1/profile/slug/:slug
exports.getProfileBySlug = async (req, res) => {
  try {
    const slug = typeof req.params.slug === 'string' ? req.params.slug.trim().toLowerCase() : '';
    const user = await User.findOne({ slug }).select('name slug');
    if (!user) {
      return res.status(404).json({ success: false, message: 'Profile not found' });
    }

    const profile = await Profile.findOne({ user: user._id })
      .select(PUBLIC_PROFILE_EXCLUSIONS)
      .populate('user', 'name slug');

    const ownedOrganizations = await fetchApprovedOrgsForUser(user._id);

    if (!profile) {
      return res.status(200).json({
        success: true,
        data: {
          user: { _id: user._id, name: user.name, slug: user.slug },
          designation: 'Member',
          bio: 'This user is still setting up their profile.',
          skills: [],
          languages: [],
          hourlyRate: 499,
          sessionPricing: DEFAULT_TIERS,
          profileImage: 'default-avatar.png',
          ownedOrganizations,
        },
      });
    }

    const mentorStats =
      profile.role === 'expert' ? await fetchMentorCallStats(user._id) : null;

    res.status(200).json({
      success: true,
      data: {
        ...profile.toJSON(),
        ownedOrganizations,
        ...(mentorStats ? { mentorStats } : {}),
      },
    });
  } catch (error) {
    console.error('Error fetching profile by slug:', error);
    res.status(500).json({ success: false, message: 'Server error' });
  }
};

// @desc    Get profile by either User ID or Profile ID (Public View + Verified Orgs Attached)
// @route   GET /api/v1/profile/any/:id
exports.getProfileByAnyId = async (req, res, next) => {
  try {
    const { id } = req.params;
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ success: false, error: 'Invalid ID' });
    }

    let profile = await Profile.findOne({ user: id })
      .select(PUBLIC_PROFILE_EXCLUSIONS)
      .populate('user', 'name slug');
    if (!profile) {
      profile = await Profile.findById(id)
        .select(PUBLIC_PROFILE_EXCLUSIONS)
        .populate('user', 'name slug');
    }
    if (!profile) {
      return res.status(404).json({ success: false, error: 'Profile not found' });
    }

    const ownerUserId = profile.user?._id || profile.user;
    const [ownedOrganizations, mentorStats] = await Promise.all([
      fetchApprovedOrgsForUser(ownerUserId),
      profile.role === 'expert' ? fetchMentorCallStats(ownerUserId) : Promise.resolve(null),
    ]);

    res.status(200).json({
      success: true,
      data: {
        ...profile.toJSON(),
        ownedOrganizations,
        ...(mentorStats ? { mentorStats } : {}),
      },
    });
  } catch (error) {
    next(error);
  }
};

// @desc    Toggle or Heartbeat Live Status for Experts
// @route   PUT /api/v1/profile/live-status
exports.toggleLiveStatus = async (req, res) => {
  try {
    const existingProfile = await Profile.findOne({ user: req.user.id });
    if (!existingProfile) {
      return res.status(404).json({ success: false, error: 'Profile not found' });
    }

    if (existingProfile.role !== 'expert') {
      return res.status(403).json({
        success: false,
        error: 'Only mentors can go live.',
      });
    }

    const isLive = req.body.isLive !== undefined ? Boolean(req.body.isLive) : true;
    const newStatus = isLive ? 'available' : 'offline';

    const profile = await Profile.findOneAndUpdate(
      { user: req.user.id },
      {
        $set: {
          isLive,
          liveConnectionStatus: newStatus,
          lastActiveAt: new Date(),
        },
      },
      { new: true }
    ).populate('user', 'name email slug');

    res.status(200).json({ success: true, data: profile });
  } catch (error) {
    console.error('Live Toggle Error:', error);
    res.status(500).json({ success: false, message: 'Server error while toggling live status' });
  }
};

// @desc    Get all Student Profiles for the Home Screen Talent Section
// @route   GET /api/v1/profile/talent
exports.getStudentTalent = async (req, res) => {
  try {
    const rawIntent = typeof req.query.intent === 'string' ? req.query.intent.trim() : '';
    const query = { role: 'student' };

    if (rawIntent && rawIntent !== 'All') {
      const safeIntent = escapeRegex(rawIntent.slice(0, 60));
      query.studentLookingFor = { $regex: safeIntent, $options: 'i' };
    }

    const students = await Profile.find(query)
      .select(PUBLIC_PROFILE_EXCLUSIONS)
      .sort({ createdAt: -1 })
      .limit(50)
      .lean();

    const userIds = students.map((s) => s.user).filter(Boolean);
    const activeUsers = await User.collection
      .find({
        _id: { $in: userIds },
        isDeleted: { $ne: true },
        accountStatus: { $nin: ['deleted', 'suspended'] },
      })
      .toArray();

    const activeUserMap = new Map(
      activeUsers.map((u) => [String(u._id), { _id: u._id, name: u.name, slug: u.slug }])
    );

    const validStudents = students
      .map((s) => ({
        ...s,
        user: activeUserMap.get(String(s.user)) || null,
      }))
      .filter((s) => s.user != null);

    res.status(200).json({
      success: true,
      count: validStudents.length,
      data: validStudents,
    });
  } catch (error) {
    console.error('Error fetching talent:', error);
    res.status(500).json({ success: false, error: 'Server Error fetching talent' });
  }
};

// @desc    Auto-save or instantly delete profile picture and/or cover image
// @route   PATCH /api/v1/profile/image
exports.updateProfileImage = async (req, res) => {
  try {
    const { profileImage, coverImage } = req.body || {};
    const updates = {};

    if (profileImage !== undefined) {
      if (typeof profileImage !== 'string') {
        return res.status(400).json({
          success: false,
          error: 'Profile image must be a string.',
        });
      }
      const cleanAvatar = profileImage.trim();
      const isReset =
        cleanAvatar === '' ||
        cleanAvatar === 'default-avatar.png' ||
        cleanAvatar === 'default_image.png';

      if (!isReset && !cleanAvatar.startsWith('https://')) {
        return res.status(400).json({
          success: false,
          error: 'A valid HTTPS profile image URL is required.',
        });
      }
      updates.profileImage = isReset ? 'default-avatar.png' : cleanAvatar.slice(0, 500);
    }

    if (coverImage !== undefined) {
      if (typeof coverImage !== 'string') {
        return res.status(400).json({
          success: false,
          error: 'Cover image must be a string.',
        });
      }
      const cleanCover = coverImage.trim();
      if (cleanCover !== '' && !cleanCover.startsWith('https://')) {
        return res.status(400).json({
          success: false,
          error: 'A valid HTTPS cover image URL is required.',
        });
      }
      updates.coverImage = cleanCover.slice(0, 500);
    }

    if (Object.keys(updates).length === 0) {
      return res.status(400).json({
        success: false,
        error: 'Provide profileImage or coverImage to update or delete.',
      });
    }

    const existingProfile = await Profile.findOne({ user: req.user.id }).select(
      'profileImage coverImage'
    );

    const profile = await Profile.findOneAndUpdate(
      { user: req.user.id },
      {
        $set: updates,
        $setOnInsert: { role: 'student' },
      },
      { new: true, upsert: true, setDefaultsOnInsert: true }
    );

    // Destroy old Cloudinary profile photo if replaced or deleted
    if (updates.profileImage !== undefined && existingProfile?.profileImage) {
      const oldAvatarPubId = extractCloudinaryPublicId(existingProfile.profileImage);
      const newAvatarPubId = extractCloudinaryPublicId(updates.profileImage);
      if (oldAvatarPubId && oldAvatarPubId !== newAvatarPubId) {
        await destroyCloudinaryAsset(oldAvatarPubId);
      }
    }

    // Destroy old Cloudinary cover photo if replaced or deleted
    if (updates.coverImage !== undefined && existingProfile?.coverImage) {
      const oldCoverPubId = extractCloudinaryPublicId(existingProfile.coverImage);
      const newCoverPubId = extractCloudinaryPublicId(updates.coverImage);
      if (oldCoverPubId && oldCoverPubId !== newCoverPubId) {
        await destroyCloudinaryAsset(oldCoverPubId);
      }
    }

    // Keep IdeaHub author avatar synced even when deleted back to default
    if (updates.profileImage !== undefined) {
      try {
        await Idea.updateMany(
          { authorId: req.user.id },
          { $set: { profileImage: profile.profileImage } }
        );
      } catch (syncError) {
        console.error('Failed to sync past ideas:', syncError);
      }
    }

    res.status(200).json({ success: true, data: profile });
  } catch (error) {
    console.error('Image Auto-Save / Delete Error:', error);
    res.status(500).json({ success: false, error: 'Failed to update image' });
  }
};

// @desc    Generate a secure Cloudinary signed upload signature (Supports profile, cover & portfolio)
// @route   GET /api/v1/profile/upload-signature?type=profile|cover|portfolio&existingUrl=...
exports.getUploadSignature = async (req, res) => {
  try {
    const cloudName = process.env.CLOUDINARY_CLOUD_NAME;
    const apiKey = process.env.CLOUDINARY_API_KEY;
    const apiSecret = process.env.CLOUDINARY_API_SECRET;

    if (!cloudName || !apiKey || !apiSecret) {
      return res.status(503).json({
        success: false,
        error: 'Image upload service is not configured on the server.',
      });
    }

    const rawType = req.query.type;
    const uploadType =
      rawType === 'portfolio' ? 'portfolio' : rawType === 'cover' ? 'cover' : 'profile';
    const timestamp = Math.round(Date.now() / 1000);

    let publicId;
    let overwrite;

    if (uploadType === 'portfolio') {
      const existingPubId = extractCloudinaryPublicId(req.query.existingUrl);
      const userPrefix = `yb_portfolio/project_${req.user.id}_`;

      if (existingPubId && existingPubId.startsWith(userPrefix)) {
        publicId = existingPubId;
        overwrite = 'true';
      } else {
        publicId = `${userPrefix}${timestamp}_${Math.floor(Math.random() * 1000)}`;
        overwrite = 'false';
      }
    } else if (uploadType === 'cover') {
      publicId = `yb_profiles/cover_pic_${req.user.id}`;
      overwrite = 'true';
    } else {
      publicId = `yb_profiles/profile_pic_${req.user.id}`;
      overwrite = 'true';
    }

    const paramsToSign = {
      overwrite,
      public_id: publicId,
      timestamp,
    };

    const signature = cloudinary.utils.api_sign_request(paramsToSign, apiSecret);

    return res.status(200).json({
      success: true,
      data: {
        cloudName,
        apiKey,
        signature,
        timestamp: String(timestamp),
        publicId,
        overwrite,
      },
    });
  } catch (error) {
    console.error('Cloudinary Sign Error:', error);
    return res.status(500).json({
      success: false,
      error: 'Could not generate upload signature.',
    });
  }
};

// @desc    Submit Bug Report or Help & Support Inquiry from Mobile App
// @route   POST /api/v1/profile/support-ticket
exports.submitSupportTicket = async (req, res) => {
  try {
    const { type, category, message } = req.body;
    if (typeof message !== 'string' || !message.trim()) {
      return res.status(400).json({ success: false, error: 'Message is required' });
    }

    const currentUser = await User.findById(req.user.id).select('name email phoneNumber');
    const adminEmail =
      process.env.ADMIN_EMAIL || process.env.EMAIL_USER || 'yashwanthbondapalli@ybconnect.in';

    await sendEmail({
      email: adminEmail,
      subject: `🛠️ YB Connect ${type === 'problem_report' ? 'Bug Report' : 'Support'}: ${
        category || 'General'
      }`,
      message: `New Support Ticket from YB Connect App:\n\n- User ID: ${req.user.id}\n- User: ${
        currentUser?.name || 'User'
      } (${currentUser?.email || 'No email'})\n- Phone: ${
        currentUser?.phoneNumber || 'N/A'
      }\n- Category: ${category || 'General'}\n- Message:\n${message.trim().slice(0, 1500)}`,
    });

    return res.status(200).json({ success: true, message: 'Support ticket submitted' });
  } catch (err) {
    console.error('Support Ticket Warning:', err.message);
    return res.status(200).json({ success: true, message: 'Support ticket logged' });
  }
};

const getISTDateParts = (dateObj) => {
  const formatter = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    weekday: 'short',
  });
  const parts = formatter.formatToParts(dateObj);
  const map = {};
  parts.forEach((p) => {
    map[p.type] = p.value;
  });
  const weekdayMap = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
  return {
    year: map.year,
    month: map.month,
    day: map.day,
    dateStr: `${map.year}-${map.month}-${map.day}`,
    dayOfWeek: weekdayMap[map.weekday],
  };
};

// @desc    Dynamic Multi-Duration & Range-Safe Slot Generator (IST, with Live Pending/Booked Status)
// @route   GET /api/v1/profile/user/:id/slots?duration=30&includeStatus=true
exports.getExpertSlots = async (req, res) => {
  try {
    const { id: expertId } = req.params;
    if (!mongoose.Types.ObjectId.isValid(expertId)) {
      return res.status(400).json({ success: false, error: 'Invalid expert ID' });
    }

    const viewerUserId = req.user ? String(req.user._id || req.user.id || '') : '';
    const requestedDuration = Number(req.query.duration) || 30;
    const profile = await Profile.findOne({ user: expertId });

    let days = profile?.scheduleRules?.days;
    if (!profile || !profile.scheduleRules || !Array.isArray(days) || days.length === 0) {
      days = [1, 2, 3, 4, 5].map((d) => ({
        dayOfWeek: d,
        timeWindows: [{ start: '10:00', end: '18:00' }],
      }));
    }

    const bufferDuration = Math.max(0, Number(profile?.scheduleRules?.bufferDuration) || 0);
    const bufferMs = bufferDuration * 60 * 1000;
    const dateOverrides = profile?.scheduleRules?.dateOverrides || [];
    const blackoutDates = (profile?.scheduleRules?.blackoutDates || []).map((d) =>
      getISTDateParts(new Date(d)).dateStr
    );

    const sessionDuration = [10, 20, 30, 40, 60].includes(requestedDuration)
      ? requestedDuration
      : Number(profile?.scheduleRules?.sessionDuration) || 30;

    const now = new Date();
    const nowMs = now.getTime();
    const minimumBookableMs = nowMs + 10 * 60 * 1000;
    const horizonMs = nowMs + 14 * 24 * 60 * 60 * 1000;

    // Fetch existing YBC bookings & mentor's Google Calendar busy times in parallel
    const [existingRequests, googleBusyIntervals] = await Promise.all([
      CallRequest.collection
        .find(
          {
            recipient: new mongoose.Types.ObjectId(expertId),
            status: { $in: ['pending', 'holding', 'accepted', 'completed'] },
            scheduledAt: {
              $gte: new Date(nowMs - 2 * 60 * 60 * 1000),
              $lte: new Date(horizonMs),
            },
          },
          {
            projection: {
              requester: 1,
              requestType: 1,
              status: 1,
              paymentStatus: 1,
              scheduledAt: 1,
              scheduledEndAt: 1,
              durationMinutes: 1,
              expiresAt: 1,
            },
          }
        )
        .toArray(),
      profile?.googleCalendar?.isConnected
        ? getBusyIntervals(
            profile,
            new Date(nowMs).toISOString(),
            new Date(horizonMs).toISOString()
          )
        : Promise.resolve([]),
    ]);

    const occupiedIntervals = [];
    for (const reqItem of existingRequests) {
      if (!reqItem.scheduledAt) continue;
      if (reqItem.requestType === 'quick_question') continue;

      if (
        reqItem.status === 'holding' &&
        reqItem.expiresAt &&
        new Date(reqItem.expiresAt).getTime() <= nowMs
      ) {
        continue;
      }

      const isPaid = [
        'paid',
        'payout_ready',
        'payout_processing',
        'payout_completed',
      ].includes(reqItem.paymentStatus);

      // Ignore refunded / failed bookings
      if (['failed', 'refunded', 'refund_processing'].includes(reqItem.paymentStatus)) {
        continue;
      }

      const startMs = new Date(reqItem.scheduledAt).getTime();
      if (Number.isNaN(startMs)) continue;

      // Ignore expired unpaid pending/accepted requests whose start time already passed
      if (startMs < nowMs && !isPaid) {
        continue;
      }

      const durMins = Number(reqItem.durationMinutes) || 30;
      const endMs = reqItem.scheduledEndAt
        ? new Date(reqItem.scheduledEndAt).getTime()
        : startMs + durMins * 60 * 1000;

      const itemStatus =
        reqItem.status === 'accepted' || reqItem.status === 'completed' || isPaid
          ? 'booked'
          : 'requested';

      occupiedIntervals.push({
        startMs,
        endMs,
        status: itemStatus,
        requesterId: reqItem.requester ? String(reqItem.requester) : '',
      });
    }

    const slotMap = new Map();
    const statusPriority = { available: 0, requested: 1, booked: 2 };
    const sessionMs = sessionDuration * 60 * 1000;
    const stepMinutes =
      bufferDuration > 0
        ? sessionDuration + bufferDuration
        : sessionDuration <= 20
        ? sessionDuration
        : 30;
    const stepMs = stepMinutes * 60 * 1000;

    for (let d = 0; d < 14; d++) {
      const targetInstant = new Date(nowMs + d * 24 * 60 * 60 * 1000);
      const { dateStr, dayOfWeek } = getISTDateParts(targetInstant);

      if (blackoutDates.includes(dateStr)) continue;

      const override = dateOverrides.find((o) => o.date === dateStr);
      if (override && override.isUnavailable) continue;

      let timeWindows = [];
      if (override && Array.isArray(override.timeWindows) && override.timeWindows.length > 0) {
        timeWindows = override.timeWindows;
      } else {
        const workingDay = days.find((day) => Number(day.dayOfWeek) === dayOfWeek);
        if (!workingDay || !Array.isArray(workingDay.timeWindows)) continue;
        timeWindows = workingDay.timeWindows;
      }

      timeWindows.forEach((window) => {
        if (!window.start || !window.end) return;
        const [startHour, startMin] = window.start.split(':').map(Number);
        const [endHour, endMin] = window.end.split(':').map(Number);

        const baseIsoString = `${dateStr}T00:00:00.000+05:30`;
        const baseEpochMs = new Date(baseIsoString).getTime();

        const windowStartMs = baseEpochMs + (startHour * 60 + startMin) * 60 * 1000;
        const windowEndMs = baseEpochMs + (endHour * 60 + endMin) * 60 * 1000;

        let candidateStartMs = windowStartMs;

        while (candidateStartMs + sessionMs <= windowEndMs) {
          const candidateEndMs = candidateStartMs + sessionMs;

       if (candidateStartMs >= minimumBookableMs) {
            // Hide slots where mentor is busy on their connected Google Calendar
            const blockedByGoogle = googleBusyIntervals.some(
              (busy) =>
                candidateStartMs < busy.endMs + bufferMs &&
                candidateEndMs + bufferMs > busy.startMs
            );
            if (blockedByGoogle) {
              candidateStartMs += stepMs;
              continue;
            }

            const overlaps = occupiedIntervals.filter(
              (interval) =>
                candidateStartMs < interval.endMs + bufferMs &&
                candidateEndMs + bufferMs > interval.startMs
            );

            let slotStatus = 'available';
            let isMine = false;

            const bookedOverlaps = overlaps.filter((o) => o.status === 'booked');
            if (bookedOverlaps.length > 0) {
              slotStatus = 'booked';
              isMine = Boolean(
                viewerUserId && bookedOverlaps.some((o) => o.requesterId === viewerUserId)
              );
            } else if (overlaps.length > 0) {
              slotStatus = 'requested';
              isMine = Boolean(
                viewerUserId && overlaps.some((o) => o.requesterId === viewerUserId)
              );
            }

            const existingEntry = slotMap.get(candidateStartMs);
            if (
              !existingEntry ||
              statusPriority[slotStatus] > statusPriority[existingEntry.status]
            ) {
              slotMap.set(candidateStartMs, {
                time: new Date(candidateStartMs).toISOString(),
                status: slotStatus,
                isMine,
              });
            }
          }

          candidateStartMs += stepMs;
        }
      });
    }

    const sortedEntries = [...slotMap.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([, entry]) => entry);

    // Backward-compatible array of strictly available slot timestamps for older clients
    const availableOnlyDates = sortedEntries
      .filter((s) => s.status === 'available')
      .map((s) => new Date(s.time));

    res.status(200).json({
      success: true,
      durationMinutes: sessionDuration,
      timezone: 'Asia/Kolkata',
      autoAcceptBookings: Boolean(profile?.autoAcceptBookings),
      data: availableOnlyDates,
      slots: sortedEntries,
    });
  } catch (error) {
    console.error('Slot Generation Error:', error);
    res.status(500).json({ success: false, error: 'Failed to calculate available slots.' });
  }
};