// backend/src/controllers/expertController.js
const mongoose = require('mongoose');
const Profile = require('../models/Profile');
const User = require('../models/User');
const CallRequest = require('../models/CallRequest');

// Strictly exclude sensitive/private fields at the MongoDB projection level
const PUBLIC_PROFILE_PROJECTION = {
  accountNumber: 0,
  ifscCode: 0,
  razorpayAccountId: 0,
  phoneNumber: 0,
  zoomCredentials: 0,
  mentorApplication: 0,
};

// Matches the 90-second frontend heartbeat: force-killed apps auto-expire within 3 minutes
const LIVE_WINDOW_MS = 3 * 60 * 1000;

const EMPTY_BREAKDOWN = { 5: 0, 4: 0, 3: 0, 2: 0, 1: 0 };

const fetchReviewStatsMap = async (userIds) => {
  const objectUserIds = userIds
    .filter((id) => mongoose.Types.ObjectId.isValid(String(id)))
    .map((id) => new mongoose.Types.ObjectId(String(id)));

  if (objectUserIds.length === 0) return new Map();

  try {
    const reviewStats = await CallRequest.collection
      .aggregate([
        {
          $match: {
            recipient: { $in: objectUserIds },
            $or: [
              { 'review.rating': { $gt: 0 } },
              { 'zoomMeeting.review.rating': { $gt: 0 } },
            ],
          },
        },
        {
          $project: {
            recipient: 1,
            resolvedRating: {
              $ifNull: ['$review.rating', '$zoomMeeting.review.rating'],
            },
          },
        },
        {
          $group: {
            _id: '$recipient',
            averageRating: { $avg: '$resolvedRating' },
            totalReviews: { $sum: 1 },
            star5: {
              $sum: { $cond: [{ $gte: ['$resolvedRating', 4.5] }, 1, 0] },
            },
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

    return new Map(
      reviewStats.map((r) => {
        const roundedAvg = Number((Number(r.averageRating) || 0).toFixed(1));
        return [
          String(r._id),
          {
            averageRating: roundedAvg,
            rating: roundedAvg,
            totalReviews: Number(r.totalReviews) || 0,
            ratingBreakdown: {
              5: Number(r.star5) || 0,
              4: Number(r.star4) || 0,
              3: Number(r.star3) || 0,
              2: Number(r.star2) || 0,
              1: Number(r.star1) || 0,
            },
          },
        ];
      })
    );
  } catch (err) {
    console.error('⚠️ Review stats aggregation warning:', err.message);
    return new Map();
  }
};

const attachPublicUsers = async (rawProfiles) => {
  if (!Array.isArray(rawProfiles) || rawProfiles.length === 0) return [];

  const userIds = rawProfiles.map((p) => p.user).filter(Boolean);

  const [activeUsers, reviewMap] = await Promise.all([
    User.collection
      .find(
        {
          _id: { $in: userIds },
          isDeleted: { $ne: true },
          accountStatus: { $nin: ['deleted', 'suspended'] },
        },
        {
          projection: { _id: 1, name: 1, slug: 1, isDeleted: 1 },
        }
      )
      .toArray(),
    fetchReviewStatsMap(userIds),
  ]);

  const userMap = new Map(activeUsers.map((u) => [String(u._id), u]));
  const nowMs = Date.now();

  return rawProfiles
    .map((p) => {
      const lastActiveMs = p.lastActiveAt ? new Date(p.lastActiveAt).getTime() : 0;
      const isActuallyLive = Boolean(
        p.isLive && lastActiveMs > 0 && nowMs - lastActiveMs <= LIVE_WINDOW_MS
      );

      const reviewStats = reviewMap.get(String(p.user)) || {
        averageRating: 0,
        rating: 0,
        totalReviews: 0,
        ratingBreakdown: { ...EMPTY_BREAKDOWN },
      };

      return {
        ...p,
        ...reviewStats,
        isLive: isActuallyLive,
        liveConnectionStatus: isActuallyLive
          ? p.liveConnectionStatus || 'available'
          : 'offline',
        user: userMap.get(String(p.user)) || null,
      };
    })
    .filter((p) => p.user !== null);
};

exports.getExperts = async (req, res) => {
  try {
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = Math.min(50, Math.max(1, parseInt(req.query.limit, 10) || 40));
    const skip = (page - 1) * limit;

    const currentUserId = req.user ? req.user._id || req.user.id : null;
    const query = { role: 'expert' };

    if (currentUserId && mongoose.Types.ObjectId.isValid(String(currentUserId))) {
      query.user = { $ne: new mongoose.Types.ObjectId(String(currentUserId)) };
    }

    const rawProfiles = await Profile.collection
      .find(query, { projection: PUBLIC_PROFILE_PROJECTION })
      .sort({ isLive: -1, lastActiveAt: -1, createdAt: -1 })
      .skip(skip)
      .limit(limit + 1)
      .toArray();

    const hasMore = rawProfiles.length > limit;
    const pageSlice = hasMore ? rawProfiles.slice(0, limit) : rawProfiles;
    const profiles = await attachPublicUsers(pageSlice);

    res.status(200).json({
      success: true,
      hasMore,
      page,
      data: profiles,
    });
  } catch (error) {
    console.error('❌ ERROR in getExperts:', error);
    res.status(500).json({ success: false, error: 'Failed to load mentors.' });
  }
};

exports.getLiveExperts = async (req, res) => {
  try {
    const currentUserId = req.user ? req.user._id || req.user.id : null;
    const cutoffDate = new Date(Date.now() - LIVE_WINDOW_MS);

    const query = {
      role: 'expert',
      isLive: true,
      lastActiveAt: { $gte: cutoffDate },
    };

    if (currentUserId && mongoose.Types.ObjectId.isValid(String(currentUserId))) {
      query.user = { $ne: new mongoose.Types.ObjectId(String(currentUserId)) };
    }

    const rawProfiles = await Profile.collection
      .find(query, { projection: PUBLIC_PROFILE_PROJECTION })
      .sort({ lastActiveAt: -1 })
      .limit(60)
      .toArray();

    const profiles = await attachPublicUsers(rawProfiles);

    res.status(200).json({ success: true, data: profiles });
  } catch (error) {
    console.error('❌ ERROR in getLiveExperts:', error);
    res.status(500).json({ success: false, error: 'Failed to load live mentors.' });
  }
};