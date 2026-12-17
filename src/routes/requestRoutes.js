// backend/src/routes/requestRoutes.js
const express = require('express');
const router = express.Router();
const {
  createCallRequest,
  createInstantHold,
  getRequests,
  updateRequestStatus,
  submitReview,
  deleteReview,
  getExpertReviews,
  sendNudge,
  proposeReschedule,
  respondToReschedule,
  createQuickQuestion,
  replyToQuickQuestion,
} = require('../controllers/requestController');
const { protect } = require('../middlewares/authMiddleware');


// Publicly readable mentor reviews (works for both app & ybconnect.in/u/slug)
router.get('/expert/:expertId/reviews', getExpertReviews);

// All booking, reschedule & quick-question actions require authentication
router.use(protect);

// Bookings & Instant-Hold (Approval-First or Auto-Accept)
router.route('/').post(createCallRequest).get(getRequests);
router.post('/instant-hold', createInstantHold);
router.put('/:id/status', updateRequestStatus);

// Quick Question / Resume Check (₹49–₹999 Async Q&A)
router.post('/quick-question', createQuickQuestion);
router.post('/:id/quick-reply', replyToQuickQuestion);

// Mentor Reschedule & Learner Response
router.post('/:id/reschedule', proposeReschedule);
router.put('/:id/reschedule/respond', respondToReschedule);

// Reviews & Call Reminders
router.post('/:id/review', submitReview);
router.delete('/:id/review', deleteReview);
router.post('/:id/nudge', sendNudge);

module.exports = router;