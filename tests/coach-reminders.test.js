// Reminders to coaches for what needs their attention (POST /api/internal/reminders): a lineup before
// kick-off, a result after the match, a report once the result is in. Each goes out once.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startTestApp, signUpCoach } = require('./helpers/setup');

let t;
let pool;
let coachA, coachB, teamA, teamB;
let soon, later, played, finished, old;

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
  later = await schedule(11); // in five days: not yet
  played = await schedule(12); // six hours ago, no score: result due
  finished = await schedule(13); // yesterday, scored, no report: reports due
  old = await schedule(14); // ten days ago, no score: too old to remind about
  await kickOff(soon, "now() + interval '1 day'");
  await kickOff(later, "now() + interval '5 days'");
  await kickOff(played, "now() - interval '6 hours'");
  await kickOff(finished, "now() - interval '1 day'");
  await kickOff(old, "now() - interval '10 days'");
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

  // Lineups: both teams, only for the match within two days.
  assert.deepEqual(about(a, 'reminder_lineup'), [soon]);
  assert.deepEqual(about(b, 'reminder_lineup'), [soon]);
  // Results: only the home coach, only for the recent match.
  assert.deepEqual(about(a, 'reminder_result'), [played]);
  assert.deepEqual(about(b, 'reminder_result'), []);
  // Reports: both coaches.
  assert.deepEqual(about(a, 'reminder_report'), [finished]);
  assert.deepEqual(about(b, 'reminder_report'), [finished]);
  assert.equal(res.body.sent, 5);

  const lineup = a.find((n) => n.type === 'reminder_lineup');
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
  // A lineup already in: no reminder for that team.
  await pool.query("UPDATE fixtures SET match_date = now() + interval '1 day' WHERE id = $1", [later]);
  const sub = await t.api('PUT', `/api/fixtures/${later}/lineups/${teamA.id}`, { starters: [] }, coachA.token);
  // An empty lineup may be refused; then mark it submitted directly.
  if (sub.status !== 200) {
    await pool.query('INSERT INTO fixture_lineups (fixture_id, team_id) VALUES ($1, $2) ON CONFLICT DO NOTHING', [later, teamA.id]);
  }
  // Coach B turned reminders off.
  await t.api('PUT', '/api/me/notifications/settings', { coachReminders: false }, coachB.token);

  const beforeB = (await reminders(coachB)).length;
  await run();
  const a = (await reminders(coachA)).filter((n) => n.data.fixtureId === later);
  assert.equal(a.length, 0, 'coach A picked a lineup already');
  assert.equal((await reminders(coachB)).length, beforeB, 'coach B turned them off');

  const settings = await t.api('GET', '/api/me/notifications/settings', undefined, coachB.token);
  assert.equal(settings.body.settings.coachReminders, false);
});
