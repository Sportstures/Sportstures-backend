// Jobs run on a schedule by something outside the app (a GitHub Actions workflow, or Render's cron).
// Mounted at /api/internal. Every route needs `Authorization: Bearer <REMINDERS_SECRET>`.
const crypto = require('crypto');
const express = require('express');
const { errorBody } = require('../utils/serializers');
const { sendDueReminders } = require('../utils/reminders');

const router = express.Router();

// Compares in constant time, so the secret can't be guessed a character at a time.
function sameSecret(given, expected) {
  const a = Buffer.from(given || '');
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

router.use((req, res, next) => {
  const secret = process.env.REMINDERS_SECRET;
  if (!secret) return res.status(503).json(errorBody('NOT_CONFIGURED', 'REMINDERS_SECRET is not set on this server'));
  const token = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  if (!sameSecret(token, secret)) return res.status(401).json(errorBody('UNAUTHORIZED', 'Wrong or missing secret'));
  next();
});

// POST /api/internal/reminders: sends the coaches' reminders that are due. Safe to call often: each
// reminder goes out once. { "sent": 3 }
router.post('/reminders', async (req, res, next) => {
  try {
    res.json({ sent: await sendDueReminders() });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
