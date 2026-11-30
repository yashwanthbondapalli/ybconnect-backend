// backend/src/routes/configRoutes.js
const express = require('express');
const router = express.Router();
const PlatformConfig = require('../models/PlatformConfig');
const { protect, adminOnly } = require('../middlewares/authMiddleware');

// GET /api/v1/config/version
// Tells the mobile app what the latest Play Store version is
router.get('/version', (req, res) => {
  res.status(200).json({
    success: true,
    latestVersion: '1.0.20',
    forceUpdate: false,
  });
});

// GET /api/v1/config/fees
// Live one-time lifetime verification fees pulled directly from MongoDB
router.get('/fees', async (req, res, next) => {
  try {
    const config = await PlatformConfig.getLiveConfig();
    res.status(200).json({
      success: true,
      data: config,
    });
  } catch (error) {
    next(error);
  }
});

// PUT /api/v1/config/fees (Admin Only — or edit directly in MongoDB Atlas)
router.put('/fees', protect, adminOnly, async (req, res, next) => {
  try {
    const { mentorVerificationFee, orgVerificationFee } = req.body;
    const update = {};

    if (mentorVerificationFee !== undefined) {
      const val = Math.round(Number(mentorVerificationFee));
      if (isNaN(val) || val < 0) {
        return res
          .status(400)
          .json({ success: false, error: 'mentorVerificationFee must be 0 or higher.' });
      }
      update.mentorVerificationFee = val;
    }

    if (orgVerificationFee !== undefined) {
      const val = Math.round(Number(orgVerificationFee));
      if (isNaN(val) || val < 0) {
        return res
          .status(400)
          .json({ success: false, error: 'orgVerificationFee must be 0 or higher.' });
      }
      update.orgVerificationFee = val;
    }

    const updated = await PlatformConfig.findOneAndUpdate(
      { key: 'global' },
      { $set: update, $setOnInsert: { key: 'global', currency: 'INR' } },
      { new: true, upsert: true }
    );

    res.status(200).json({
      success: true,
      data: {
        mentorVerificationFee: updated.mentorVerificationFee,
        orgVerificationFee: updated.orgVerificationFee,
        currency: updated.currency || 'INR',
      },
    });
  } catch (error) {
    next(error);
  }
});

module.exports = router;