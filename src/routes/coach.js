// The coach's home screen in one request, mounted under /api/coach.
// Everything here is about the logged-in coach's own team.
const express = require('express');
const pool = require('../../db/config');
const { authenticate, requireRole } = require('../middleware/auth');
const {
  errorBody, mapFixture, FULL_TEAM_SELECT, mapFullTeam,
} = require('../utils/serializers');
const { teamRecord } = require('../utils/standings');
const { MATCH_WINDOW, fixtureRows: fixtures, actionItems } = require('../utils/coachTasks');

const router = express.Router();

const involvesMyTeam = '(f.home_team_id = $1 OR f.away_team_id = $1)';

// GET /api/coach/dashboard
//   team, squadSize, pendingRequests, record, nextMatch, upcoming, recentResults, actionItems
router.get('/dashboard', authenticate, requireRole('coach'), async (req, res, next) => {
  try {
    const teamRows = await pool.query(`${FULL_TEAM_SELECT} WHERE t.coach_id = $1`, [req.user.id]);
    if (!teamRows.rows[0]) {
      return res.status(404).json(errorBody('TEAM_NOT_FOUND', 'This coach does not have a team yet'));
    }
    const team = teamRows.rows[0];
    const teamId = team.t_id;

    const pending = await pool.query(
      "SELECT count(*)::int AS n FROM team_members WHERE team_id = $1 AND status = 'pending'", [teamId]);

    // Season record from every finished fixture with a score.
    const finished = await pool.query(
      `SELECT f.home_team_id, f.away_team_id, sc.home_team_score, sc.away_team_score
         FROM fixtures f JOIN scores sc ON sc.fixture_id = f.id
        WHERE f.status = 'finished' AND ${involvesMyTeam} ORDER BY f.match_date, f.id`, [teamId]);
    const record = teamRecord(teamId, finished.rows.map((r) => ({
      homeTeamId: r.home_team_id, awayTeamId: r.away_team_id, homeScore: r.home_team_score, awayScore: r.away_team_score,
    })));

    const upcomingRows = await fixtures(
      `${involvesMyTeam} AND f.status IN ('scheduled', 'live') AND f.match_date >= now() - ${MATCH_WINDOW}`,
      [teamId], { limit: 5 });
    const recentRows = await fixtures(`${involvesMyTeam} AND f.status = 'finished'`, [teamId], { order: 'DESC', limit: 5 });

    // Things that need the coach to do something.
    const items = await actionItems(teamId, pending.rows[0].n);

    const upcoming = upcomingRows.map(mapFixture);
    res.json({
      team: mapFullTeam(team),
      squadSize: team.player_count,
      pendingRequests: pending.rows[0].n,
      record,
      nextMatch: upcoming[0] || null,
      upcoming,
      recentResults: recentRows.map(mapFixture),
      actionItems: items,
    });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
