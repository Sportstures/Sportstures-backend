// Reminders to coaches for what their Home's "Needs attention" list shows: a lineup to submit, a result
// to record, a match report to file. Each goes out once per match, team and kind (coach_reminders), as
// an inbox notification and a push, under the coachReminders setting.
//
// Run on a schedule: POST /api/internal/reminders (see routes/internal.js), or `npm run reminders`.
// Only recent matches get reminders, so turning this on doesn't flood coaches with old ones.
const pool = require('../../db/config');
const notify = require('./notifications');

// A lineup reminder goes out this long before kick-off, when there's still no lineup.
const LINEUP_BEFORE = "interval '48 hours'";
// A match is taken to be over this long after kick-off (as on the coach dashboard).
const MATCH_WINDOW = "interval '4 hours'";
// Results and reports only for matches this recent.
const RECENT = "interval '3 days'";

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

  // 1. Lineups for matches in the next two days that this team hasn't picked yet.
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
       AND f.match_date < now() - ${MATCH_WINDOW}
       AND f.match_date > now() - ${RECENT}`);
  for (const r of results.rows) {
    if (await firstTime(r.fixture_id, r.team_id, 'result')) {
      sent += await notify.coachReminder('reminder_result', r.fixture_id, r.team_id, r.coach_id);
    }
  }

  // 3. Reports: either coach can file one once the result is in.
  const reports = await pool.query(`
    ${SIDES}
      AND f.status = 'finished'
      AND f.match_date > now() - ${RECENT}
      AND NOT EXISTS (SELECT 1 FROM fixture_reports fr WHERE fr.fixture_id = f.id)`);
  for (const r of reports.rows) {
    if (await firstTime(r.fixture_id, r.team_id, 'report')) {
      sent += await notify.coachReminder('reminder_report', r.fixture_id, r.team_id, r.coach_id);
    }
  }

  return sent;
}

module.exports = { sendDueReminders };
