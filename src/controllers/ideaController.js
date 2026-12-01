// backend/src/controllers/ideaController.js
const mongoose = require('mongoose');
const cloudinary = require('cloudinary').v2;
const Idea = require('../models/Idea');
const Profile = require('../models/Profile');

cloudinary.config({
  cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
  api_key: process.env.CLOUDINARY_API_KEY,
  api_secret: process.env.CLOUDINARY_API_SECRET,
});

const escapeRegex = (str) => {
  if (typeof str !== 'string') return '';
  return str.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
};

const VALID_JOB_TYPES = ['Full-Time', 'Internship', 'Referral', 'Contract', 'Freelance'];
const VALID_EVENT_TYPES = ['Meetup', 'Workshop', 'Hackathon', 'Webinar', 'Conference', 'Open Mic'];
const VALID_WORK_MODES = ['Remote', 'Hybrid', 'On-Site', 'In-Person', 'Online'];
const VALID_CATEGORIES = [
  'Technology',
  'Engineering',
  'Design',
  'Business',
  'Startup',
  'Marketing',
  'Finance',
  'Career',
  'Other',
];

const BLOCKED_SHORTENERS = [
  'bit.ly',
  'tinyurl.com',
  'cutt.ly',
  'rb.gy',
  'shorturl.at',
  'is.gd',
  't.co',
  'ow.ly',
  'tiny.cc',
  'bit.do',
  'adf.ly',
];
const SUSPICIOUS_TLDS = ['.tk', '.ml', '.ga', '.cf', '.gq', '.zip', '.mov', '.top', '.xyz'];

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
    console.error(`Event poster Cloudinary destroy warning (${publicId}):`, err.message);
  }
};

const sanitizeHttpsImage = (val) => {
  if (typeof val !== 'string') return '';
  const clean = val.trim();
  return clean.startsWith('https://') ? clean.slice(0, 500) : '';
};

const validateExternalLink = (rawLink, isEvent = false) => {
  const label = isEvent ? 'Event registration link' : 'Job application link';
  if (!rawLink || typeof rawLink !== 'string' || !rawLink.trim()) {
    return { isValid: false, error: `${label} is required.` };
  }

  const trimmed = rawLink.trim();

  if (/^(javascript:|data:|vbscript:|file:|http:\/\/)/i.test(trimmed)) {
    return {
      isValid: false,
      error: 'Insecure link detected. Only secure https:// links are allowed.',
    };
  }

  const normalizedUrl = /^https:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;

  let parsed;
  try {
    parsed = new URL(normalizedUrl);
  } catch (e) {
    return {
      isValid: false,
      error: isEvent
        ? 'Invalid URL format. Example: https://lu.ma/your-event'
        : 'Invalid URL format. Example: https://company.com/careers',
    };
  }

  if (parsed.protocol !== 'https:') {
    return { isValid: false, error: 'Link must use secure HTTPS protocol (https://).' };
  }

  const hostname = parsed.hostname.toLowerCase();

  if (/^(\d{1,3}\.){3}\d{1,3}$/.test(hostname) || hostname === 'localhost') {
    return {
      isValid: false,
      error: 'Raw IP addresses or localhost links are blocked for security.',
    };
  }

  if (!hostname.includes('.') || hostname.startsWith('.') || hostname.endsWith('.')) {
    return { isValid: false, error: 'Please enter a valid domain name.' };
  }

  if (BLOCKED_SHORTENERS.some((domain) => hostname === domain || hostname.endsWith(`.${domain}`))) {
    return {
      isValid: false,
      error: 'Shortened links (bit.ly, tinyurl, etc.) are blocked. Please paste the direct link.',
    };
  }

  if (SUSPICIOUS_TLDS.some((tld) => hostname.endsWith(tld))) {
    return {
      isValid: false,
      error: 'This domain extension is flagged as unsafe. Please use an official link.',
    };
  }

  return { isValid: true, cleanUrl: parsed.toString() };
};

const countWords = (text) => {
  if (!text || typeof text !== 'string') return 0;
  return text.trim().split(/\s+/).filter(Boolean).length;
};

const isVerifiedMentorProfile = (profile) =>
  Boolean(
    profile &&
      profile.role === 'expert' &&
      profile.mentorApplicationStatus === 'approved'
  );

// @desc    Signed Cloudinary Upload Signature for Event Poster (Open to All Authenticated Users)
// @route   GET /api/v1/ideas/poster-signature?existingUrl=...
exports.getEventPosterSignature = async (req, res) => {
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

    const timestamp = Math.round(Date.now() / 1000);
    const existingPubId = extractCloudinaryPublicId(req.query.existingUrl);
    const userPrefix = `yb_events/poster_${req.user._id}_`;

    let publicId;
    let overwrite;
    if (existingPubId && existingPubId.startsWith(userPrefix)) {
      publicId = existingPubId;
      overwrite = 'true';
    } else {
      publicId = `${userPrefix}${timestamp}_${Math.floor(Math.random() * 1000)}`;
      overwrite = 'false';
    }

    const signature = cloudinary.utils.api_sign_request(
      { overwrite, public_id: publicId, timestamp },
      apiSecret
    );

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
    console.error('Event Poster Sign Error:', error);
    return res.status(500).json({
      success: false,
      error: 'Could not generate poster upload signature.',
    });
  }
};

// @desc    Create a new Job (Verified Mentors Only) or Event / Meetup (Open to All Users)
// @route   POST /api/v1/ideas
exports.createIdea = async (req, res) => {
  try {
    const body = req.body || {};
    const postType = body.postType === 'event' ? 'event' : 'job';
    const isEvent = postType === 'event';

    const userProfile = await Profile.findOne({ user: req.user._id }).populate('user', 'name');
    const isMentor = isVerifiedMentorProfile(userProfile);

    // STRICTLY VERIFIED MENTORS ONLY FOR JOBS; EVENTS ARE OPEN TO STUDENTS & MENTORS
    if (!isEvent && !isMentor) {
      return res.status(403).json({
        success: false,
        error: 'Access Denied: Only verified mentors can post job openings.',
      });
    }

    const cleanTitle =
      typeof body.jobTitle === 'string' ? body.jobTitle.trim().slice(0, 140) : '';
    const cleanCompany =
      typeof body.companyName === 'string' && body.companyName.trim()
        ? body.companyName.trim().slice(0, 120)
        : userProfile?.companyName || '';
    const cleanSalaryOrFee =
      typeof body.stipendOrSalary === 'string'
        ? body.stipendOrSalary.trim().slice(0, 100)
        : isEvent
        ? 'Free'
        : '';
    const cleanLocation =
      typeof body.location === 'string' && body.location.trim()
        ? body.location.trim().slice(0, 140)
        : userProfile?.city || 'India';
    const cleanExperience =
      typeof body.experienceRequired === 'string' && body.experienceRequired.trim()
        ? body.experienceRequired.trim().slice(0, 100)
        : isEvent
        ? 'Open to All'
        : 'Fresher / Open';
    const cleanMessage = typeof body.message === 'string' ? body.message.trim() : '';

    const cleanEventDate =
      typeof body.eventDate === 'string' ? body.eventDate.trim().slice(0, 60) : '';
    const cleanEventTime =
      typeof body.eventTime === 'string' ? body.eventTime.trim().slice(0, 60) : '';
    const cleanEventBannerUrl = isEvent ? sanitizeHttpsImage(body.eventBannerUrl) : '';

    if (!cleanTitle) {
      return res.status(400).json({
        success: false,
        error: isEvent ? 'Event Title is required.' : 'Job Role / Title is required.',
      });
    }
    if (!cleanCompany) {
      return res.status(400).json({
        success: false,
        error: isEvent ? 'Community / Host Name is required.' : 'Company Name is required.',
      });
    }
    if (isEvent && !cleanEventDate) {
      return res.status(400).json({
        success: false,
        error: 'Event Date is required (e.g. Sat, 14 Dec 2026).',
      });
    }
    if (!isEvent && !cleanSalaryOrFee) {
      return res.status(400).json({
        success: false,
        error: 'Salary / Stipend is required (e.g., ₹12 LPA or ₹25,000/month).',
      });
    }
    if (!cleanMessage) {
      return res.status(400).json({
        success: false,
        error: isEvent ? 'Event agenda / description is required.' : 'Job Description is required.',
      });
    }

    const wordCount = countWords(cleanMessage);
    if (wordCount > 2000 || cleanMessage.length > 15000) {
      return res.status(400).json({
        success: false,
        error: `Description exceeds the 2000-word limit (Currently ${wordCount} words).`,
      });
    }

    const linkCheck = validateExternalLink(body.applyLink, isEvent);
    if (!linkCheck.isValid) {
      return res.status(400).json({ success: false, error: linkCheck.error });
    }

    // Anti-Spam Rate Limits
    const oneDayAgo = new Date(Date.now() - 24 * 60 * 60 * 1000);
    const twentySecondsAgo = new Date(Date.now() - 20 * 1000);

    const recentIdeas = await Idea.collection
      .find({
        authorId: new mongoose.Types.ObjectId(String(req.user._id)),
        createdAt: { $gte: oneDayAgo },
      })
      .sort({ createdAt: -1 })
      .toArray();

    if (recentIdeas.length >= 15) {
      return res.status(429).json({
        success: false,
        error: 'Daily limit reached. You can publish up to 15 posts per day.',
      });
    }

    if (recentIdeas.length > 0 && new Date(recentIdeas[0].createdAt) > twentySecondsAgo) {
      return res.status(429).json({
        success: false,
        error: 'Please wait 20 seconds before posting again.',
      });
    }

    let parsedSkills = [];
    if (Array.isArray(body.skillsRequired)) {
      parsedSkills = body.skillsRequired
        .map((s) => String(s).trim())
        .filter(Boolean)
        .slice(0, 15);
    } else if (typeof body.skillsRequired === 'string' && body.skillsRequired.trim() !== '') {
      parsedSkills = body.skillsRequired
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
        .slice(0, 15);
    }

    const safeJobType = VALID_JOB_TYPES.includes(body.jobType) ? body.jobType : 'Full-Time';
    const safeEventType = isEvent
      ? VALID_EVENT_TYPES.includes(body.eventType)
        ? body.eventType
        : 'Meetup'
      : '';
    const safeWorkMode = VALID_WORK_MODES.includes(body.workMode)
      ? body.workMode
      : isEvent
      ? 'In-Person'
      : 'On-Site';
    const safeCategory = VALID_CATEGORIES.includes(body.category)
      ? body.category
      : 'Technology';

    const now = new Date();
    const doc = {
      postType,
      authorId: new mongoose.Types.ObjectId(String(req.user._id)),
      authorName: userProfile?.user?.name || req.user.name || 'Community Member',
      profileImage: userProfile?.profileImage || 'default-avatar.png',
      designation:
        userProfile?.designation || (isMentor ? 'Verified Mentor' : 'Community Member'),
      company: userProfile?.companyName || cleanCompany,
      jobTitle: cleanTitle,
      companyName: cleanCompany,
      jobType: safeJobType,
      eventType: safeEventType,
      eventDate: isEvent ? cleanEventDate : '',
      eventTime: isEvent ? cleanEventTime : '',
      eventBannerUrl: cleanEventBannerUrl,
      workMode: safeWorkMode,
      location: cleanLocation,
      stipendOrSalary: cleanSalaryOrFee || (isEvent ? 'Free' : ''),
      experienceRequired: cleanExperience,
      skillsRequired: parsedSkills,
      applyLink: linkCheck.cleanUrl,
      isLinkVerified: true,
      category: safeCategory,
      message: cleanMessage,
      likesCount: 0,
      likedBy: [],
      createdAt: now,
      updatedAt: now,
    };

    const insertResult = await Idea.collection.insertOne(doc);
    const savedDoc = { ...doc, _id: insertResult.insertedId };

    res.status(201).json({ success: true, data: savedDoc });
  } catch (error) {
    console.error('Create Post Error:', error);
    res.status(500).json({ success: false, error: 'Server Error while publishing.' });
  }
};

// @desc    Update / Edit an Existing Job or Event Post (Author Only)
// @route   PUT /api/v1/ideas/:id
exports.updateIdea = async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ success: false, error: 'Invalid post ID.' });
    }

    const existing = await Idea.collection.findOne({
      _id: new mongoose.Types.ObjectId(String(req.params.id)),
    });

    if (!existing) {
      return res.status(404).json({ success: false, error: 'Post not found.' });
    }

    if (String(existing.authorId) !== String(req.user._id)) {
      return res.status(403).json({
        success: false,
        error: 'Not authorized to edit this post.',
      });
    }

    // Preserve original postType so an event cannot be converted into a job by a non-mentor
    const postType = existing.postType === 'event' ? 'event' : 'job';
    const isEvent = postType === 'event';

    if (!isEvent) {
      const userProfile = await Profile.findOne({ user: req.user._id }).select(
        'role mentorApplicationStatus'
      );
      if (!isVerifiedMentorProfile(userProfile)) {
        return res.status(403).json({
          success: false,
          error: 'Only verified mentors can edit job openings.',
        });
      }
    }

    const body = req.body || {};

    const cleanTitle =
      typeof body.jobTitle === 'string' ? body.jobTitle.trim().slice(0, 140) : '';
    const cleanCompany =
      typeof body.companyName === 'string' ? body.companyName.trim().slice(0, 120) : '';
    const cleanSalaryOrFee =
      typeof body.stipendOrSalary === 'string'
        ? body.stipendOrSalary.trim().slice(0, 100)
        : isEvent
        ? 'Free'
        : '';
    const cleanLocation =
      typeof body.location === 'string' && body.location.trim()
        ? body.location.trim().slice(0, 140)
        : 'India';
    const cleanExperience =
      typeof body.experienceRequired === 'string' && body.experienceRequired.trim()
        ? body.experienceRequired.trim().slice(0, 100)
        : isEvent
        ? 'Open to All'
        : 'Fresher / Open';
    const cleanMessage = typeof body.message === 'string' ? body.message.trim() : '';

    const cleanEventDate =
      typeof body.eventDate === 'string' ? body.eventDate.trim().slice(0, 60) : '';
    const cleanEventTime =
      typeof body.eventTime === 'string' ? body.eventTime.trim().slice(0, 60) : '';
    const cleanEventBannerUrl =
      isEvent && body.eventBannerUrl !== undefined
        ? sanitizeHttpsImage(body.eventBannerUrl)
        : existing.eventBannerUrl || '';

    if (!cleanTitle || !cleanCompany || !cleanMessage || (!isEvent && !cleanSalaryOrFee)) {
      return res.status(400).json({
        success: false,
        error: isEvent
          ? 'Event Title, Host Name, Date, and Description are required.'
          : 'Job Role, Company Name, Salary/Stipend, and Description are required.',
      });
    }
    if (isEvent && !cleanEventDate) {
      return res.status(400).json({ success: false, error: 'Event Date is required.' });
    }

    const wordCount = countWords(cleanMessage);
    if (wordCount > 2000 || cleanMessage.length > 15000) {
      return res.status(400).json({
        success: false,
        error: `Description exceeds the 2000-word limit (Currently ${wordCount} words).`,
      });
    }

    const linkCheck = validateExternalLink(body.applyLink, isEvent);
    if (!linkCheck.isValid) {
      return res.status(400).json({ success: false, error: linkCheck.error });
    }

    let parsedSkills = [];
    if (Array.isArray(body.skillsRequired)) {
      parsedSkills = body.skillsRequired
        .map((s) => String(s).trim())
        .filter(Boolean)
        .slice(0, 15);
    } else if (typeof body.skillsRequired === 'string' && body.skillsRequired.trim() !== '') {
      parsedSkills = body.skillsRequired
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
        .slice(0, 15);
    }

    const updateFields = {
      postType,
      jobTitle: cleanTitle,
      companyName: cleanCompany,
      jobType: VALID_JOB_TYPES.includes(body.jobType)
        ? body.jobType
        : existing.jobType || 'Full-Time',
      eventType: isEvent
        ? VALID_EVENT_TYPES.includes(body.eventType)
          ? body.eventType
          : existing.eventType || 'Meetup'
        : '',
      eventDate: isEvent ? cleanEventDate : '',
      eventTime: isEvent ? cleanEventTime : '',
      eventBannerUrl: cleanEventBannerUrl,
      workMode: VALID_WORK_MODES.includes(body.workMode)
        ? body.workMode
        : existing.workMode || (isEvent ? 'In-Person' : 'On-Site'),
      location: cleanLocation,
      stipendOrSalary: cleanSalaryOrFee || (isEvent ? 'Free' : ''),
      experienceRequired: cleanExperience,
      skillsRequired: parsedSkills,
      applyLink: linkCheck.cleanUrl,
      isLinkVerified: true,
      category: VALID_CATEGORIES.includes(body.category)
        ? body.category
        : existing.category || 'Technology',
      message: cleanMessage,
      updatedAt: new Date(),
    };

    await Idea.collection.updateOne(
      { _id: new mongoose.Types.ObjectId(String(req.params.id)) },
      { $set: updateFields }
    );

    // Cleanup old Cloudinary poster if replaced or removed
    if (isEvent && existing.eventBannerUrl) {
      const oldPub = extractCloudinaryPublicId(existing.eventBannerUrl);
      const newPub = extractCloudinaryPublicId(cleanEventBannerUrl);
      if (oldPub && oldPub !== newPub) {
        await destroyCloudinaryAsset(oldPub);
      }
    }

    const updatedDoc = await Idea.collection.findOne({
      _id: new mongoose.Types.ObjectId(String(req.params.id)),
    });

    res.status(200).json({ success: true, data: updatedDoc });
  } catch (error) {
    console.error('Update Post Error:', error);
    res.status(500).json({ success: false, error: 'Server Error while updating post.' });
  }
};

// @desc    Get Jobs or Events Feed (with infinite scroll & filters)
// @route   GET /api/v1/ideas?postType=job|event|all
exports.getFeed = async (req, res) => {
  try {
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = Math.min(30, Math.max(1, parseInt(req.query.limit, 10) || 15));
    const startIndex = (page - 1) * limit;

    const query = {};
    const requestedType =
      typeof req.query.postType === 'string' ? req.query.postType.trim().toLowerCase() : '';

    if (requestedType === 'event') {
      query.postType = 'event';
    } else if (requestedType === 'job') {
      query.$or = [{ postType: 'job' }, { postType: { $exists: false } }];
    }

    const filterVal = typeof req.query.category === 'string' ? req.query.category.trim() : '';

    if (
      filterVal &&
      filterVal !== 'All Ideas' &&
      filterVal !== 'All Jobs' &&
      filterVal !== 'All Events'
    ) {
      if (requestedType === 'event') {
        if (VALID_EVENT_TYPES.includes(filterVal)) {
          query.eventType = filterVal;
        } else if (['In-Person', 'Online', 'Hybrid'].includes(filterVal)) {
          query.workMode = filterVal;
        } else if (filterVal === 'Free') {
          query.stipendOrSalary = { $regex: /^free$/i };
        } else {
          query.category = filterVal;
        }
      } else {
        if (VALID_JOB_TYPES.includes(filterVal)) {
          query.jobType = filterVal;
        } else if (VALID_WORK_MODES.includes(filterVal)) {
          query.workMode = filterVal;
        } else {
          query.category = filterVal;
        }
      }
    }

    let sortObj = { createdAt: -1 };
    if (req.query.sort === 'trending') {
      sortObj = { likesCount: -1, createdAt: -1 };
    }

    const ideas = await Idea.collection
      .find(query)
      .sort(sortObj)
      .skip(startIndex)
      .limit(limit)
      .toArray();

    res.status(200).json({ success: true, count: ideas.length, data: ideas });
  } catch (error) {
    console.error('Get Feed Error:', error);
    res.status(500).json({ success: false, error: 'Server Error' });
  }
};

// @desc    Toggle Like / Bookmark on a Job or Event Post
// @route   PUT /api/v1/ideas/:id/like
exports.toggleLike = async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ success: false, error: 'Invalid post ID' });
    }

    const idea = await Idea.findById(req.params.id);
    if (!idea) {
      return res.status(404).json({ success: false, error: 'Post not found' });
    }

    const userIdStr = req.user._id.toString();
    const isLiked = idea.likedBy.some((id) => id.toString() === userIdStr);

    if (isLiked) {
      idea.likedBy = idea.likedBy.filter((id) => id.toString() !== userIdStr);
      idea.likesCount = Math.max(0, (idea.likesCount || 1) - 1);
    } else {
      idea.likedBy.push(req.user._id);
      idea.likesCount = (idea.likesCount || 0) + 1;
    }

    await idea.save();
    res.status(200).json({
      success: true,
      isLiked: !isLiked,
      likesCount: idea.likesCount,
    });
  } catch (error) {
    res.status(500).json({ success: false, error: 'Server Error' });
  }
};

// @desc    Search Job or Event Posts
// @route   GET /api/v1/ideas/search?q=keyword&postType=job|event
exports.searchIdeas = async (req, res) => {
  try {
    const rawTerm = typeof req.query.q === 'string' ? req.query.q.trim() : '';
    if (!rawTerm) {
      return res.status(200).json({ success: true, data: [] });
    }

    const safeTerm = escapeRegex(rawTerm.slice(0, 80));
    const regex = new RegExp(safeTerm, 'i');
    const requestedType =
      typeof req.query.postType === 'string' ? req.query.postType.trim().toLowerCase() : '';

    const searchClauses = [
      { jobTitle: regex },
      { companyName: regex },
      { stipendOrSalary: regex },
      { location: regex },
      { jobType: regex },
      { eventType: regex },
      { eventDate: regex },
      { workMode: regex },
      { skillsRequired: regex },
      { message: regex },
      { authorName: regex },
      { company: regex },
    ];

    const finalQuery =
      requestedType === 'event'
        ? { postType: 'event', $or: searchClauses }
        : requestedType === 'job'
        ? {
            $and: [
              { $or: [{ postType: 'job' }, { postType: { $exists: false } }] },
              { $or: searchClauses },
            ],
          }
        : { $or: searchClauses };

    const ideas = await Idea.collection
      .find(finalQuery)
      .sort({ createdAt: -1 })
      .limit(25)
      .toArray();

    res.status(200).json({ success: true, count: ideas.length, data: ideas });
  } catch (error) {
    console.error('Search Error:', error);
    res.status(500).json({ success: false, error: 'Server Error' });
  }
};

// @desc    Delete a Job or Event Post (Author Only + Poster Cleanup)
// @route   DELETE /api/v1/ideas/:id
exports.deleteIdea = async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ success: false, error: 'Invalid ID' });
    }

    const idea = await Idea.findById(req.params.id);
    if (!idea) {
      return res.status(404).json({ success: false, error: 'Post not found' });
    }

    if (idea.authorId.toString() !== req.user._id.toString()) {
      return res.status(403).json({
        success: false,
        error: 'Not authorized to delete this post',
      });
    }

    if (idea.eventBannerUrl) {
      const pubId = extractCloudinaryPublicId(idea.eventBannerUrl);
      if (pubId) await destroyCloudinaryAsset(pubId);
    }

    await idea.deleteOne();
    res.status(200).json({ success: true, data: {} });
  } catch (error) {
    res.status(500).json({ success: false, error: 'Server Error' });
  }
};