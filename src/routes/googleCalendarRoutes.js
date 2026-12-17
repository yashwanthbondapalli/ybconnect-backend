// backend/src/routes/googleCalendarRoutes.js
const express = require('express');
const {
  getAuthUrl,
  handleOAuthCallback,
  getStatus,
  disconnectCalendar,
} = require('../controllers/googleCalendarController');
const { protect } = require('../middlewares/authMiddleware');

const router = express.Router();

router.get('/auth-url', protect, getAuthUrl);
router.get('/callback', handleOAuthCallback);
router.get('/status', protect, getStatus);
router.delete('/disconnect', protect, disconnectCalendar);

module.exports = router;