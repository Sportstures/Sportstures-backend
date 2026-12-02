// Coaches hear when a learner asks to join their team or leaves it, and can open that learner's
// profile (GET /api/teams/:id/roster/:userId).
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startTestApp, signUpCoach, signUpLearner, learnerPayload } = require('./helpers/setup');

let t;
let coach, otherCoach, team;
let ada, ben;

const mineTeam = async (c) => (await t.api('GET', '/api/teams?mine=true', undefined, c.token)).body.teams[0];
const inbox = async (who) => (await t.api('GET', '/api/me/notifications?limit=100', undefined, who.token)).body.notifications;
const latest = async (who) => (await inbox(who))[0];
const count = async (who, type) => (await inbox(who)).filter((n) => n.type === type).length;

before(async () => {
  t = await startTestApp();
  coach = await signUpCoach(t, { email: 'jc@example.com', school: 'Alpha High', team: { name: 'Alpha FC', level: '1st_team', sport: 'Football' } });
  otherCoach = await signUpCoach(t, { email: 'jo@example.com', school: 'Bravo High', team: { name: 'Bravo FC', level: '1st_team', sport: 'Football' } });
  team = await mineTeam(coach);
  ada = await signUpLearner(t, learnerPayload({
    email: 'ada@example.com', firstName: 'Ada', lastName: 'Obi',
    school: { name: 'Alpha High', grade: 10, className: '10A' }, sport: null,
  }));
  ben = await signUpLearner(t, learnerPayload({
    email: 'ben@example.com', firstName: 'Ben', lastName: 'Dube',
    school: { name: 'Alpha High', grade: 11, className: '11B' }, sport: null,
  }));
});

after(async () => {
  await t.stop();
});

test("a join request alerts the team's coach", async () => {
  const asked = await t.api('POST', `/api/teams/${team.id}/join-requests`, {}, ada.token);
  assert.equal(asked.status, 201, JSON.stringify(asked.body));

  const n = await latest(coach);
  assert.equal(n.type, 'join_requested');
  assert.equal(n.category, 'teamMembership');
  assert.equal(n.title, 'Join request: Ada Obi');
  assert.equal(n.body, 'Wants to join Alpha FC · Grade 10 10A');
  assert.equal(n.data.teamId, team.id);
  assert.equal(n.data.learnerId, ada.user.id);
  // Nobody else, and not the learner.
  assert.equal(await count(otherCoach, 'join_requested'), 0);
  assert.equal(await count(ada, 'join_requested'), 0);
});

test("the coach can turn join alerts off with Team news", async () => {
  await t.api('PUT', '/api/me/notifications/settings', { teamMembership: false }, coach.token);
  await t.api('POST', `/api/teams/${team.id}/join-requests`, {}, ben.token);
  assert.equal(await count(coach, 'join_requested'), 1);
  await t.api('PUT', '/api/me/notifications/settings', { teamMembership: true }, coach.token);
});

test("the coach sees a requester's and a player's profile", async () => {
  const res = await t.api('GET', `/api/teams/${team.id}/roster/${ada.user.id}`, undefined, coach.token);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const p = res.body.player;
  assert.equal(p.name, 'Ada Obi');
  assert.equal(p.status, 'pending');
  assert.equal(p.email, 'ada@example.com');
  assert.equal(p.grade, 10);
  assert.equal(p.className, '10A');
  assert.equal(p.school.name, 'Alpha High');
  assert.ok('age' in p && 'phone' in p && 'avatarUrl' in p && 'declared' in p);
  assert.ok(!('dateOfBirth' in p), 'only the age, not the birth date');

  await t.api('PATCH', `/api/teams/${team.id}/roster/${ada.user.id}`, { status: 'active', jerseyNumber: 7 }, coach.token);
  const after = (await t.api('GET', `/api/teams/${team.id}/roster/${ada.user.id}`, undefined, coach.token)).body.player;
  assert.equal(after.status, 'active');
  assert.equal(after.jerseyNumber, 7);
});

test('only that team\'s coach can see it', async () => {
  const other = await t.api('GET', `/api/teams/${team.id}/roster/${ada.user.id}`, undefined, otherCoach.token);
  assert.equal(other.status, 403);
  const self = await t.api('GET', `/api/teams/${team.id}/roster/${ada.user.id}`, undefined, ben.token);
  assert.equal(self.status, 403);
  const stranger = await signUpLearner(t, learnerPayload({
    email: 'cy@example.com', firstName: 'Cy', lastName: 'X', school: { name: 'Alpha High', grade: 9, className: '9C' }, sport: null,
  }));
  const notOnTeam = await t.api('GET', `/api/teams/${team.id}/roster/${stranger.user.id}`, undefined, coach.token);
  assert.equal(notOnTeam.status, 404);
});

test('a player leaving alerts the coach; a withdrawn request does not', async () => {
  // Ben withdraws his pending request.
  await t.api('DELETE', `/api/teams/${team.id}/membership`, undefined, ben.token);
  assert.equal(await count(coach, 'player_left'), 0);

  // Ada (now a player) leaves.
  await t.api('DELETE', `/api/teams/${team.id}/membership`, undefined, ada.token);
  const n = await latest(coach);
  assert.equal(n.type, 'player_left');
  assert.equal(n.title, 'Ada Obi left Alpha FC');
  assert.equal(n.data.learnerId, ada.user.id);
});
