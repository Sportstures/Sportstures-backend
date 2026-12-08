// A competition's league table from the database: the Competitions screen and the assistant use it.
const pool = require('../../db/config');
const { teamSelect, teamJoins, mapTeam } = require('./serializers');
const { buildTable, resolveRules } = require('./standings');

// The rules buildTable needs, from a competitions row.
const tableRules = (r) => resolveRules({
  points: { win: r.points_win, draw: r.points_draw, loss: r.points_loss },
  tiebreakers: r.tiebreakers,
});

// `competition`: a competitions row. Every team with a non-cancelled fixture in it appears, results or not.
async function competitionTable(competition) {
  const ids = await pool.query(
    `SELECT home_team_id AS id FROM fixtures WHERE competition_id = $1 AND status <> 'cancelled'
     UNION
     SELECT away_team_id AS id FROM fixtures WHERE competition_id = $1 AND status <> 'cancelled'`,
    [competition.id]
  );
  const teamRows = ids.rows.length
    ? (await pool.query(
      `SELECT ${teamSelect('t', 't')} FROM teams t ${teamJoins('t', 't')} WHERE t.id = ANY($1::int[])`,
      [ids.rows.map((r) => r.id)]
    )).rows
    : [];

  const finished = await pool.query(
    `SELECT f.home_team_id, f.away_team_id, sc.home_team_score, sc.away_team_score
       FROM fixtures f JOIN scores sc ON sc.fixture_id = f.id
      WHERE f.competition_id = $1 AND f.status = 'finished'
      ORDER BY f.match_date, f.id`,
    [competition.id]
  );

  return buildTable(
    teamRows.map((r) => mapTeam(r, 't')),
    finished.rows.map((r) => ({
      homeTeamId: r.home_team_id,
      awayTeamId: r.away_team_id,
      homeScore: r.home_team_score,
      awayScore: r.away_team_score,
    })),
    tableRules(competition)
  );
}

module.exports = { tableRules, competitionTable };
