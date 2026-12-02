// Sends the coaches' reminders that are due, then exits. For Render's cron, or by hand:
//   npm run reminders
require('dotenv').config();
const pool = require('../db/config');
const { sendDueReminders } = require('../src/utils/reminders');
const push = require('../src/utils/push');

sendDueReminders()
  .then(async (sent) => {
    // Let the background pushes finish before the process ends.
    await push.settled();
    console.log(`Reminders sent: ${sent}`);
  })
  .catch((err) => {
    console.error('Reminders failed:', err.message);
    process.exitCode = 1;
  })
  .finally(() => pool.end());
