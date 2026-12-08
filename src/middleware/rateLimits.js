const rateLimit = require('express-rate-limit');

function limiter(max, message) {
  return rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: max,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: { code: 'TOO_MANY_REQUESTS', message } },
  });
}

// Slows down password guessing and mass sign-ups from one IP.
// Set AUTH_RATE_LIMIT_MAX in .env to raise it while developing (default 20 per 15 minutes).
const authLimiter = limiter(parseInt(process.env.AUTH_RATE_LIMIT_MAX, 10) || 20, 'Too many attempts, try again later');

// Verification-code attempts per IP per 15 minutes (default 10). Tests raise it with OTP_RATE_LIMIT_MAX.
const otpLimiter = limiter(parseInt(process.env.OTP_RATE_LIMIT_MAX, 10) || 10, 'Too many verification attempts, try again later');

// Assistant chat messages per IP per 15 minutes (default 150). It's open without a login on the app's
// landing page, so this keeps one visitor from flooding the database with questions.
const assistantLimiter = limiter(parseInt(process.env.ASSISTANT_RATE_LIMIT_MAX, 10) || 150,
  'Too many questions, try again in a few minutes');

module.exports = { authLimiter, otpLimiter, assistantLimiter };
