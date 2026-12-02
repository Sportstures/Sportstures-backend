// The learner's feed (GET /api/fixtures?favorites=true) always has their own school's matches, whatever
// favourites they picked.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startTestApp, signUpCoach, signUpLearner, learnerPayload } = require('./helpers/setup');

let t;
let alpha, bravo, charlie, delta; // teams
let learner, other;

const learnerAt = (email, firstName, school) => signUpLearner(t, learnerPayload({
  email, firstName, lastName: 'Learner', school: { name: school, grade: 10, className: '10A' }, sport: null,
}));
const mineTeam = async (coach) => (await t.api('GET', '/api/teams?mine=true', undefined, coach.token)).body.teams[0];
const feed = async (who) => {
  const res = await t.api('GET', '/api/fixtures?favorites=true&limit=100', undefined, who.token);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return res.body.fixtures.map((f) => `${f.homeTeam.name} v ${f.awayTeam.name}`);
};

before(async () => {
  t = await startTestApp();
  const team = (email, name, school, sport) => signUpCoach(t, { email, school, team: { name, level: '1st_team', sport } });
  const coaches = [
    await team('fa@example.com', 'Alpha FC', 'Alpha High', 'Football'),
    await team('fb@example.com', 'Bravo FC', 'Bravo High', 'Football'),
    await team('fc@example.com', 'Charlie RFC', 'Charlie High', 'Rugby'),
    await team('fd@example.com', 'Delta RFC', 'Delta High', 'Rugby'),
  ];
  [alpha, bravo, charlie, delta] = await Promise.all(coaches.map(mineTeam));
  const schedule = async (coach, home, away, day) => {
    const res = await t.api('POST', '/api/fixtures', {
      homeTeamId: home.id, awayTeamId: away.id, matchDate: `2099-05-${day}T10:00:00+02:00`,
    }, coach.token);
    assert.equal(res.status, 201, JSON.stringify(res.body));
  };
  await schedule(coaches[0], alpha, bravo, 10); // my school (Alpha High)
  await schedule(coaches[2], charlie, delta, 11); // rugby, someone else's
  await schedule(coaches[1], bravo, alpha, 12); // my school, away

  learner = await learnerAt('me@example.com', 'Mo', 'Alpha High');
  other = await learnerAt('other@example.com', 'Oli', 'Echo High');
});

after(async () => {
  await t.stop();
});

test("with only another sport picked, my school's matches still show", async () => {
  const picked = await t.api('PUT', '/api/me/favorites/sports/rugby', undefined, learner.token);
  assert.ok([200, 201, 204].includes(picked.status), JSON.stringify(picked.body));
  const matches = await feed(learner);
  assert.ok(matches.includes('Charlie RFC v Delta RFC'), 'the favourite sport');
  assert.ok(matches.includes('Alpha FC v Bravo FC'), 'my school at home');
  assert.ok(matches.includes('Bravo FC v Alpha FC'), 'my school away');
});

test('with nothing picked, everything shows as before', async () => {
  assert.equal((await feed(other)).length, 3);
});

test("another school's learner with a sport picked doesn't get my school's matches", async () => {
  await t.api('PUT', '/api/me/favorites/sports/rugby', undefined, other.token);
  assert.deepEqual(await feed(other), ['Charlie RFC v Delta RFC']);
});
