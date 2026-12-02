// Push notifications: registering phones (/api/me/notifications/devices) and pushing every inbox
// notification to them. Firebase is replaced by a fake sender that records the messages.
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { startTestApp, signUpCoach, signUpLearner, learnerPayload } = require('./helpers/setup');
// Loaded after startTestApp(): it opens the database, which must be the test one.
let push;

let t;
let coachA, coachB, teamA, teamB;
let fan, quiet, noPhone;
let sent; // every batch the fake sender got
let deadTokens; // tokens the fake sender reports as no longer registered

const learner = (email, firstName) => signUpLearner(t, learnerPayload({
  email, firstName, lastName: 'Learner', school: { name: 'Delta High', grade: 10, className: '10A' }, sport: null,
}));
const mineTeam = async (coach) => (await t.api('GET', '/api/teams?mine=true', undefined, coach.token)).body.teams[0];
const register = (who, token, platform = 'android') =>
  t.api('PUT', '/api/me/notifications/devices', { token, platform }, who.token);
const messages = () => sent.flat();
const addr = (m) => m.fid || m.token;
const to = (token) => messages().filter((m) => addr(m) === token);
let day = 10;
const schedule = async () => {
  day += 1;
  const res = await t.api('POST', '/api/fixtures', {
    homeTeamId: teamA.id, awayTeamId: teamB.id, matchDate: `2030-03-${day}T10:00:00+02:00`, venue: 'Alpha Field',
  }, coachA.token);
  assert.equal(res.status, 201, JSON.stringify(res.body));
  await push.settled();
  return res.body.fixture;
};

before(async () => {
  t = await startTestApp();
  push = require('../src/utils/push');
  push.setTestSender(async (batch) => {
    sent.push(batch);
    return {
      responses: batch.map((m) => (deadTokens.has(addr(m))
        ? { success: false, error: { code: 'messaging/installation-id-not-registered' } }
        : { success: true })),
    };
  });
  const football = (name, school) => ({ school, team: { name, level: '1st_team', sport: 'Football' } });
  coachA = await signUpCoach(t, { email: 'pa@example.com', ...football('Alpha FC', 'Alpha High') });
  coachB = await signUpCoach(t, { email: 'pb@example.com', ...football('Bravo FC', 'Bravo High') });
  [teamA, teamB] = await Promise.all([coachA, coachB].map(mineTeam));
  fan = await learner('pfan@example.com', 'Fay');
  quiet = await learner('pquiet@example.com', 'Quin');
  noPhone = await learner('pnone@example.com', 'Nia');
  for (const who of [fan, quiet, noPhone]) await t.api('PUT', `/api/me/favorites/teams/${teamB.id}`, undefined, who.token);
});

beforeEach(() => {
  sent = [];
  deadTokens = new Set();
});

after(async () => {
  if (push) push.setTestSender(null);
  if (t) await t.stop();
});

test('registering a phone needs a login, a token and a platform', async () => {
  assert.equal((await t.api('PUT', '/api/me/notifications/devices', { token: 'x', platform: 'android' })).status, 401);
  const noToken = await t.api('PUT', '/api/me/notifications/devices', { platform: 'android' }, fan.token);
  assert.equal(noToken.status, 400);
  const badPlatform = await register(fan, 'tok-x', 'windows');
  assert.equal(badPlatform.status, 400);

  const ok = await register(fan, 'fan-android');
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.equal(ok.body.device.platform, 'android');
  // Registering again (e.g. every sign-in) is fine.
  assert.equal((await register(fan, 'fan-android')).status, 200);
});

test('a new notification is pushed to every phone of each person who gets it', async () => {
  await register(fan, 'fan-android');
  await register(fan, 'fan-iphone', 'ios');
  const fixture = await schedule();

  assert.equal(to('fan-android').length, 1);
  assert.equal(to('fan-iphone').length, 1);
  const [m] = to('fan-android');
  assert.match(m.notification.title, /^New match: /);
  assert.ok(m.notification.body);
  assert.equal(m.data.type, 'fixture_scheduled');
  assert.equal(m.data.fixtureId, String(fixture.id));
  assert.ok(Number(m.data.notificationId) > 0);
  // Every data value is a string, as FCM requires.
  assert.ok(Object.values(m.data).every((v) => typeof v === 'string'));
  assert.equal(m.android.notification.channelId, 'sportstures_alerts');
  // The iPhone badge is the unread count.
  const inbox = await t.api('GET', '/api/me/notifications/unread-count', undefined, fan.token);
  assert.equal(to('fan-iphone')[0].apns.payload.aps.badge, inbox.body.unreadCount);
  // Nobody without a phone, or who caused it, gets a push.
  assert.equal(messages().filter((x) => !addr(x).startsWith('fan-')).length, 0);
});

test('a setting turned off stops the push as well as the inbox item', async () => {
  await register(quiet, 'quiet-android');
  await t.api('PUT', '/api/me/notifications/settings', { fixtureChanges: false }, quiet.token);
  await schedule();
  assert.equal(to('quiet-android').length, 0);
  await t.api('PUT', '/api/me/notifications/settings', { fixtureChanges: true }, quiet.token);
  await schedule();
  assert.equal(to('quiet-android').length, 1);
});

test('a phone signed in by someone else moves to them', async () => {
  await register(fan, 'shared-phone');
  await register(quiet, 'shared-phone');
  await schedule();
  const shared = to('shared-phone');
  assert.equal(shared.length, 1);
  const fanInbox = await t.api('GET', '/api/me/notifications', undefined, fan.token);
  // The push is quiet's, not fan's.
  assert.notEqual(shared[0].data.notificationId, String(fanInbox.body.notifications[0].id));
});

test('signing out removes the phone; dead tokens are removed', async () => {
  await register(fan, 'fan-old');
  const removed = await t.api('DELETE', '/api/me/notifications/devices/fan-old', undefined, fan.token);
  assert.equal(removed.status, 204);
  // Someone else's token can't be removed.
  await register(quiet, 'quiet-keep');
  await t.api('DELETE', '/api/me/notifications/devices/quiet-keep', undefined, fan.token);

  deadTokens = new Set(['fan-android']);
  await schedule();
  assert.equal(to('fan-old').length, 0);
  assert.equal(to('quiet-keep').length, 1);
  assert.equal(to('fan-android').length, 1); // reported dead this time...

  sent = [];
  deadTokens = new Set();
  await schedule();
  assert.equal(to('fan-android').length, 0); // ...and gone after.
  assert.equal(to('fan-iphone').length, 1);
});

test('a browser registers as web and gets a web push, with a link to the website', async () => {
  const saved = process.env.WEBSITE_URL;
  try {
    process.env.WEBSITE_URL = 'https://sportstures.example/';
    const ok = await register(noPhone, 'nia-browser', 'web');
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.equal(ok.body.device.platform, 'web');
    const fixture = await schedule();

    const [m] = to('nia-browser');
    assert.equal(m.token, 'nia-browser');
    assert.equal(m.fid, undefined);
    assert.match(m.notification.title, /^New match: /);
    assert.equal(m.data.fixtureId, String(fixture.id));
    assert.equal(m.webpush.fcmOptions.link, 'https://sportstures.example');
    assert.equal(m.android, undefined);
    assert.equal(m.apns, undefined);

    // FCM only takes HTTPS links, so none is sent for a local http site.
    sent = [];
    process.env.WEBSITE_URL = 'http://localhost:3000';
    await schedule();
    assert.deepEqual(to('nia-browser')[0].webpush, {});

    // A dead browser token is removed like a phone's.
    sent = [];
    deadTokens = new Set(['nia-browser']);
    await schedule();
    sent = [];
    deadTokens = new Set();
    await schedule();
    assert.equal(to('nia-browser').length, 0);
  } finally {
    if (saved === undefined) delete process.env.WEBSITE_URL; else process.env.WEBSITE_URL = saved;
  }
});

test('without Firebase set up, notifications still work and nothing is pushed', async () => {
  push.setTestSender(null);
  const before = (await t.api('GET', '/api/me/notifications/unread-count', undefined, fan.token)).body.unreadCount;
  await schedule();
  const afterCount = (await t.api('GET', '/api/me/notifications/unread-count', undefined, fan.token)).body.unreadCount;
  assert.equal(afterCount, before + 1);
  assert.equal(messages().length, 0);
});
