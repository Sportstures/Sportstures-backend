// What a coach needs to do for one team: the coach Home's "Needs attention" list, which the assistant
// also answers from. Same rules as the reminders (utils/reminders.js).
const pool = require('../../db/config');
const { FIXTURE_SELECT, FIXTURE_FROM, mapFixture } = require('./serializers');

// A match counts as "upcoming" until this long after kick-off, so a game in progress is still shown.
const MATCH_WINDOW = "interval '4 hours'";
const LINEUP_DUE_DAYS = 7;
const REPORT_DUE_DAYS = 30;

const involvesTeam = '(f.home_team_id = $1 OR f.away_team_id = $1)';

// Fixture rows (FIXTURE_SELECT) matching `where`, by kick-off.
async function fixtureRows(where, params, { order = 'ASC', limit = 50 } = {}) {
  const { rows } = await pool.query(
    `SELECT ${FIXTURE_SELECT} ${FIXTURE_FROM} WHERE ${where}
     ORDER BY f.match_date ${order}, f.id ${order} LIMIT ${limit}`,
    params
  );
  return rows;
}

// Players waiting for the coach to approve them.
async function pendingRequests(teamId) {
  const { rows: [row] } = await pool.query(
    "SELECT count(*)::int AS n FROM team_members WHERE team_id = $1 AND status = 'pending'", [teamId]);
  return row.n;
}

// [{ type, dueAt, fixture? , count? }], most urgent first. Types: record_result, submit_lineup,
// file_report, review_join_requests.
async function actionItems(teamId, pending) {
  const items = [];

  // 1. A lineup for each match in the next week that does not have one yet.
  const needLineup = await fixtureRows(
    `${involvesTeam} AND f.status = 'scheduled' AND f.match_date >= now()
       AND f.match_date < now() + interval '${LINEUP_DUE_DAYS} days'
       AND NOT EXISTS (SELECT 1 FROM fixture_lineups fl WHERE fl.fixture_id = f.id AND fl.team_id = $1)`,
    [teamId]);
  for (const r of needLineup) items.push({ type: 'submit_lineup', dueAt: r.match_date, fixture: mapFixture(r) });

  // 2. Results to record: matches the team hosts that should be over but have no result.
  const needResult = await fixtureRows(
    `f.home_team_id = $1 AND f.status IN ('scheduled', 'live') AND f.match_date < now() - ${MATCH_WINDOW}`,
    [teamId]);
  for (const r of needResult) items.push({ type: 'record_result', dueAt: r.match_date, fixture: mapFixture(r) });

  // 3. Reports to file for recently finished matches.
  const needReport = await fixtureRows(
    `${involvesTeam} AND f.status = 'finished' AND f.match_date > now() - interval '${REPORT_DUE_DAYS} days'
       AND NOT EXISTS (SELECT 1 FROM fixture_reports fr WHERE fr.fixture_id = f.id)`,
    [teamId], { order: 'DESC' });
  for (const r of needReport) items.push({ type: 'file_report', dueAt: r.match_date, fixture: mapFixture(r) });

  // 4. Players waiting to be approved.
  const waiting = pending === undefined ? await pendingRequests(teamId) : pending;
  if (waiting > 0) items.push({ type: 'review_join_requests', dueAt: null, count: waiting });

  // Most urgent first: results already overdue, then by date, then requests (no date).
  const rank = { record_result: 0, submit_lineup: 1, file_report: 2, review_join_requests: 3 };
  items.sort((a, b) => rank[a.type] - rank[b.type] || new Date(a.dueAt || 0) - new Date(b.dueAt || 0));
  return items;
}

module.exports = { MATCH_WINDOW, fixtureRows, pendingRequests, actionItems };
