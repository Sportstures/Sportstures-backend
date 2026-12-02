// Reminders to coaches for everything their Home's "Needs attention" list shows: a lineup to submit, a
// result to record, a match report to file, and join requests. The same rules as the dashboard
// (routes/coach.js), so what's already outstanding arrives too. Each goes out once per match, team and
// kind (coach_reminders), as an inbox notification and a push, under the coachReminders setting; join
// requests once each (join_request_reminders), under teamMembership.
//
// Run on a schedule: POST /api/internal/reminders (see routes/internal.js), or `npm run reminders`.
const pool = require('../../db/config');
const notify = require('./notifications');

// As on the coach dashboard: lineups for matches in the next week, a match is over 4 hours after
// kick-off, and reports for matches in the last 30 days.
const LINEUP_BEFORE = "interval '7 days'";
const MATCH_WINDOW = "interval '4 hours'";
const REPORT_WITHIN = "interval '30 days'";

// Marks a reminder as sent; true the first time only.
async function firstTime(fixtureId, teamId, kind) {
  const { rowCount } = await pool.query(
    `INSERT INTO coach_reminders (fixture_id, team_id, kind) VALUES ($1, $2, $3)
     ON CONFLICT DO NOTHING`,
    [fixtureId, teamId, kind]
  );
  return rowCount === 1;
}

// Rows of (fixture, team, coach) where each side of a match is a candidate.
const SIDES = `
  SELECT f.id AS fixture_id, t.id AS team_id, t.coach_id
    FROM fixtures f
    JOIN teams t ON t.id IN (f.home_team_id, f.away_team_id)
   WHERE t.coach_id IS NOT NULL`;

async function sendDueReminders() {
  let sent = 0;

  // 1. Lineups for matches in the next week that this team hasn't picked yet.
  const lineups = await pool.query(`
    ${SIDES}
      AND f.status = 'scheduled'
      AND f.match_date > now() AND f.match_date <= now() + ${LINEUP_BEFORE}
      AND NOT EXISTS (SELECT 1 FROM fixture_lineups fl WHERE fl.fixture_id = f.id AND fl.team_id = t.id)`);
  for (const r of lineups.rows) {
    if (await firstTime(r.fixture_id, r.team_id, 'lineup')) {
      sent += await notify.coachReminder('reminder_lineup', r.fixture_id, r.team_id, r.coach_id);
    }
  }

  // 2. Results: the home team's coach records the score once the match should be over.
  const results = await pool.query(`
    SELECT f.id AS fixture_id, t.id AS team_id, t.coach_id
      FROM fixtures f
      JOIN teams t ON t.id = f.home_team_id
     WHERE t.coach_id IS NOT NULL
       AND f.status IN ('scheduled', 'live')
       AND f.match_date < now() - ${MATCH_WINDOW}`);
  for (const r of results.rows) {
    if (await firstTime(r.fixture_id, r.team_id, 'result')) {
      sent += await notify.coachReminder('reminder_result', r.fixture_id, r.team_id, r.coach_id);
    }
  }

  // 3. Reports: either coach can file one once the result is in.
  const reports = await pool.query(`
    ${SIDES}
      AND f.status = 'finished'
      AND f.match_date > now() - ${REPORT_WITHIN}
      AND NOT EXISTS (SELECT 1 FROM fixture_reports fr WHERE fr.fixture_id = f.id)`);
  for (const r of reports.rows) {
    if (await firstTime(r.fixture_id, r.team_id, 'report')) {
      sent += await notify.coachReminder('reminder_report', r.fixture_id, r.team_id, r.coach_id);
    }
  }

  // 4. Join requests still waiting whose coach never heard about them (made before coaches were
  // notified, or while notifications were failing). Marked either way, so each is looked at once.
  const requests = await pool.query(`
    SELECT tm.team_id, tm.user_id
      FROM team_members tm
      JOIN teams t ON t.id = tm.team_id
     WHERE tm.status = 'pending' AND t.coach_id IS NOT NULL
       AND NOT EXISTS (SELECT 1 FROM join_request_reminders r WHERE r.team_id = tm.team_id AND r.user_id = tm.user_id)`);
  for (const r of requests.rows) {
    const { rowCount } = await pool.query(
      'INSERT INTO join_request_reminders (team_id, user_id) VALUES ($1, $2) ON CONFLICT DO NOTHING',
      [r.team_id, r.user_id]
    );
    if (rowCount !== 1) continue;
    const told = await pool.query(
      `SELECT 1 FROM notifications n JOIN teams t ON t.coach_id = n.user_id AND t.id = $1
        WHERE n.type = 'join_requested' AND n.data->>'teamId' = $1::text AND n.data->>'learnerId' = $2::text`,
      [r.team_id, r.user_id]
    );
    if (!told.rows[0]) sent += await notify.joinRequested(r.team_id, r.user_id);
  }

  return sent;
}

module.exports = { sendDueReminders };
