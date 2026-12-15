// Newsletter sign-ups: POST /api/newsletter.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startTestApp } = require('./helpers/setup');

let t;

before(async () => {
  t = await startTestApp();
});

after(async () => {
  await t.stop();
});

const subscribe = (body) => t.api('POST', '/api/newsletter', body);

test('anyone can sign up; the address is kept in lower case', async () => {
  const res = await subscribe({ email: '  Thabo@Example.com ', source: 'website' });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  assert.equal(res.body.subscribed, true);
  const { rows } = await t.pool.query('SELECT * FROM newsletter_subscribers WHERE email = $1', ['thabo@example.com']);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].source, 'website');
  assert.equal(rows[0].unsubscribed_at, null);
});

test('signing up twice keeps one row and gives the same answer', async () => {
  const first = await subscribe({ email: 'twice@example.com' });
  const second = await subscribe({ email: 'TWICE@example.com' });
  assert.equal(second.status, 201);
  assert.deepEqual(second.body, first.body);
  const { rows } = await t.pool.query("SELECT count(*)::int AS n FROM newsletter_subscribers WHERE email = 'twice@example.com'");
  assert.equal(rows[0].n, 1);
});

test('signing up again after unsubscribing puts the address back on the list', async () => {
  await subscribe({ email: 'back@example.com' });
  await t.pool.query("UPDATE newsletter_subscribers SET unsubscribed_at = now() WHERE email = 'back@example.com'");
  const res = await subscribe({ email: 'back@example.com' });
  assert.equal(res.status, 201);
  const { rows } = await t.pool.query("SELECT unsubscribed_at FROM newsletter_subscribers WHERE email = 'back@example.com'");
  assert.equal(rows[0].unsubscribed_at, null);
});

test('a missing or invalid address is refused and nothing is saved', async () => {
  const before = (await t.pool.query('SELECT count(*)::int AS n FROM newsletter_subscribers')).rows[0].n;
  for (const body of [{}, { email: 'not-an-email' }, { email: 42 }, { email: `${'a'.repeat(260)}@example.com` }]) {
    const res = await subscribe(body);
    assert.equal(res.status, 400, JSON.stringify(body));
    assert.equal(res.body.error.code, 'VALIDATION_ERROR');
  }
  const after = (await t.pool.query('SELECT count(*)::int AS n FROM newsletter_subscribers')).rows[0].n;
  assert.equal(after, before);
});
