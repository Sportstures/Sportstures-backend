# Tests

```
npm test
```

Needs Node 18 or newer and PostgreSQL running, with `DB_USER`, `DB_PASSWORD`, `DB_HOST` and `DB_PORT` set in `.env`.
Takes about 20 seconds.

## What happens

Each test file creates its **own temporary database** (named `sportstures_test_...`), builds it like a fresh
install (`db/schema.sql` plus every file in `db/migrations`, in name order), runs the real app against it, and
drops it afterwards. **Your real `sportstures` database is never touched.** Emails are not sent; the tests read
the verification codes directly.

| File | Covers |
|---|---|
| `auth.test.js` | Learner and coach signup, email verification, login, refresh tokens, logout, validation, permissions |
| `teams-fixtures.test.js` | Teams, competitions, fixtures: permissions, filters, time zones, database constraints |
| `results.test.js`, `standings.test.js` | Recording results, league tables, team records, match reports |
| `results-page.test.js` | The Results screen: day groups in South African time, summary, filters, paging, school standings |
| `rankings.test.js`, `rankings-page.test.js` | Ranking points maths; the Rankings screen: schools, teams, athletes, regions, trends, filters, overview |
| `competitions.test.js`, `competitions-page.test.js` | Competition cards: status, region, age group, rounds, leader or champion; tabs, following, editing |
| `find-schools.test.js` | The Find Schools search, filter chips, school records, my school and the school page |
| `favorites.test.js` | Sports catalogue and categories, favourite sports and teams, the favourites feed |
| `roster.test.js` | Joining teams, approvals, jersey numbers, roster privacy |
| `lineups.test.js` | Submitting lineups, roster checks, lineup privacy, locking |
| `public-reads.test.js` | Which routes need no login, and which stay private |
| `schools.test.js` | School province and town, the schools endpoints, who can edit them |
| `seed-demo.test.js` | The demo data script: contents, repeatable, reset leaves real data alone |
| `coach-fixture-management.test.js` | Either coach edits, postpones and cancels a fixture; the other coach is told; each sets their own lineup |
| `live-match-notifications.test.js` | Learners hear about kick-off, goals once they count, and goals ruled out; not pending or disputed ones |
| `live-scoring.test.js` | Starting a match, adding goals, the other coach confirming or disputing, full time, permissions |
| `my-school-feed.test.js` | A learner's feed always has their own school's matches, whatever favourites they picked |
| `coach-reminders.test.js` | Reminders to submit lineups, record results and file reports: who gets them, once each, the setting, the secret |
| `coach-join-alerts.test.js` | Coaches hear about join requests and players leaving; the coach's view of a learner's profile and who may see it |
| `team-change-notifications.test.js` | Players hear about team edits, their jersey number or position, and being left out of a lineup or it being withdrawn |
| `push-notifications.test.js` | Registering phones and browsers, pushing each notification to them, settings, shared phones, dead tokens |
| `match-invitations.test.js` | Inviting another school's team to a match: accept creates the fixture, decline, withdraw, expiry, permissions, notifications |
| `assistant.test.js` | The Sportstures assistant chat: which question is which, answers from real fixtures, results, the log and the coach's to-dos, for coaches, team members and schoolmates |
| `coach-dashboard.test.js` | The coach home summary: squad, record, next match, action items |
| `migrations.test.js` | A fresh install works, migrations can be re-run, old users move to the roles table |

## Adding tests when you add a feature

1. Copy the top of an existing test file (`startTestApp()` in `before`, `t.stop()` in `after`).
2. Use `t.api(method, url, body, token)` to call the API, and `t.pool.query(...)` to look at the database.
3. Helpers in `helpers/setup.js` create verified users: `signUpLearner`, `signUpCoach`, `makeAdmin`.
4. When you fix a bug, add a test that fails without the fix (see the `REGRESSION` test in `auth.test.js`).

## If a test run is killed

A killed run can leave a database named `sportstures_test_...` behind. It is safe to drop in pgAdmin.
