// backend/src/routes/profileRoutes.js
const express = require('express');
const jwt = require('jsonwebtoken');
const {
  getCurrentUserProfile,
  upsertProfile,
  getProfileByUserId,
  getProfileBySlug,
  toggleLiveStatus,
  getProfileByAnyId,
  getStudentTalent,
  updateProfileImage,
  getUploadSignature,
  submitSupportTicket,
  getExpertSlots,
  submitMentorApplication,
  reviewMentorApplication,
  createMentorActivationOrder,
  verifyMentorActivationPayment,
} = require('../controllers/profileController');

const { protect, adminOnly } = require('../middlewares/authMiddleware');

const router = express.Router();

// Populates req.user when a valid Bearer token is sent, without blocking public callers
const optionalAuth = (req, res, next) => {
  const authHeader = req.headers.authorization || '';
  if (authHeader.startsWith('Bearer ')) {
    const token = authHeader.slice(7).trim();
    try {
      const decoded = jwt.verify(token, process.env.JWT_SECRET, {
        algorithms: ['HS256'],
      });
      const uid = decoded?.id || decoded?._id || decoded?.userId;
      if (uid) {
        req.user = { id: String(uid), _id: String(uid) };
      }
    } catch (e) {
      // Ignore expired/invalid token and continue as public viewer
    }
  }
  next();
};

router.get('/talent', getStudentTalent);

router
  .route('/me')
  .get(protect, getCurrentUserProfile)
  .post(protect, upsertProfile);

// Mentor Verification, Interview & Lifetime One-Time Activation Routes
router.post('/mentor-application', protect, submitMentorApplication);
router.put('/mentor-application/:userId/review', protect, adminOnly, reviewMentorApplication);
router.post('/mentor-activation/create-order', protect, createMentorActivationOrder);
router.post('/mentor-activation/verify', protect, verifyMentorActivationPayment);

// Live Presence, Signed Cloudinary Uploads & Support
router.put('/live-status', protect, toggleLiveStatus);
router.get('/upload-signature', protect, getUploadSignature);
router.patch('/image', protect, updateProfileImage);
router.post('/support-ticket', protect, submitSupportTicket);

router.get('/user/:id/slots', optionalAuth, getExpertSlots);
router.route('/user/:userId').get(protect, getProfileByUserId);
router.get('/slug/:slug', getProfileBySlug);
router.get('/any/:id', protect, getProfileByAnyId);

module.exports = router;