/**
 * Service-to-service routes, mounted outside /api/v1 (and its user-session
 * gates). Each route authenticates its caller itself.
 */
const express = require('express');
const jwt = require('jsonwebtoken');
const { countUnlinkedAccounts } = require('../services/signupCountService');

const router = express.Router();

// AINative core signs a short-lived token with the shared JWT_SECRET. The
// audience keeps an ordinary login token from being accepted here.
function requireCoreService(req, res, next) {
  const token = (req.headers.authorization || '').replace(/^Bearer /, '');
  try {
    jwt.verify(token, process.env.JWT_SECRET, {
      algorithms: ['HS256'],
      audience: 'ocs-signup-count',
      maxAge: '5m',
    });
  } catch (error) {
    return res.status(401).json({ message: 'Unauthorized' });
  }
  return next();
}

router.get('/signup-count', requireCoreService, async (req, res) => {
  try {
    res.json({ unlinkedAccounts: await countUnlinkedAccounts() });
  } catch (error) {
    console.error('Signup count failed:', error.message);
    res.status(503).json({ message: 'Signup count unavailable' });
  }
});

module.exports = router;
