// backend/src/modules/resume-reviewer/routes/reviewer.routes.js
const express = require('express');
const multer = require('multer');
const jwt = require('jsonwebtoken');
const { analyzeResume } = require('../controllers/reviewer.controller');

const router = express.Router();

// Attaches req.user when a valid Bearer token is present, without blocking any app user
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
      // Allow ATS scan even if token is expired or missing
    }
  }
  next();
};

// Configure Multer for Memory Storage (No disk I/O bottlenecks)
const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: 5 * 1024 * 1024, // 5MB hard limit for safety
  },
  fileFilter: (req, file, cb) => {
    // Strict validation: Only accept PDFs and Word Docs
    if (
      file.mimetype === 'application/pdf' ||
      file.mimetype ===
        'application/vnd.openxmlformats-officedocument.wordprocessingml.document' ||
      file.mimetype === 'application/msword'
    ) {
      cb(null, true);
    } else {
      cb(new Error('Invalid file type. Only PDF and DOCX are allowed.'));
    }
  },
});

// The single endpoint for the mobile app
// POST /api/v1/resume-reviewer/analyze
router.post(
  '/analyze',
  optionalAuth,
  upload.fields([{ name: 'resume', maxCount: 1 }]),
  analyzeResume
);

module.exports = router;