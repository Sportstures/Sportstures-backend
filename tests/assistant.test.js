// The Sportstures assistant chat: POST /api/assistant/chat answers questions from the database.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startTestApp, signUpCoach, signUpLearner, learnerPayload } = require('./helpers/setup');
const { detectIntent, detectPeriod } = require('../src/utils/assistantIntents');

let t;
let coachA, coachB, member, schoolmate, outsider;
let teamA, teamB;

const ask = (message, who) => t.api('POST', '/api/assistant/chat', { message }, who && who.token);
const hoursFromNow = (h) => new Date(Date.now() + h * 3600000);
const fixture = async (home, away, matchDate, status, competitionId = null) => (await t.pool.query(
  `INSERT INTO fixtures (home_team_id, away_team_id, match_date, status, competition_id)
   VALUES ($1, $2, $3, $4, $5) RETURNING id`, [home.id, away.id, matchDate, status, competitionId])).rows[0].id;
const score = (fixtureId, home, away) => t.pool.query(
  'INSERT INTO scores (fixture_id, home_team_score, away_team_score) VALUES ($1, $2, $3)', [fixtureId, home, away]);
const makeLearner = (email, firstName, school) => signUpLearner(t, learnerPayload({
  email, firstName, lastName: 'Player', school: { name: school, grade: 9, className: '9A' }, sport: null,
}));

before(async () => {
  t = await startTestApp();
  const basketball = (name, school) => ({ school, team: { name, level: '1st_team', sport: 'Basketball' } });
  coachA = await signUpCoach(t, { email: 'a@example.com', firstName: 'Thandi', ...basketball('Alpha Boys', 'Alpha High') });
  coachB = await signUpCoach(t, { email: 'b@example.com', ...basketball('Bravo Boys', 'Bravo High') });
  member = await makeLearner('member@example.com', 'Lee', 'Alpha High');
  schoolmate = await makeLearner('mate@example.com', 'Sam', 'Alpha High');
  outsider = await makeLearner('out@example.com', 'Oz', 'Zulu High');
  const mine = async (coach) => (await t.api('GET', '/api/teams?mine=true', undefined, coach.token)).body.teams[0];
  teamA = await mine(coachA);
  teamB = await mine(coachB);
});
after(async () => { await t.stop(); });

test('questions are matched to what they ask about', () => {
  const cases = {
    'When do we play next?': 'next',
    "What's my next match?": 'next',
    'hi, who are we playing next': 'next',
    "What's on this week?": 'fixtures',
    'any games tomorrow': 'fixtures',
    'Latest results': 'results',
    'How did we do last time?': 'results',
    'Where are we on the log?': 'standings',
    'How is our season going?': 'record',
    'What needs my attention?': 'tasks',
    'How do I record the result': 'tasks',
    'Is the score live?': 'live',
    'Submit lineup': 'lineup',
    'How is the squad?': 'squad',
    'Which teams am I on?': 'myTeams',
    'Hello!': 'greeting',
    'thanks a lot': 'thanks',
    'what can you do': 'help',
    'Plan a training session': 'unknown',
  };
  for (const [message, intent] of Object.entries(cases)) assert.equal(detectIntent(message), intent, message);
  assert.equal(detectPeriod('games today?'), 'today');
  assert.equal(detectPeriod('this weekend'), 'weekend');
  assert.equal(detectPeriod("what's on"), 'week');
});

test('the chat needs a message, and a valid login when one is sent', async () => {
  assert.equal((await t.api('POST', '/api/assistant/chat', { message: 'hi' }, 'not-a-token')).status, 401);
  const empty = await ask('   ', coachA);
  assert.equal(empty.status, 400);
  assert.equal((await ask('x'.repeat(501), coachA)).status, 400);
});

test('small talk and unknown questions get a friendly reply and suggestions', async () => {
  const hi = await ask('Hello', coachA);
  assert.equal(hi.status, 200);
  assert.equal(hi.body.intent, 'greeting');
  assert.match(hi.body.reply, /Hey Thandi!/);
  assert.ok(hi.body.suggestions.includes('What needs my attention?'), 'coaches get coach suggestions');
  assert.deepEqual(hi.body.actions, [], 'small talk has no buttons');

  const odd = await ask('Plan a 90 minute training session', member);
  assert.equal(odd.body.intent, 'unknown');
  assert.match(odd.body.reply, /not sure/);
  assert.ok(odd.body.suggestions.includes('When do we play next?'), 'learners get learner suggestions');
});

test('with no fixtures yet, answers say so instead of failing', async () => {
  for (const message of ['When do we play next?', 'Latest results', 'Where are we on the log?', 'How is our season going?']) {
    const res = await ask(message, coachA);
    assert.equal(res.status, 200, message);
  }
  assert.match((await ask('next match?', coachA)).body.reply, /No matches coming up/);
  assert.match((await ask('results', coachA)).body.reply, /No results yet/);
  assert.match((await ask('the log', coachA)).body.reply, /No log yet/);
  assert.match((await ask('What needs my attention?', coachA)).body.reply, /all caught up/);
});

test('a coach gets their real matches, results, record, log and to-dos', async () => {
  const { rows: [league] } = await t.pool.query(
    "INSERT INTO competitions (name, season) VALUES ('Schools League', '2026') RETURNING id");
  // Alpha beat Bravo 3-1, then drew 2-2 away; one Alpha home game is over with no result; one is coming up.
  await score(await fixture(teamA, teamB, hoursFromNow(-24 * 10), 'finished', league.id), 3, 1);
  await score(await fixture(teamB, teamA, hoursFromNow(-24 * 3), 'finished', league.id), 2, 2);
  const overdue = await fixture(teamA, teamB, hoursFromNow(-6), 'scheduled', league.id);
  const coming = await fixture(teamA, teamB, hoursFromNow(48), 'scheduled', league.id);

  const nextRes = (await ask("What's my next match?", coachA)).body;
  assert.deepEqual(nextRes.actions, [
    { label: 'Open match', type: 'match', fixtureId: coming },
    { label: 'Submit lineup', type: 'lineup', fixtureId: coming, teamId: teamA.id },
  ], 'the next match opens, and its missing lineup can be submitted');
  const next = nextRes.reply;
  assert.match(next, /^Your next match/);
  assert.match(next, /Alpha High Alpha Boys vs Bravo High Bravo Boys \(home · Schools League\)/);
  assert.match(next, /That's in 2 days\./);

  const results = (await ask('Latest results', coachA)).body.reply;
  assert.match(results, /2–2 Bravo High Bravo Boys · Drew/);
  assert.match(results, /3–1 Bravo High Bravo Boys · Won/);
  assert.ok(results.indexOf('Drew') < results.indexOf('Won'), 'newest first');

  assert.match((await ask('How is our season going?', coachA)).body.reply, /P2 W1 D1 L0 · win rate 50% · form WD/);
  const log = (await ask('Where are we on the log?', coachA)).body;
  assert.match(log.reply, /Schools League: Alpha High Alpha Boys 1st of 2 · 4 pts \(W1 D1 L0\)/);
  assert.deepEqual(log.actions, [{ label: 'Open Schools League', type: 'competition', competitionId: league.id }]);
  const recent = (await ask('Latest results', coachA)).body.actions;
  assert.deepEqual(recent.map((a) => [a.type, a.label]), [['match', 'Open vs Bravo High'], ['match', 'Open vs Bravo High']]);
  const second = (await ask('Where are we on the log?', coachB)).body.reply;
  assert.match(second, /2nd of 2 · 1 pt/);
  assert.match(second, /Top: Alpha High Alpha Boys on 4 pts/);

  const todo = (await ask('What needs my attention?', coachA)).body;
  assert.deepEqual(todo.actions.slice(0, 2), [
    { label: 'Record result vs Bravo High', type: 'result', fixtureId: overdue, teamId: teamA.id },
    { label: 'Submit lineup vs Bravo High', type: 'lineup', fixtureId: coming, teamId: teamA.id },
  ]);
  assert.equal(todo.actions[2].type, 'report');
  const tasks = todo.reply;
  assert.match(tasks, /^Needs your attention/);
  assert.match(tasks, /Record the result: vs Bravo High Bravo Boys/);
  assert.match(tasks, /Submit a lineup: vs Bravo High Bravo Boys/);
  assert.match(tasks, /File a match report: vs Bravo High Bravo Boys/);
  assert.ok(tasks.indexOf('Record the result') < tasks.indexOf('Submit a lineup'), 'overdue results first');

  assert.match((await ask('lineups', coachA)).body.reply, /^Lineups to submit\n• Submit a lineup/);
  assert.doesNotMatch((await ask('What needs my attention?', coachB)).body.reply, /Record the result/,
    'only the home coach records the result');
});

test('a coach sees the squad and join requests', async () => {
  await t.api('POST', `/api/teams/${teamA.id}/roster`, { userId: member.user.id, jerseyNumber: 4 }, coachA.token);
  await t.api('POST', `/api/teams/${teamA.id}/join-requests`, {}, schoolmate.token);
  assert.match((await ask('How is the squad?', coachA)).body.reply, /Alpha Boys: 1 player · 1 waiting for approval/);
  const requests = (await ask('join requests', coachA)).body;
  assert.match(requests.reply, /1 join request to review/);
  assert.deepEqual(requests.actions, [{ label: 'Review join requests', type: 'squad', teamId: teamA.id }]);
});

test("a learner on a team gets that team's answers", async () => {
  const next = await ask('When do we play next?', member);
  assert.equal(next.status, 200);
  assert.match(next.body.reply, /Alpha Boys vs Bravo High Bravo Boys/);
  assert.doesNotMatch(next.body.reply, /school's teams/);
  const mineRes = (await ask('Which teams am I on?', member)).body;
  assert.match(mineRes.reply, /^Your teams\n• Alpha High Alpha Boys/);
  assert.deepEqual(mineRes.actions, [{ label: 'Open Alpha High Alpha Boys', type: 'team', teamId: teamA.id }]);
  assert.ok(next.body.actions.every((a) => a.type !== 'lineup'), 'only coaches submit lineups');
  assert.match((await ask('lineup', member)).body.reply, /Your coach picks the lineup/);
  assert.match((await ask('What needs my attention?', member)).body.reply, /^Your next match/,
    "learners have no to-do list: they get their next match");
});

test("a learner not on a team gets their school's teams, and one with none is told what to do", async () => {
  const mateRes = (await ask('When do we play next?', schoolmate)).body;
  assert.equal(mateRes.actions.at(-1).type, 'find_schools', 'schoolmates are pointed at joining a team');
  const mate = mateRes.reply;
  assert.match(mate, /Alpha Boys/);
  assert.match(mate, /This is for your school's teams/);
  const teams = (await ask('Which teams am I on?', schoolmate)).body.reply;
  assert.match(teams, /not on a team yet/);
  assert.match(teams, /Waiting for the coach to approve:\n• Alpha Boys/);

  const out = (await ask('When do we play next?', outsider)).body;
  assert.match(out.reply, /I don't know your teams yet/);
  assert.deepEqual(out.actions.map((a) => a.type), ['find_schools', 'profile']);
});

test('without a login, it answers from public fixtures, results and leagues', async () => {
  const hi = await ask('Hello');
  assert.equal(hi.status, 200);
  assert.match(hi.body.reply, /Log in to ask about your own team/);
  assert.ok(hi.body.suggestions.includes("Who's top of the log?"), 'visitors get public suggestions');

  const week = (await ask("What's on this week?")).body;
  assert.match(week.reply, /^Matches in the next 7 days\n• .*Alpha High Alpha Boys vs Bravo High Bravo Boys/);
  assert.equal(week.actions[0].type, 'match');
  assert.equal(week.actions[0].label, 'Alpha High v Bravo High');

  const results = (await ask('Latest results')).body;
  assert.match(results.reply, /Bravo High Bravo Boys 2–2 Alpha High Alpha Boys/);
  assert.match(results.reply, /Alpha High Alpha Boys 3–1 Bravo High Bravo Boys/);

  const log = (await ask("Who's top of the log?")).body;
  assert.match(log.reply, /Schools League: Alpha High Alpha Boys on 4 pts, then Bravo High Bravo Boys on 1 pt/);
  assert.equal(log.actions[0].type, 'competition');

  assert.match((await ask('Any matches live?')).body.reply, /Nothing live right now/);
});

test('without a login, questions about "my team" offer log in and sign up', async () => {
  for (const message of ['What needs my attention?', 'How is our season going?', 'Which teams am I on?']) {
    const res = (await ask(message)).body;
    assert.match(res.reply, /^Log in to see /, message);
    assert.deepEqual(res.actions, [
      { label: 'Log in', type: 'login' },
      { label: 'Create account', type: 'signup' },
    ]);
  }
});
