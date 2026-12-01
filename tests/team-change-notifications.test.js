// Learners hear about every change their coach makes to the team: team details and logo, their own
// jersey number and position, and being left out of a lineup or the lineup being withdrawn.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startTestApp, signUpCoach, signUpLearner, learnerPayload } = require('./helpers/setup');

let t;
let coachA, coachB, teamA, teamB;
let player, second, outsider;

const learner = (email, firstName, school) => signUpLearner(t, learnerPayload({
  email, firstName, lastName: 'Learner', school: { name: school, grade: 10, className: '10A' }, sport: null,
}));
const mineTeam = async (coach) => (await t.api('GET', '/api/teams?mine=true', undefined, coach.token)).body.teams[0];
const inbox = async (who) => (await t.api('GET', '/api/me/notifications?limit=100', undefined, who.token)).body.notifications;
const latest = async (who) => (await inbox(who))[0];
const count = async (who, type) => (await inbox(who)).filter((n) => n.type === type).length;

before(async () => {
  t = await startTestApp();
  const football = (name, school) => ({ school, team: { name, level: '1st_team', sport: 'Football' } });
  coachA = await signUpCoach(t, { email: 'tca@example.com', ...football('Alpha FC', 'Alpha High') });
  coachB = await signUpCoach(t, { email: 'tcb@example.com', ...football('Bravo FC', 'Bravo High') });
  [teamA, teamB] = await Promise.all([coachA, coachB].map(mineTeam));
  player = await learner('tplayer@example.com', 'Pat', 'Alpha High');
  second = await learner('tsecond@example.com', 'Sid', 'Alpha High');
  outsider = await learner('toutsider@example.com', 'Oli', 'Alpha High'); // same school, not on the team
  for (const who of [player, second]) {
    const added = await t.api('POST', `/api/teams/${teamA.id}/roster`, { userId: who.user.id }, coachA.token);
    assert.equal(added.status, 201, JSON.stringify(added.body));
  }
});

after(async () => {
  await t.stop();
});

test('editing the team tells every player what changed', async () => {
  const res = await t.api('PATCH', `/api/teams/${teamA.id}`, { name: 'Alpha United', location: 'North Field' }, coachA.token);
  assert.equal(res.status, 200, JSON.stringify(res.body));

  for (const who of [player, second]) {
    const n = await latest(who);
    assert.equal(n.type, 'team_updated');
    assert.equal(n.category, 'teamMembership');
    assert.equal(n.title, 'Team updated: Alpha United');
    assert.equal(n.body, 'New name: Alpha United · Home ground: North Field');
    assert.equal(n.data.teamId, teamA.id);
  }
  assert.equal(await count(outsider, 'team_updated'), 0);
  // The coach who made the change isn't told.
  assert.equal(await count(coachA, 'team_updated'), 0);
});

test('saving without changes sends nothing', async () => {
  const before = await count(player, 'team_updated');
  await t.api('PATCH', `/api/teams/${teamA.id}`, { name: 'Alpha United' }, coachA.token);
  assert.equal(await count(player, 'team_updated'), before);
});

test('a player hears when their jersey number or position changes', async () => {
  const res = await t.api('PATCH', `/api/teams/${teamA.id}/roster/${player.user.id}`,
    { jerseyNumber: 10, position: 'Midfielder' }, coachA.token);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const n = await latest(player);
  assert.equal(n.type, 'player_updated');
  assert.equal(n.title, 'Alpha United: your details changed');
  assert.equal(n.body, 'Your jersey number is now 10 · Your position is now Midfielder');
  // Only that player.
  assert.equal(await count(second, 'player_updated'), 0);

  // The same values again: nothing new.
  await t.api('PATCH', `/api/teams/${teamA.id}/roster/${player.user.id}`, { jerseyNumber: 10 }, coachA.token);
  assert.equal(await count(player, 'player_updated'), 1);
});

test('turning Team news off stops these', async () => {
  await t.api('PUT', '/api/me/notifications/settings', { teamMembership: false }, second.token);
  const before = (await inbox(second)).length;
  await t.api('PATCH', `/api/teams/${teamA.id}`, { description: 'Northern champions' }, coachA.token);
  assert.equal((await inbox(second)).length, before);
  assert.equal((await latest(player)).body, 'New team description');
  await t.api('PUT', '/api/me/notifications/settings', { teamMembership: true }, second.token);
});

test('left out of a resubmitted lineup, or the lineup withdrawn', async () => {
  const created = await t.api('POST', '/api/fixtures', {
    homeTeamId: teamA.id, awayTeamId: teamB.id, matchDate: '2099-08-01T08:00:00Z',
  }, coachA.token);
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const fx = created.body.fixture;
  const submit = (body) => t.api('PUT', `/api/fixtures/${fx.id}/lineups/${teamA.id}`, body, coachA.token);

  assert.equal((await submit({ starters: [{ userId: player.user.id }], bench: [{ userId: second.user.id }] })).status, 200);
  // The second player is dropped.
  assert.equal((await submit({ starters: [{ userId: player.user.id }] })).status, 200);
  const dropped = await latest(second);
  assert.equal(dropped.type, 'lineup_removed');
  assert.equal(dropped.category, 'lineupSelection');
  assert.equal(dropped.title, 'Not in the lineup: Alpha United v Bravo FC');
  assert.equal(dropped.data.fixtureId, fx.id);
  assert.equal(await count(player, 'lineup_removed'), 0);

  // The whole lineup withdrawn: everyone still in it is told.
  const withdrawn = await t.api('DELETE', `/api/fixtures/${fx.id}/lineups/${teamA.id}`, undefined, coachA.token);
  assert.equal(withdrawn.status, 204);
  const n = await latest(player);
  assert.equal(n.type, 'lineup_removed');
  assert.equal(n.title, 'Lineup withdrawn: Alpha United v Bravo FC');
  assert.match(n.body, /The coach withdrew the lineup/);
  assert.equal(await count(second, 'lineup_removed'), 1, 'already out: not told again');
});
