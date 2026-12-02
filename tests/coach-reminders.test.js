// Reminders to coaches for everything their Home's "Needs attention" shows (POST /api/internal/reminders):
// lineups for the next week, results still to record, reports for the last 30 days, and join requests
// the coach never heard about. Each goes out once.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startTestApp, signUpCoach, signUpLearner, learnerPayload } = require('./helpers/setup');

let t;
let pool;
let coachA, coachB, teamA, teamB;
let soon, later, played, finished, old, far, stale;

const mineTeam = async (c) => (await t.api('GET', '/api/teams?mine=true', undefined, c.token)).body.teams[0];
const inbox = async (who) => (await t.api('GET', '/api/me/notifications?limit=100', undefined, who.token)).body.notifications;
const reminders = async (who) => (await inbox(who)).filter((n) => n.type.startsWith('reminder_'));
const run = (secret = 'test-reminders-secret') =>
  t.api('POST', '/api/internal/reminders', undefined, secret);

before(async () => {
  t = await startTestApp();
  pool = require('../db/config'); // the test database, now that startTestApp chose it
  coachA = await signUpCoach(t, { email: 'ra@example.com', school: 'Alpha High', team: { name: 'Alpha FC', level: '1st_team', sport: 'Football' } });
  coachB = await signUpCoach(t, { email: 'rb@example.com', school: 'Bravo High', team: { name: 'Bravo FC', level: '1st_team', sport: 'Football' } });
  [teamA, teamB] = await Promise.all([coachA, coachB].map(mineTeam));

  const schedule = async (day) => {
    const res = await t.api('POST', '/api/fixtures', {
      homeTeamId: teamA.id, awayTeamId: teamB.id, matchDate: `2099-04-${day}T10:00:00+02:00`, venue: 'Alpha Field',
    }, coachA.token);
    assert.equal(res.status, 201, JSON.stringify(res.body));
    return res.body.fixture.id;
  };
  const kickOff = (id, sql) => pool.query(`UPDATE fixtures SET match_date = ${sql} WHERE id = $1`, [id]);

  soon = await schedule(10); // in a day: lineups due
  later = await schedule(11); // in five days: lineups due (the next week, as on Home)
  played = await schedule(12); // six hours ago, no score: result due
  finished = await schedule(13); // yesterday, scored, no report: reports due
  old = await schedule(14); // ten days ago, still no score: result due (still outstanding on Home)
  far = await schedule(15); // in ten days: not yet
  stale = await schedule(16); // two months ago, scored, no report: past the 30 days for reports
  await kickOff(soon, "now() + interval '1 day'");
  await kickOff(later, "now() + interval '5 days'");
  await kickOff(played, "now() - interval '6 hours'");
  await kickOff(finished, "now() - interval '1 day'");
  await kickOff(old, "now() - interval '10 days'");
  await kickOff(far, "now() + interval '10 days'");
  await kickOff(stale, "now() - interval '60 days'");
  await t.api('PUT', `/api/fixtures/${stale}/result`, { homeScore: 0, awayScore: 0 }, coachA.token);
  const scored = await t.api('PUT', `/api/fixtures/${finished}/result`, { homeScore: 2, awayScore: 1 }, coachA.token);
  assert.equal(scored.status, 200, JSON.stringify(scored.body));
});

after(async () => {
  delete process.env.REMINDERS_SECRET;
  await t.stop();
});

test('the endpoint needs the secret', async () => {
  delete process.env.REMINDERS_SECRET;
  assert.equal((await run()).status, 503);
  process.env.REMINDERS_SECRET = 'test-reminders-secret';
  assert.equal((await run('wrong')).status, 401);
  assert.equal((await run('')).status, 401);
});

test('due reminders reach the right coaches', async () => {
  const res = await run();
  assert.equal(res.status, 200, JSON.stringify(res.body));

  const a = await reminders(coachA);
  const b = await reminders(coachB);
  const about = (list, type) => list.filter((n) => n.type === type).map((n) => n.data.fixtureId);

  const sorted = (ids) => [...ids].sort((x, y) => x - y);
  // Lineups: both teams, for matches in the next week (not the one in ten days).
  assert.deepEqual(sorted(about(a, 'reminder_lineup')), sorted([soon, later]));
  assert.deepEqual(sorted(about(b, 'reminder_lineup')), sorted([soon, later]));
  // Results: only the home coach, every match still without a score, old ones included.
  assert.deepEqual(sorted(about(a, 'reminder_result')), sorted([played, old]));
  assert.deepEqual(about(b, 'reminder_result'), []);
  // Reports: both coaches, for the last 30 days only.
  assert.deepEqual(about(a, 'reminder_report'), [finished]);
  assert.deepEqual(about(b, 'reminder_report'), [finished]);
  assert.equal(res.body.sent, 8);

  const lineup = a.find((n) => n.type === 'reminder_lineup' && n.data.fixtureId === soon);
  assert.equal(lineup.category, 'coachReminders');
  assert.equal(lineup.title, 'Pick your lineup: Alpha FC v Bravo FC');
  assert.match(lineup.body, /^Kick-off .* · Alpha Field$/);
  assert.equal(lineup.data.teamId, teamA.id);
  const report = a.find((n) => n.type === 'reminder_report');
  assert.equal(report.body, 'Full time: Alpha FC 2 - 1 Bravo FC');
});

test('each reminder goes out once', async () => {
  const before = (await reminders(coachA)).length;
  const res = await run();
  assert.equal(res.body.sent, 0);
  assert.equal((await reminders(coachA)).length, before);
});

test('done items and the setting stop reminders', async () => {
  // A lineup already in: no reminder for that team when the match comes within a week.
  await pool.query('INSERT INTO fixture_lineups (fixture_id, team_id) VALUES ($1, $2) ON CONFLICT DO NOTHING', [far, teamA.id]);
  await pool.query("UPDATE fixtures SET match_date = now() + interval '3 days' WHERE id = $1", [far]);
  // Coach B turned reminders off.
  await t.api('PUT', '/api/me/notifications/settings', { coachReminders: false }, coachB.token);

  const beforeB = (await reminders(coachB)).length;
  await run();
  const a = (await reminders(coachA)).filter((n) => n.data.fixtureId === far);
  assert.equal(a.length, 0, 'coach A picked a lineup already');
  assert.equal((await reminders(coachB)).length, beforeB, 'coach B turned them off');

  const settings = await t.api('GET', '/api/me/notifications/settings', undefined, coachB.token);
  assert.equal(settings.body.settings.coachReminders, false);
});

test("old join requests reach the coach once; new ones aren't sent twice", async () => {
  const learner = (email, firstName) => signUpLearner(t, learnerPayload({
    email, firstName, lastName: 'Old', school: { name: 'Alpha High', grade: 10, className: '10A' }, sport: null,
  }));
  const joins = async () => (await inbox(coachA)).filter((n) => n.type === 'join_requested');

  // A request from before coaches were notified: in the table, no notification.
  const oldie = await learner('oldreq@example.com', 'Olu');
  await pool.query("INSERT INTO team_members (team_id, user_id, status) VALUES ($1, $2, 'pending')", [teamA.id, oldie.user.id]);
  // A request made now: announced straight away.
  const fresh = await learner('newreq@example.com', 'Nia');
  await t.api('POST', `/api/teams/${teamA.id}/join-requests`, {}, fresh.token);
  const before = (await joins()).length;

  await run();
  const after = await joins();
  assert.equal(after.length, before + 1, 'only the old one is new');
  assert.ok(after.some((n) => n.data.learnerId === oldie.user.id));
  assert.equal(after.filter((n) => n.data.learnerId === fresh.user.id).length, 1);

  // Never again, even after the coach deletes it.
  const n = after.find((x) => x.data.learnerId === oldie.user.id);
  await t.api('DELETE', `/api/me/notifications/${n.id}`, undefined, coachA.token);
  await run();
  assert.equal((await joins()).filter((x) => x.data.learnerId === oldie.user.id).length, 0);
});
