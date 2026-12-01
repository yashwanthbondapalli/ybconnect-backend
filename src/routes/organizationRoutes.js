// backend/src/routes/organizationRoutes.js
const express = require('express');
const {
  getAllOrganizations,
  getMyOrganizations,
  applyForOrganization,
  reviewOrganization,
  createOrgActivationOrder,
  verifyOrgActivationPayment,
  updateOrganization,
  deleteOrganization,
  getOrgUploadSignature,
  getOrganizationsByUser,
  getOrganizationPublic,
} = require('../controllers/organizationController');

const { protect, adminOnly } = require('../middlewares/authMiddleware');

const router = express.Router();

// Authenticated Owner & Admin Routes
router.get('/me', protect, getMyOrganizations);
router.post('/apply', protect, applyForOrganization);
router.get('/upload-signature', protect, getOrgUploadSignature);

router.put('/:id/review', protect, adminOnly, reviewOrganization);
router.post('/:id/activation/create-order', protect, createOrgActivationOrder);
router.post('/:id/activation/verify', protect, verifyOrgActivationPayment);
router.put('/:id', protect, updateOrganization);
router.delete('/:id', protect, deleteOrganization);

// Public Discovery Routes
router.get('/', getAllOrganizations);
router.get('/user/:userId', getOrganizationsByUser);
router.get('/:idOrSlug', getOrganizationPublic);

module.exports = router;