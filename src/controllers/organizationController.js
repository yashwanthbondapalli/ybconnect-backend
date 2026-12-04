// backend/src/controllers/organizationController.js
const mongoose = require('mongoose');
const cloudinary = require('cloudinary').v2;
const Organization = require('../models/Organization');
const User = require('../models/User');
const sendEmail = require('../utils/emailHelper');
const sendPushNotification = require('../utils/pushHelper');

cloudinary.config({
  cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
  api_key: process.env.CLOUDINARY_API_KEY,
  api_secret: process.env.CLOUDINARY_API_SECRET,
});

const PUBLIC_ORG_EXCLUSIONS = '-verification -feeStatus';

const ALLOWED_ORG_TYPES = new Set([
  'Startup',
  'Company',
  'Cafe / Restaurant',
  'Store / Brand',
  'Studio / Agency',
  'College Club',
  'Community',
  'Institute / Academy',
  'NGO / Non-Profit',
]);

const ALLOWED_COVER_THEMES = new Set([
  'blue',
  'slate',
  'emerald',
  'purple',
  'amber',
  'espresso',
]);

const sanitizeString = (val, maxLen = 300) => {
  if (typeof val !== 'string') return '';
  return val.trim().slice(0, maxLen);
};

const sanitizeHttpsUrl = (val, maxLen = 500) => {
  if (typeof val !== 'string') return '';
  const clean = val.trim();
  return clean.startsWith('https://') ? clean.slice(0, maxLen) : '';
};

const sanitizeStringArray = (val, maxItems = 15, maxItemLen = 80) => {
  const rawList = Array.isArray(val)
    ? val
    : typeof val === 'string'
    ? val.split(',')
    : [];
  const seen = new Set();
  const out = [];
  for (const item of rawList) {
    const clean = String(item || '').trim().slice(0, maxItemLen);
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
    if (out.length >= maxItems) break;
  }
  return out;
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
    console.error(`Org Cloudinary destroy warning (${publicId}):`, err.message);
  }
};

const generateUniqueOrgSlug = async (rawName) => {
  const base =
    String(rawName || 'organization')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/(^-|-$)+/g, '')
      .slice(0, 48) || 'org';

  let candidate = base;
  let counter = 1;
while (
    (await Organization.exists({ slug: candidate })) ||
    (await User.exists({ slug: candidate }))
  ) {
    candidate = `${base}-${counter}`;
    counter++;
  }
  return candidate;
};

// Shared sanitizer for both Create (POST /apply) and Update (PUT /:id)
const buildOrgContentFields = (body = {}, existing = null) => {
  const {
    name,
    orgType,
    heroHeadline,
    tagline,
    primaryCtaLabel,
    category,
    city,
    logoUrl,
    coverImageUrl,
    coverTheme,
    keyStats,
    foundedYear,
    size,
    operatingMode,
    locationDetails,
    about,
    pitch,
    whatWeDo,
    whoShouldJoin,
    highlights,
    catalogItems,
    promoBanner,
    showcase,
    contactEmail,
    joinLink,
    socialLinks,
  } = body;

  const fields = {};

  if (name !== undefined && sanitizeString(name, 100)) {
    fields.name = sanitizeString(name, 100);
  }
  if (orgType !== undefined && ALLOWED_ORG_TYPES.has(orgType)) {
    fields.orgType = orgType;
  }
  if (heroHeadline !== undefined) fields.heroHeadline = sanitizeString(heroHeadline, 60);
  if (tagline !== undefined) fields.tagline = sanitizeString(tagline, 100);
  if (primaryCtaLabel !== undefined) {
    fields.primaryCtaLabel = sanitizeString(primaryCtaLabel, 30);
  }
  if (category !== undefined) fields.category = sanitizeString(category, 80);
  if (city !== undefined) fields.city = sanitizeString(city, 80);
  if (coverTheme !== undefined && ALLOWED_COVER_THEMES.has(coverTheme)) {
    fields.coverTheme = coverTheme;
  }
  if (foundedYear !== undefined) fields.foundedYear = sanitizeString(foundedYear, 10);
  if (size !== undefined) fields.size = sanitizeString(size, 40);
  if (operatingMode !== undefined && ['Online', 'Offline', 'Hybrid'].includes(operatingMode)) {
    fields.operatingMode = operatingMode;
  }

  const resolvedAbout = about !== undefined ? about : pitch;
  if (resolvedAbout !== undefined) {
    fields.about = sanitizeString(resolvedAbout, 1500);
  }

  if (whatWeDo !== undefined) fields.whatWeDo = sanitizeStringArray(whatWeDo, 12, 60);
  if (whoShouldJoin !== undefined) fields.whoShouldJoin = sanitizeString(whoShouldJoin, 500);
  if (highlights !== undefined) fields.highlights = sanitizeString(highlights, 1500);
  if (contactEmail !== undefined) fields.contactEmail = sanitizeString(contactEmail, 120);
  if (joinLink !== undefined) fields.joinLink = sanitizeString(joinLink, 300);

  if (
    typeof logoUrl === 'string' &&
    (logoUrl === 'default-org.png' || logoUrl.startsWith('https://'))
  ) {
    fields.logoUrl = logoUrl.trim().slice(0, 500);
  }
  if (coverImageUrl !== undefined) {
    fields.coverImageUrl = sanitizeHttpsUrl(coverImageUrl, 500);
  }

  if (Array.isArray(keyStats)) {
    fields.keyStats = keyStats
      .slice(0, 3)
      .map((st) => ({
        value: sanitizeString(st?.value, 20),
        label: sanitizeString(st?.label, 30),
        icon: sanitizeString(st?.icon, 40) || 'sparkles-outline',
      }))
      .filter((st) => st.value && st.label);
  }

  if (locationDetails && typeof locationDetails === 'object') {
    const prevLoc = existing?.locationDetails || {};
    fields.locationDetails = {
      fullAddress:
        locationDetails.fullAddress !== undefined
          ? sanitizeString(locationDetails.fullAddress, 250)
          : prevLoc.fullAddress || '',
      mapUrl:
        locationDetails.mapUrl !== undefined
          ? sanitizeString(locationDetails.mapUrl, 300)
          : prevLoc.mapUrl || '',
      openingHours:
        locationDetails.openingHours !== undefined
          ? sanitizeString(locationDetails.openingHours, 80)
          : prevLoc.openingHours || '',
      publicPhone:
        locationDetails.publicPhone !== undefined
          ? sanitizeString(locationDetails.publicPhone, 20)
          : prevLoc.publicPhone || '',
    };
  }

  if (Array.isArray(catalogItems)) {
    fields.catalogItems = catalogItems
      .slice(0, 12)
      .map((item) => ({
        title: sanitizeString(item?.title, 70),
        category: sanitizeString(item?.category, 35),
        price: sanitizeString(item?.price, 20),
        badge: sanitizeString(item?.badge, 24),
        description: sanitizeString(item?.description, 220),
        imageUrl: sanitizeHttpsUrl(item?.imageUrl, 500),
        link: sanitizeString(item?.link, 300),
      }))
      .filter((item) => item.title);
  }

  if (promoBanner && typeof promoBanner === 'object') {
    const prevPromo = existing?.promoBanner || {};
    fields.promoBanner = {
      isEnabled: Boolean(promoBanner.isEnabled),
      badge:
        promoBanner.badge !== undefined
          ? sanitizeString(promoBanner.badge, 24)
          : prevPromo.badge || '',
      title:
        promoBanner.title !== undefined
          ? sanitizeString(promoBanner.title, 80)
          : prevPromo.title || '',
      subtitle:
        promoBanner.subtitle !== undefined
          ? sanitizeString(promoBanner.subtitle, 160)
          : prevPromo.subtitle || '',
      ctaLabel:
        promoBanner.ctaLabel !== undefined
          ? sanitizeString(promoBanner.ctaLabel, 25)
          : prevPromo.ctaLabel || '',
      ctaLink:
        promoBanner.ctaLink !== undefined
          ? sanitizeString(promoBanner.ctaLink, 300)
          : prevPromo.ctaLink || '',
      imageUrl:
        promoBanner.imageUrl !== undefined
          ? sanitizeHttpsUrl(promoBanner.imageUrl, 500)
          : prevPromo.imageUrl || '',
    };
  }

  if (Array.isArray(showcase)) {
    fields.showcase = showcase.slice(0, 6).map((item) => ({
      title: sanitizeString(item?.title, 80),
      description: sanitizeString(item?.description, 350),
      tag: sanitizeString(item?.tag, 30),
      imageUrl: sanitizeHttpsUrl(item?.imageUrl, 500),
      link: sanitizeString(item?.link, 300),
    }));
  }

  if (socialLinks && typeof socialLinks === 'object') {
    const prevLinks = existing?.socialLinks || {};
    fields.socialLinks = {
      website:
        socialLinks.website !== undefined
          ? sanitizeString(socialLinks.website, 300)
          : prevLinks.website || '',
      linkedin:
        socialLinks.linkedin !== undefined
          ? sanitizeString(socialLinks.linkedin, 300)
          : prevLinks.linkedin || '',
      instagram:
        socialLinks.instagram !== undefined
          ? sanitizeString(socialLinks.instagram, 300)
          : prevLinks.instagram || '',
      youtube:
        socialLinks.youtube !== undefined
          ? sanitizeString(socialLinks.youtube, 300)
          : prevLinks.youtube || '',
      xUrl:
        socialLinks.xUrl !== undefined
          ? sanitizeString(socialLinks.xUrl, 300)
          : prevLinks.xUrl || '',
    };
  }

  return fields;
};

// @desc    Get all Organizations/Clubs owned by current user (Auto-unlocks any older pending/unpaid pages)
// @route   GET /api/v1/organizations/me
exports.getMyOrganizations = async (req, res, next) => {
  try {
    const orgs = await Organization.find({ owner: req.user.id })
      .sort({ createdAt: -1 })
      .populate('owner', 'name slug');

    const pendingOrUnpaidIds = orgs
      .filter((o) =>
        ['pending', 'interview_scheduled', 'approved_unpaid'].includes(o.status)
      )
      .map((o) => o._id);

    if (pendingOrUnpaidIds.length > 0) {
      const now = new Date();
      await Organization.updateMany(
        { _id: { $in: pendingOrUnpaidIds } },
        {
          $set: {
            status: 'approved',
            'feeStatus.isPaid': true,
            'feeStatus.waivedByAdmin': true,
            'feeStatus.paidAt': now,
          },
        }
      );
      orgs.forEach((o) => {
        if (['pending', 'interview_scheduled', 'approved_unpaid'].includes(o.status)) {
          o.status = 'approved';
          o.feeStatus = {
            ...o.feeStatus,
            isPaid: true,
            waivedByAdmin: true,
            paidAt: now,
          };
        }
      });
    }

    res.status(200).json({
      success: true,
      count: orgs.length,
      data: orgs,
    });
  } catch (error) {
    next(error);
  }
};

// @desc    Create Full Organization, Brand, or Student Club Page in One Step (Instant Live — Free)
// @route   POST /api/v1/organizations/apply
exports.applyForOrganization = async (req, res, next) => {
  try {
    const body = req.body || {};
    const safeOrgType = ALLOWED_ORG_TYPES.has(body.orgType)
      ? body.orgType
      : body.isStudentClub
      ? 'College Club'
      : 'Startup';

    const cleanName = sanitizeString(body.name, 100);
    const cleanCategory = sanitizeString(body.category, 80);
    const cleanCity = sanitizeString(body.city, 80);
    const cleanAbout = sanitizeString(body.about || body.pitch || '', 1500);

    if (!cleanName || !safeOrgType || !cleanCategory || !cleanCity || !cleanAbout) {
      return res.status(400).json({
        success: false,
        error: 'Please fill in Name, Type, Domain, City, and About Us.',
      });
    }

    const currentUser = await User.findById(req.user.id).select('name email phoneNumber');
    const now = new Date();

    const defaultTheme =
      safeOrgType === 'Cafe / Restaurant'
        ? 'espresso'
        : safeOrgType === 'Store / Brand'
        ? 'amber'
        : safeOrgType === 'Studio / Agency'
        ? 'purple'
        : 'blue';

    const contentFields = buildOrgContentFields({
      ...body,
      name: cleanName,
      orgType: safeOrgType,
      category: cleanCategory,
      city: cleanCity,
      about: cleanAbout,
      coverTheme: ALLOWED_COVER_THEMES.has(body.coverTheme)
        ? body.coverTheme
        : defaultTheme,
    });

    const verificationBlock = {
      contactName: sanitizeString(body.contactName || currentUser?.name || '', 80),
      contactPhone: sanitizeString(body.contactPhone || currentUser?.phoneNumber || '', 15),
      proofUrl: sanitizeString(body.proofUrl || body.socialLinks?.website || '', 300),
      pitch: cleanAbout.slice(0, 1000),
      preferredInterviewTime: 'Not Required',
      submittedAt: now,
      reviewedAt: now,
    };

    let orgDoc;

    if (body.orgId && mongoose.Types.ObjectId.isValid(body.orgId)) {
      const existing = await Organization.findOne({ _id: body.orgId, owner: req.user.id });
      if (!existing) {
        return res.status(404).json({ success: false, error: 'Organization not found.' });
      }

      orgDoc = await Organization.findByIdAndUpdate(
        existing._id,
        {
          $set: {
            ...contentFields,
            status: 'approved',
            verification: verificationBlock,
            'feeStatus.isPaid': true,
            'feeStatus.waivedByAdmin': true,
            'feeStatus.paidAt': existing.feeStatus?.paidAt || now,
          },
        },
        { new: true }
      ).populate('owner', 'name slug');
    } else {
      const ownedCount = await Organization.countDocuments({ owner: req.user.id });
      if (ownedCount >= 5) {
        return res.status(400).json({
          success: false,
          error: 'You can create up to 5 organization/club pages per account.',
        });
      }

      const slug = await generateUniqueOrgSlug(cleanName);
      const created = await Organization.create({
        owner: req.user.id,
        slug,
        ...contentFields,
        status: 'approved',
        verification: verificationBlock,
        feeStatus: {
          isPaid: true,
          amountPaid: 0,
          waivedByAdmin: true,
          paidAt: now,
        },
      });
      orgDoc = await Organization.findById(created._id).populate('owner', 'name slug');
    }

    return res.status(200).json({
      success: true,
      message: `${cleanName} is now live on your profile!`,
      data: orgDoc,
    });
  } catch (error) {
    next(error);
  }
};

// @desc    Admin Review Endpoint (Kept for backward route compatibility)
// @route   PUT /api/v1/organizations/:id/review
exports.reviewOrganization = async (req, res, next) => {
  try {
    const { id } = req.params;
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ success: false, error: 'Invalid organization ID.' });
    }

    const { status, adminNotes, interviewScheduledAt, interviewLink } = req.body || {};
    if (
      !['pending', 'interview_scheduled', 'approved', 'rejected'].includes(status)
    ) {
      return res.status(400).json({ success: false, error: 'Invalid status.' });
    }

    const existing = await Organization.findById(id).populate('owner', 'name email');
    if (!existing) {
      return res.status(404).json({ success: false, error: 'Organization not found.' });
    }

    const updateFields = {
      status,
      'verification.reviewedAt': new Date(),
    };

    if (status === 'approved') {
      updateFields['feeStatus.isPaid'] = true;
      updateFields['feeStatus.waivedByAdmin'] = true;
      if (!existing.feeStatus?.paidAt) {
        updateFields['feeStatus.paidAt'] = new Date();
      }
    }

    if (typeof adminNotes === 'string') {
      updateFields['verification.adminNotes'] = adminNotes.trim().slice(0, 500);
    }
    if (typeof interviewScheduledAt === 'string') {
      updateFields['verification.interviewScheduledAt'] = interviewScheduledAt
        .trim()
        .slice(0, 120);
    }
    if (typeof interviewLink === 'string') {
      updateFields['verification.interviewLink'] = interviewLink.trim().slice(0, 300);
    }

    const updated = await Organization.findByIdAndUpdate(
      id,
      { $set: updateFields },
      { new: true }
    ).populate('owner', 'name email slug');

    try {
      const ownerId = String(existing.owner?._id || existing.owner);
      const ownerEmail = existing.owner?.email;
      const ownerName = existing.owner?.name || 'Admin';

      if (status === 'approved') {
        await Promise.all([
          sendPushNotification(
            ownerId,
            `${updated.name} Is Now Live!`,
            'Your organization page is live on YB Connect.'
          ),
          ownerEmail &&
            sendEmail({
              email: ownerEmail,
              subject: `${updated.name} Is Now Live on YB Connect`,
              message: `Hi ${ownerName},\n\n"${updated.name}" is now live on YB Connect!\n\nWarm regards,\nYB Connect Team`,
            }),
        ]);
      }
    } catch (notifyErr) {
      console.error('Org review notification warning:', notifyErr.message);
    }

    return res.status(200).json({
      success: true,
      message: `Organization status updated to "${status}".`,
      data: updated,
    });
  } catch (error) {
    next(error);
  }
};

// Free instant unlock fallback for any legacy route callers
exports.createOrgActivationOrder = async (req, res, next) => {
  try {
    const org = await Organization.findOneAndUpdate(
      { _id: req.params.id, owner: req.user.id },
      {
        $set: {
          status: 'approved',
          'feeStatus.isPaid': true,
          'feeStatus.waivedByAdmin': true,
          'feeStatus.paidAt': new Date(),
        },
      },
      { new: true }
    );
    if (!org) return res.status(404).json({ success: false, error: 'Organization not found.' });
    return res.status(200).json({ success: true, freeUnlocked: true, data: org });
  } catch (error) {
    next(error);
  }
};

exports.verifyOrgActivationPayment = exports.createOrgActivationOrder;

// @desc    Update Organization / Club Page Details (Adaptive Fields + Cloudinary Cleanup)
// @route   PUT /api/v1/organizations/:id
exports.updateOrganization = async (req, res, next) => {
  try {
    const { id } = req.params;
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ success: false, error: 'Invalid organization ID.' });
    }

    const existing = await Organization.findOne({ _id: id, owner: req.user.id });
    if (!existing) {
      return res.status(404).json({ success: false, error: 'Organization not found.' });
    }

    const update = buildOrgContentFields(req.body || {}, existing);

    if (existing.status !== 'approved') {
      update.status = 'approved';
      update['feeStatus.isPaid'] = true;
      update['feeStatus.waivedByAdmin'] = true;
      update['feeStatus.paidAt'] = existing.feeStatus?.paidAt || new Date();
    }

    const updated = await Organization.findByIdAndUpdate(
      existing._id,
      { $set: update },
      { new: true }
    ).populate('owner', 'name slug');

    const cleanupPublicIds = [];

    if (update.logoUrl !== undefined && existing.logoUrl) {
      const oldPub = extractCloudinaryPublicId(existing.logoUrl);
      const newPub = extractCloudinaryPublicId(update.logoUrl);
      if (oldPub && oldPub !== newPub) cleanupPublicIds.push(oldPub);
    }
    if (update.coverImageUrl !== undefined && existing.coverImageUrl) {
      const oldPub = extractCloudinaryPublicId(existing.coverImageUrl);
      const newPub = extractCloudinaryPublicId(update.coverImageUrl);
      if (oldPub && oldPub !== newPub) cleanupPublicIds.push(oldPub);
    }
    if (update.promoBanner?.imageUrl !== undefined && existing.promoBanner?.imageUrl) {
      const oldPub = extractCloudinaryPublicId(existing.promoBanner.imageUrl);
      const newPub = extractCloudinaryPublicId(update.promoBanner.imageUrl);
      if (oldPub && oldPub !== newPub) cleanupPublicIds.push(oldPub);
    }
    if (Array.isArray(update.showcase) && Array.isArray(existing.showcase)) {
      const newPubs = new Set(
        update.showcase.map((s) => extractCloudinaryPublicId(s.imageUrl)).filter(Boolean)
      );
      existing.showcase.forEach((s) => {
        const p = extractCloudinaryPublicId(s.imageUrl);
        if (p && !newPubs.has(p)) cleanupPublicIds.push(p);
      });
    }
    if (Array.isArray(update.catalogItems) && Array.isArray(existing.catalogItems)) {
      const newPubs = new Set(
        update.catalogItems.map((c) => extractCloudinaryPublicId(c.imageUrl)).filter(Boolean)
      );
      existing.catalogItems.forEach((c) => {
        const p = extractCloudinaryPublicId(c.imageUrl);
        if (p && !newPubs.has(p)) cleanupPublicIds.push(p);
      });
    }

    if (cleanupPublicIds.length > 0) {
      await Promise.all([...new Set(cleanupPublicIds)].map((p) => destroyCloudinaryAsset(p)));
    }

    return res.status(200).json({
      success: true,
      data: updated,
    });
  } catch (error) {
    next(error);
  }
};

// @desc    Delete an Organization owned by current user
// @route   DELETE /api/v1/organizations/:id
exports.deleteOrganization = async (req, res, next) => {
  try {
    const { id } = req.params;
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ success: false, error: 'Invalid organization ID.' });
    }

    const org = await Organization.findOneAndDelete({ _id: id, owner: req.user.id });
    if (!org) {
      return res.status(404).json({ success: false, error: 'Organization not found.' });
    }

    const assetsToDestroy = [
      extractCloudinaryPublicId(org.logoUrl),
      extractCloudinaryPublicId(org.coverImageUrl),
      extractCloudinaryPublicId(org.promoBanner?.imageUrl),
      ...(org.showcase || []).map((s) => extractCloudinaryPublicId(s.imageUrl)),
      ...(org.catalogItems || []).map((c) => extractCloudinaryPublicId(c.imageUrl)),
    ].filter(Boolean);

    if (assetsToDestroy.length > 0) {
      await Promise.all([...new Set(assetsToDestroy)].map((pub) => destroyCloudinaryAsset(pub)));
    }

    return res.status(200).json({
      success: true,
      message: 'Organization deleted.',
    });
  } catch (error) {
    next(error);
  }
};

// @desc    Signed Cloudinary Upload Signature for Org Logo, Cover, Promo, Catalog & Showcase
// @route   GET /api/v1/organizations/upload-signature?orgId=...&type=logo|cover|promo|catalog|showcase&existingUrl=...
exports.getOrgUploadSignature = async (req, res) => {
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

    const rawOrgKey = sanitizeString(req.query.orgId, 40).replace(/[^a-zA-Z0-9_-]/g, '');
    const orgId = rawOrgKey || String(req.user.id);
    const allowedTypes = new Set(['logo', 'cover', 'promo', 'catalog', 'showcase']);
    const uploadType = allowedTypes.has(req.query.type) ? req.query.type : 'logo';
    const timestamp = Math.round(Date.now() / 1000);

    let publicId;
    let overwrite;

    if (uploadType === 'showcase' || uploadType === 'catalog') {
      const existingPubId = extractCloudinaryPublicId(req.query.existingUrl);
      const prefix = `yb_orgs/${uploadType}_${req.user.id}_${orgId}_`;
      if (existingPubId && existingPubId.startsWith(prefix)) {
        publicId = existingPubId;
        overwrite = 'true';
      } else {
        publicId = `${prefix}${timestamp}_${Math.floor(Math.random() * 1000)}`;
        overwrite = 'false';
      }
    } else {
      publicId = `yb_orgs/${uploadType}_${req.user.id}_${orgId}`;
      overwrite = 'true';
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
    console.error('Org Cloudinary Sign Error:', error);
    return res.status(500).json({
      success: false,
      error: 'Could not generate upload signature.',
    });
  }
};

// @desc    Public: Get all Live Organizations owned by a specific User
// @route   GET /api/v1/organizations/user/:userId
exports.getOrganizationsByUser = async (req, res, next) => {
  try {
    const { userId } = req.params;
    if (!mongoose.Types.ObjectId.isValid(userId)) {
      return res.status(400).json({ success: false, error: 'Invalid user ID.' });
    }

    const orgs = await Organization.find({ owner: userId, status: 'approved' })
      .select(PUBLIC_ORG_EXCLUSIONS)
      .sort({ createdAt: -1 })
      .populate('owner', 'name slug');

    return res.status(200).json({
      success: true,
      count: orgs.length,
      data: orgs,
    });
  } catch (error) {
    next(error);
  }
};

// @desc    Public: Get Single Organization Profile by ID or Slug
// @route   GET /api/v1/organizations/:idOrSlug
exports.getOrganizationPublic = async (req, res, next) => {
  try {
    const raw = sanitizeString(req.params.idOrSlug, 100);
    if (!raw) {
      return res.status(400).json({ success: false, error: 'Invalid identifier.' });
    }

    const query = mongoose.Types.ObjectId.isValid(raw)
      ? { _id: raw }
      : { slug: raw.toLowerCase() };

    const org = await Organization.findOne(query)
      .select(PUBLIC_ORG_EXCLUSIONS)
      .populate('owner', 'name slug');

    if (!org) {
      return res.status(404).json({ success: false, error: 'Organization page not found.' });
    }

    const isOwner = req.user && String(org.owner?._id || org.owner) === String(req.user.id);
    if (org.status !== 'approved' && !isOwner) {
      return res.status(404).json({ success: false, error: 'Organization page not found.' });
    }

    return res.status(200).json({
      success: true,
      data: org,
    });
  } catch (error) {
    next(error);
  }
};

// @desc    Public: Browse & Search All Live Companies, Startups, Clubs & Communities
// @route   GET /api/v1/organizations?page=1&limit=20&type=...&q=...
exports.getAllOrganizations = async (req, res, next) => {
  try {
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = Math.min(30, Math.max(1, parseInt(req.query.limit, 10) || 20));
    const skip = (page - 1) * limit;

    const query = { status: 'approved' };
    const typeFilter = typeof req.query.type === 'string' ? req.query.type.trim() : '';
    const q = typeof req.query.q === 'string' ? req.query.q.trim().slice(0, 80) : '';

    if (typeFilter && typeFilter !== 'All' && ALLOWED_ORG_TYPES.has(typeFilter)) {
      query.orgType = typeFilter;
    }

    if (q) {
      const safeRegex = new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
      query.$or = [
        { name: safeRegex },
        { tagline: safeRegex },
        { category: safeRegex },
        { city: safeRegex },
        { orgType: safeRegex },
        { about: safeRegex },
      ];
    }

    const orgs = await Organization.find(query)
      .select(PUBLIC_ORG_EXCLUSIONS)
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(limit)
      .populate('owner', 'name slug');

    return res.status(200).json({
      success: true,
      count: orgs.length,
      data: orgs,
    });
  } catch (error) {
    next(error);
  }
};