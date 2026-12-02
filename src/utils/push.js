// Push notifications to phones, through Firebase Cloud Messaging.
//
// Every inbox notification is also pushed to the person's registered phones (see push_devices and
// PUT /api/me/notifications/devices). The inbox stays the record; a push is a best-effort copy, so a
// failed push never fails anything.
//
// Needs FIREBASE_SERVICE_ACCOUNT: the Firebase project's service account key (Firebase console ->
// Project settings -> Service accounts -> Generate new private key), as the JSON text or base64 of it.
// Without it, pushes are skipped and everything else works.
const pool = require('../../db/config');

// Phones are addressed by their Firebase Installation ID (FID), which the app gets from FCM's
// register()/onRegistered and stores in push_devices.token. FCM answers these for one that will never
// work again: delete it.
const DEAD_TOKEN_CODES = new Set([
  'messaging/installation-id-not-registered',
  'messaging/registration-token-not-registered',
  'messaging/invalid-registration-token',
]);

// Android shows pushes in this channel; the app creates it with the same id.
const ANDROID_CHANNEL = 'sportstures_alerts';

// Where a web push opens when clicked: the website (WEBSITE_URL). FCM only accepts HTTPS links, so
// none is set locally and the browser just focuses the site.
function webLink() {
  const url = (process.env.WEBSITE_URL || '').trim().replace(/\/+$/, '');
  return url.startsWith('https://') ? url : null;
}

// FCM sends at most 500 messages per call.
const BATCH = 500;

let firebaseSend; // (messages) => Promise<{ responses: [{ success, error }] }>
let triedFirebase = false;
let testSender = null;

function serviceAccount() {
  const raw = (process.env.FIREBASE_SERVICE_ACCOUNT || '').trim();
  if (!raw) return null;
  const text = raw.startsWith('{') ? raw : Buffer.from(raw, 'base64').toString('utf8');
  return JSON.parse(text);
}

// The real sender, set up the first time it is needed. Null when Firebase isn't configured.
function sender() {
  if (testSender) return testSender;
  if (triedFirebase) return firebaseSend;
  triedFirebase = true;
  try {
    const account = serviceAccount();
    if (!account) return (firebaseSend = null);
    const { initializeApp, cert } = require('firebase-admin/app');
    const { getMessaging } = require('firebase-admin/messaging');
    const app = initializeApp({ credential: cert(account) }, 'sportstures-push');
    const messaging = getMessaging(app);
    firebaseSend = (messages) => messaging.sendEach(messages);
  } catch (err) {
    console.error('Push notifications are off: FIREBASE_SERVICE_ACCOUNT is not a valid service account key.', err.message);
    firebaseSend = null;
  }
  return firebaseSend;
}

// FCM data values must be strings; leave out empty ones.
function stringData(data) {
  return Object.fromEntries(
    Object.entries(data || {})
      .filter(([, v]) => v !== null && v !== undefined)
      .map(([k, v]) => [k, typeof v === 'string' ? v : JSON.stringify(v)])
  );
}

// notifications: the rows just saved, as { id, userId, type, title, body, data }.
async function sendForNotifications(notifications) {
  const send = sender();
  if (!send || !notifications.length) return 0;
  const userIds = [...new Set(notifications.map((n) => n.userId))];
  const [{ rows: devices }, { rows: unread }] = await Promise.all([
    pool.query('SELECT user_id, token, platform FROM push_devices WHERE user_id = ANY($1::int[])', [userIds]),
    pool.query(
      `SELECT user_id, count(*)::int AS n FROM notifications
        WHERE user_id = ANY($1::int[]) AND read_at IS NULL GROUP BY user_id`,
      [userIds]
    ),
  ]);
  if (!devices.length) return 0;
  const badge = Object.fromEntries(unread.map((r) => [r.user_id, r.n]));
  const byUser = new Map(notifications.map((n) => [n.userId, n]));

  const link = webLink();
  const messages = devices.map((d) => {
    const n = byUser.get(d.user_id);
    const common = {
      notification: { title: n.title, ...(n.body ? { body: n.body } : {}) },
      data: stringData({ ...n.data, type: n.type, notificationId: n.id }),
    };
    // Browsers have an FCM registration token (getToken with the VAPID key), sent as `token`.
    if (d.platform === 'web') {
      return { token: d.token, ...common, webpush: link ? { fcmOptions: { link } } : {} };
    }
    // Phones are addressed by their Firebase Installation ID.
    return {
      fid: d.token,
      ...common,
      android: { priority: 'high', notification: { channelId: ANDROID_CHANNEL } },
      apns: { payload: { aps: { sound: 'default', badge: badge[d.user_id] || 0 } } },
    };
  });

  let sent = 0;
  const dead = [];
  for (let i = 0; i < messages.length; i += BATCH) {
    const batch = messages.slice(i, i + BATCH);
    const result = await send(batch);
    result.responses.forEach((r, j) => {
      if (r.success) sent += 1;
      else if (r.error && DEAD_TOKEN_CODES.has(r.error.code)) dead.push(batch[j].fid || batch[j].token);
    });
  }
  if (dead.length) await pool.query('DELETE FROM push_devices WHERE token = ANY($1::text[])', [dead]);
  return sent;
}

// Never throws and never holds up the request: pushes go out in the background.
function pushNotifications(notifications) {
  const job = sendForNotifications(notifications).catch((err) => {
    console.error('Push failed:', err.message);
    return 0;
  });
  // Tracked until done, so a script (npm run reminders) can wait for its pushes before exiting.
  pending.push(job);
  job.finally(() => {
    const i = pending.indexOf(job);
    if (i >= 0) pending.splice(i, 1);
  });
  return job;
}

const pending = [];

// ------------------------------------------------------------------ for tests

// Replaces Firebase with fn(messages) -> { responses }, or null to go back. Tests only.
function setTestSender(fn) {
  testSender = fn;
}

// Waits for every push still on its way (tests, and scripts before they exit).
async function settled() {
  while (pending.length) await Promise.all([...pending]);
}

module.exports = { pushNotifications, ANDROID_CHANNEL, setTestSender, settled };
