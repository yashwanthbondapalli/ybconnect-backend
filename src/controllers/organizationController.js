// backend/src/controllers/organizationController.js
const mongoose = require('mongoose');
const crypto = require('crypto');
const Razorpay = require('razorpay');
const cloudinary = require('cloudinary').v2;
const Organization = require('../models/Organization');
const PlatformConfig = require('../models/PlatformConfig');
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
  while (await Organization.exists({ slug: candidate })) {
    candidate = `${base}-${counter}`;
    counter++;
  }
  return candidate;
};

// @desc    Get all Organizations/Clubs owned by current user (Auto-unlocks if DB fee === 0)
// @route   GET /api/v1/organizations/me
exports.getMyOrganizations = async (req, res, next) => {
  try {
    const { orgVerificationFee } = await PlatformConfig.getLiveConfig();
    const orgs = await Organization.find({ owner: req.user.id })
      .sort({ createdAt: -1 })
      .populate('owner', 'name slug');

    if (orgVerificationFee <= 0) {
      const toUnlockIds = orgs
        .filter((o) => o.status === 'approved_unpaid')
        .map((o) => o._id);

      if (toUnlockIds.length > 0) {
        const now = new Date();
        await Organization.updateMany(
          { _id: { $in: toUnlockIds } },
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
          if (o.status === 'approved_unpaid') {
            o.status = 'approved';
            o.feeStatus = { ...o.feeStatus, isPaid: true, waivedByAdmin: true, paidAt: now };
          }
        });
      }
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

// @desc    Apply to Create a Verified Organization / Company / Cafe / Club / Community Page
// @route   POST /api/v1/organizations/apply
exports.applyForOrganization = async (req, res, next) => {
  try {
    const {
      orgId,
      name,
      orgType,
      category,
      city,
      contactName,
      contactPhone,
      proofUrl,
      preferredInterviewTime,
      pitch,
    } = req.body || {};

    const safeOrgType = ALLOWED_ORG_TYPES.has(orgType) ? orgType : '';

    if (
      !sanitizeString(name, 100) ||
      !safeOrgType ||
      !sanitizeString(category, 80) ||
      !sanitizeString(city, 80) ||
      !sanitizeString(contactPhone, 15) ||
      !sanitizeString(proofUrl, 300) ||
      !sanitizeString(pitch, 1000)
    ) {
      return res.status(400).json({
        success: false,
        error:
          'Please fill in Name, Type, Domain, City, Phone, Proof Link, and a short description.',
      });
    }

    const currentUser = await User.findById(req.user.id).select('name email');
    const cleanName = sanitizeString(name, 100);
    const cleanContactName = sanitizeString(contactName || currentUser?.name || '', 80);

    const verificationBlock = {
      contactName: cleanContactName,
      contactPhone: sanitizeString(contactPhone, 15),
      proofUrl: sanitizeString(proofUrl, 300),
      pitch: sanitizeString(pitch, 1000),
      preferredInterviewTime:
        sanitizeString(preferredInterviewTime, 120) || 'Flexible (IST)',
      submittedAt: new Date(),
    };

    const defaultTheme =
      safeOrgType === 'Cafe / Restaurant'
        ? 'espresso'
        : safeOrgType === 'Store / Brand'
        ? 'amber'
        : safeOrgType === 'Studio / Agency'
        ? 'purple'
        : 'blue';

    let orgDoc;

    if (orgId && mongoose.Types.ObjectId.isValid(orgId)) {
      const existing = await Organization.findOne({ _id: orgId, owner: req.user.id });
      if (!existing) {
        return res.status(404).json({ success: false, error: 'Organization not found.' });
      }
      if (['approved', 'approved_unpaid'].includes(existing.status)) {
        return res.status(400).json({
          success: false,
          error: 'This organization is already approved.',
        });
      }

      existing.name = cleanName;
      existing.orgType = safeOrgType;
      existing.category = sanitizeString(category, 80);
      existing.city = sanitizeString(city, 80);
      existing.status = 'pending';
      existing.verification = verificationBlock;
      orgDoc = await existing.save();
    } else {
      const ownedCount = await Organization.countDocuments({ owner: req.user.id });
      if (ownedCount >= 5) {
        return res.status(400).json({
          success: false,
          error: 'You can create up to 5 organization/club pages per account.',
        });
      }

      const slug = await generateUniqueOrgSlug(cleanName);
      orgDoc = await Organization.create({
        owner: req.user.id,
        slug,
        name: cleanName,
        orgType: safeOrgType,
        category: sanitizeString(category, 80),
        city: sanitizeString(city, 80),
        coverTheme: defaultTheme,
        status: 'pending',
        verification: verificationBlock,
        socialLinks: {
          website: verificationBlock.proofUrl.includes('linkedin.com')
            ? ''
            : verificationBlock.proofUrl,
          linkedin: verificationBlock.proofUrl.includes('linkedin.com')
            ? verificationBlock.proofUrl
            : '',
        },
      });
    }

    try {
      const adminEmail =
        process.env.ADMIN_EMAIL || process.env.EMAIL_USER || 'ybconnect10@gmail.com';
      await Promise.all([
        currentUser?.email &&
          sendEmail({
            email: currentUser.email,
            subject: `🏢 Organization Verification Received: ${cleanName}`,
            message: `Hi ${cleanContactName},\n\nWe received your verification request for "${cleanName}" (${safeOrgType}) on YB Connect!\n\nOur team will review your proof link and connect with you shortly.\n\nWarm regards,\nYB Connect Team`,
          }),
        sendEmail({
          email: adminEmail,
          subject: `🏢 New Org / Brand Verification: ${cleanName} (${safeOrgType})`,
          message: `New Organization Page Application!\n\n- Org ID: ${orgDoc._id}\n- Name: ${cleanName}\n- Type: ${safeOrgType}\n- Domain: ${orgDoc.category}\n- City: ${orgDoc.city}\n- Owner: ${cleanContactName} (${currentUser?.email})\n- Phone: ${verificationBlock.contactPhone}\n- Proof URL: ${verificationBlock.proofUrl}\n- Preferred Call Window: ${verificationBlock.preferredInterviewTime}\n- Pitch: ${verificationBlock.pitch}`,
        }),
      ]);
    } catch (emailErr) {
      console.error('Org application email warning:', emailErr.message);
    }

    return res.status(200).json({
      success: true,
      message: 'Organization verification submitted! Our team will review it shortly.',
      data: orgDoc,
    });
  } catch (error) {
    next(error);
  }
};

// @desc    Admin Review Endpoint for Organization / Cafe / Club / Community
// @route   PUT /api/v1/organizations/:id/review
exports.reviewOrganization = async (req, res, next) => {
  try {
    const { id } = req.params;
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ success: false, error: 'Invalid organization ID.' });
    }

    const { status, adminNotes, interviewScheduledAt, interviewLink, waiveFee } =
      req.body || {};
    if (
      !['pending', 'interview_scheduled', 'approved_unpaid', 'approved', 'rejected'].includes(
        status
      )
    ) {
      return res.status(400).json({ success: false, error: 'Invalid status.' });
    }

    const existing = await Organization.findById(id).populate('owner', 'name email');
    if (!existing) {
      return res.status(404).json({ success: false, error: 'Organization not found.' });
    }

    const { orgVerificationFee } = await PlatformConfig.getLiveConfig();
    let finalStatus = status;

    const updateFields = {
      'verification.reviewedAt': new Date(),
    };

    if (status === 'approved') {
      const isFreeOrPaid =
        Boolean(waiveFee) ||
        orgVerificationFee <= 0 ||
        Boolean(existing.feeStatus?.isPaid);

      if (isFreeOrPaid) {
        finalStatus = 'approved';
        updateFields['feeStatus.isPaid'] = true;
        updateFields['feeStatus.waivedByAdmin'] = Boolean(waiveFee) || orgVerificationFee <= 0;
        if (!existing.feeStatus?.paidAt) {
          updateFields['feeStatus.paidAt'] = new Date();
        }
      } else {
        finalStatus = 'approved_unpaid';
      }
    }

    updateFields.status = finalStatus;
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

      if (finalStatus === 'approved_unpaid') {
        await Promise.all([
          sendPushNotification(
            ownerId,
            `🎉 ${updated.name} Approved!`,
            `Complete the one-time ₹${orgVerificationFee} lifetime activation to publish your page.`
          ),
          ownerEmail &&
            sendEmail({
              email: ownerEmail,
              subject: `🎉 ${updated.name} Approved! Activate Your Page on YB Connect`,
              message: `Hi ${ownerName},\n\n"${updated.name}" passed verification on YB Connect!\n\nOpen Edit Profile -> Org / Club tab to complete the one-time ₹${orgVerificationFee} lifetime activation (no renewal fees ever) and publish your page.\n\nWarm regards,\nYB Connect Team`,
            }),
        ]);
      } else if (finalStatus === 'approved') {
        await Promise.all([
          sendPushNotification(
            ownerId,
            `🎉 ${updated.name} Is Now Unlocked!`,
            'Your organization page is verified and ready to publish on YB Connect.'
          ),
          ownerEmail &&
            sendEmail({
              email: ownerEmail,
              subject: `🎉 ${updated.name} Is Now Unlocked on YB Connect`,
              message: `Hi ${ownerName},\n\n"${updated.name}" is now verified and unlocked for life on YB Connect! Open Edit Profile -> Org / Club to customize your page.\n\nWarm regards,\nYB Connect Team`,
            }),
        ]);
      } else if (finalStatus === 'rejected') {
        await sendPushNotification(
          ownerId,
          `Update on ${updated.name}`,
          'Please check the Org / Club tab for verification feedback.'
        );
      }
    } catch (notifyErr) {
      console.error('Org review notification warning:', notifyErr.message);
    }

    return res.status(200).json({
      success: true,
      message: `Organization status updated to "${finalStatus}".`,
      data: updated,
    });
  } catch (error) {
    next(error);
  }
};

// @desc    Create One-Time Razorpay Order for Approved Organization Lifetime Unlock
// @route   POST /api/v1/organizations/:id/activation/create-order
exports.createOrgActivationOrder = async (req, res, next) => {
  try {
    const { id } = req.params;
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ success: false, error: 'Invalid organization ID.' });
    }

    const org = await Organization.findOne({ _id: id, owner: req.user.id });
    if (!org) {
      return res.status(404).json({ success: false, error: 'Organization not found.' });
    }

    if (org.status === 'approved') {
      return res.status(200).json({
        success: true,
        alreadyUnlocked: true,
        data: org,
      });
    }

    if (org.status !== 'approved_unpaid') {
      return res.status(400).json({
        success: false,
        error: 'Organization must be approved before activation.',
      });
    }

    const { orgVerificationFee, currency } = await PlatformConfig.getLiveConfig();

    if (orgVerificationFee <= 0) {
      org.status = 'approved';
      org.feeStatus = {
        isPaid: true,
        amountPaid: 0,
        pendingOrderId: '',
        razorpayOrderId: '',
        razorpayPaymentId: '',
        paidAt: new Date(),
        waivedByAdmin: true,
      };
      await org.save();

      return res.status(200).json({
        success: true,
        freeUnlocked: true,
        message: 'Organization page unlocked for free!',
        data: org,
      });
    }

    const razorpay = getRazorpayClient();
    const amountPaise = orgVerificationFee * 100;
    const order = await razorpay.orders.create({
      amount: amountPaise,
      currency: currency || 'INR',
      receipt: `o_act_${String(org._id).slice(-8)}_${Date.now().toString().slice(-6)}`,
      notes: {
        purpose: 'org_lifetime_activation',
        orgId: String(org._id),
        userId: String(req.user.id),
      },
    });

    await Organization.updateOne(
      { _id: org._id },
      { $set: { 'feeStatus.pendingOrderId': order.id } }
    );

    return res.status(200).json({
      success: true,
      freeUnlocked: false,
      data: {
        orderId: order.id,
        amount: orgVerificationFee,
        amountPaise,
        currency: order.currency || 'INR',
        keyId: process.env.RAZORPAY_KEY_ID,
      },
    });
  } catch (error) {
    next(error);
  }
};

// @desc    Verify One-Time Razorpay Payment & Unlock Organization Page for Life
// @route   POST /api/v1/organizations/:id/activation/verify
exports.verifyOrgActivationPayment = async (req, res, next) => {
  try {
    const { id } = req.params;
    const { razorpay_order_id, razorpay_payment_id, razorpay_signature } = req.body || {};

    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ success: false, error: 'Invalid organization ID.' });
    }
    if (!razorpay_order_id || !razorpay_payment_id || !razorpay_signature) {
      return res.status(400).json({
        success: false,
        error: 'Incomplete payment verification payload.',
      });
    }

    const org = await Organization.findOne({ _id: id, owner: req.user.id });
    if (!org) {
      return res.status(404).json({ success: false, error: 'Organization not found.' });
    }

    if (org.status === 'approved') {
      return res.status(200).json({
        success: true,
        message: 'Organization page is already unlocked.',
        data: org,
      });
    }

    if (
      !org.feeStatus?.pendingOrderId ||
      org.feeStatus.pendingOrderId !== String(razorpay_order_id)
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

    const { orgVerificationFee } = await PlatformConfig.getLiveConfig();

    const updated = await Organization.findByIdAndUpdate(
      org._id,
      {
        $set: {
          status: 'approved',
          'feeStatus.isPaid': true,
          'feeStatus.amountPaid': orgVerificationFee,
          'feeStatus.pendingOrderId': '',
          'feeStatus.razorpayOrderId': String(razorpay_order_id),
          'feeStatus.razorpayPaymentId': String(razorpay_payment_id),
          'feeStatus.paidAt': new Date(),
          'feeStatus.waivedByAdmin': false,
        },
      },
      { new: true }
    );

    return res.status(200).json({
      success: true,
      message: 'Payment verified! Your Organization page is now unlocked for life.',
      data: updated,
    });
  } catch (error) {
    next(error);
  }
};

// @desc    Update Approved Organization Page Details (Adaptive Fields + Cloudinary Cleanup)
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

    if (existing.status !== 'approved') {
      return res.status(403).json({
        success: false,
        error: 'This organization page must be verified and activated before editing.',
      });
    }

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
      whatWeDo,
      whoShouldJoin,
      highlights,
      catalogItems,
      promoBanner,
      showcase,
      contactEmail,
      joinLink,
      socialLinks,
    } = req.body || {};

    const update = {};

    if (name !== undefined && sanitizeString(name, 100)) {
      update.name = sanitizeString(name, 100);
    }
    if (orgType !== undefined && ALLOWED_ORG_TYPES.has(orgType)) {
      update.orgType = orgType;
    }
    if (heroHeadline !== undefined) update.heroHeadline = sanitizeString(heroHeadline, 60);
    if (tagline !== undefined) update.tagline = sanitizeString(tagline, 100);
    if (primaryCtaLabel !== undefined) {
      update.primaryCtaLabel = sanitizeString(primaryCtaLabel, 30);
    }
    if (category !== undefined) update.category = sanitizeString(category, 80);
    if (city !== undefined) update.city = sanitizeString(city, 80);
    if (coverTheme !== undefined && ALLOWED_COVER_THEMES.has(coverTheme)) {
      update.coverTheme = coverTheme;
    }
    if (foundedYear !== undefined) update.foundedYear = sanitizeString(foundedYear, 10);
    if (size !== undefined) update.size = sanitizeString(size, 40);
    if (operatingMode !== undefined && ['Online', 'Offline', 'Hybrid'].includes(operatingMode)) {
      update.operatingMode = operatingMode;
    }
    if (about !== undefined) update.about = sanitizeString(about, 1500);
    if (whatWeDo !== undefined) update.whatWeDo = sanitizeStringArray(whatWeDo, 12, 60);
    if (whoShouldJoin !== undefined) update.whoShouldJoin = sanitizeString(whoShouldJoin, 500);
    if (highlights !== undefined) update.highlights = sanitizeString(highlights, 1500);
    if (contactEmail !== undefined) update.contactEmail = sanitizeString(contactEmail, 120);
    if (joinLink !== undefined) update.joinLink = sanitizeString(joinLink, 300);

    // Logo & Hero Cover Photo
    if (
      typeof logoUrl === 'string' &&
      (logoUrl === 'default-org.png' || logoUrl.startsWith('https://'))
    ) {
      update.logoUrl = logoUrl.trim().slice(0, 500);
    }
    if (coverImageUrl !== undefined) {
      update.coverImageUrl = sanitizeHttpsUrl(coverImageUrl, 500);
    }

    // Floating 3-Stat Bar (Max 3)
    if (Array.isArray(keyStats)) {
      update.keyStats = keyStats
        .slice(0, 3)
        .map((st) => ({
          value: sanitizeString(st?.value, 20),
          label: sanitizeString(st?.label, 30),
          icon: sanitizeString(st?.icon, 40) || 'sparkles-outline',
        }))
        .filter((st) => st.value && st.label);
    }

    // Physical Location / Hours (Cafes, Restaurants, Stores, Studios, Offices)
    if (locationDetails && typeof locationDetails === 'object') {
      const prevLoc = existing.locationDetails || {};
      update.locationDetails = {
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

    // Dynamic Menu / Products / Courses / Events Catalog (Max 12)
    if (Array.isArray(catalogItems)) {
      update.catalogItems = catalogItems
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

    // Promo / Careers / Special Offer Banner
    if (promoBanner && typeof promoBanner === 'object') {
      const prevPromo = existing.promoBanner || {};
      update.promoBanner = {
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

    // Featured Showcase Gallery (Max 6)
    if (Array.isArray(showcase)) {
      update.showcase = showcase.slice(0, 6).map((item) => ({
        title: sanitizeString(item?.title, 80),
        description: sanitizeString(item?.description, 350),
        tag: sanitizeString(item?.tag, 30),
        imageUrl: sanitizeHttpsUrl(item?.imageUrl, 500),
        link: sanitizeString(item?.link, 300),
      }));
    }

    if (socialLinks && typeof socialLinks === 'object') {
      const prevLinks = existing.socialLinks || {};
      update.socialLinks = {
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

    const updated = await Organization.findByIdAndUpdate(
      existing._id,
      { $set: update },
      { new: true }
    ).populate('owner', 'name slug');

    // Clean up replaced/removed Cloudinary assets automatically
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

// @desc    Delete an Organization owned by current user (Cleans up ALL Cloudinary images)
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

    const orgId = sanitizeString(req.query.orgId, 40) || String(req.user.id);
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
      // Single-slot assets (logo, cover, promo) always overwrite in-place to save Cloudinary storage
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

// @desc    Public: Get all Verified Organizations owned by a specific User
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