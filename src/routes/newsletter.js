// Newsletter sign-ups from the website footer: POST /api/newsletter. Open to everyone; no login.
const express = require('express');
const { body } = require('express-validator');
const { rateLimit, ipKeyGenerator } = require('express-rate-limit');
const pool = require('../../db/config');
const validate = require('../middleware/validate');
const { errorBody } = require('../utils/serializers');

const router = express.Router();

// Sign-ups per IP per hour (default 10). Only accepted ones count, so fixing a typo does not use one up.
const newsletterLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  limit: parseInt(process.env.NEWSLETTER_RATE_LIMIT_MAX, 10) || 10,
  standardHeaders: true,
  legacyHeaders: false,
  skipFailedRequests: true,
  keyGenerator: (req) => `ip:${ipKeyGenerator(req.ip)}`,
  message: errorBody('TOO_MANY_REQUESTS', 'Too many sign-ups from here. Please try again later'),
});

const rules = [
  body('email').isString().withMessage('Enter your email address').trim().isEmail().withMessage('Enter a valid email address')
    .isLength({ max: 255 }).withMessage('Email is too long').toLowerCase(),
  body('source').optional({ values: 'falsy' }).isString().trim().isLength({ max: 30 })
    .withMessage('Source must be 30 characters or fewer'),
];

// POST /api/newsletter { email, source? }. Signing up again, or after unsubscribing, just works; the answer is
// the same either way, so nobody can use this to find out who is already on the list.
router.post('/', newsletterLimiter, rules, validate, async (req, res, next) => {
  try {
    await pool.query(
      `INSERT INTO newsletter_subscribers (email, source) VALUES ($1, $2)
       ON CONFLICT (email) DO UPDATE SET unsubscribed_at = NULL`,
      [req.body.email, req.body.source || null]
    );
    res.status(201).json({ subscribed: true, message: 'Thanks for subscribing!' });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
