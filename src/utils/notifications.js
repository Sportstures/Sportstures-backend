// The in-app notifications inbox (GET /api/me/notifications). Learners get match, team and lineup
// news; coaches get match invitations from other schools.
//
// Routes call the notify* functions after their change is saved. Those never throw: a failed
// notification is logged and the request still succeeds.
const pool = require('../../db/config');
const { FIXTURE_SELECT, FIXTURE_FROM, mapFixture, levelLabel } = require('./serializers');
const { pushNotifications } = require('./push');

// Each setting (a toggle in the app) and the notification types it covers.
const CATEGORIES = {
  matchResults: { column: 'match_results', types: ['match_result'] },
  // Coaches get these too, for their own team's matches: the other coach scheduled, moved or cancelled one.
  fixtureChanges: {
    column: 'fixture_changes',
    roles: ['learner', 'coach', 'admin'],
    types: ['fixture_scheduled', 'fixture_rescheduled', 'fixture_postponed', 'fixture_cancelled'],
  },
  // Anything the coach changes about the team or a player's place on it. Coaches get the other side:
  // a learner asks to join their team, or leaves it.
  teamMembership: {
    column: 'team_membership',
    roles: ['learner', 'coach', 'admin'],
    types: ['join_approved', 'join_declined', 'squad_added', 'squad_removed', 'team_updated', 'player_updated',
      'join_requested', 'player_left'],
  },
  lineupSelection: { column: 'lineup_selection', types: ['lineup_selected', 'lineup_removed'] },
  // For learners following a match: it kicked off, a goal was confirmed, or a confirmed goal was removed.
  liveMatches: { column: 'live_matches', types: ['match_started', 'goal_scored', 'goal_removed'] },
  // For coaches: another school invites their team to a match, or answers their invitation.
  matchInvitations: {
    column: 'match_invitations',
    roles: ['coach', 'admin'],
    types: ['match_invitation_received', 'match_invitation_accepted', 'match_invitation_declined', 'match_invitation_cancelled'],
  },
  // For coaches during a live match: the other coach added a goal to confirm, or disputed one of theirs.
  goalConfirmations: {
    column: 'goal_confirmations',
    roles: ['coach', 'admin'],
    types: ['goal_confirmation_needed', 'goal_disputed'],
  },
  // For coaches: what their Home's "Needs attention" shows, sent on a schedule (utils/reminders.js).
  coachReminders: {
    column: 'coach_reminders',
    roles: ['coach', 'admin'],
    types: ['reminder_lineup', 'reminder_result', 'reminder_report'],
  },
};
const CATEGORY_OF = Object.fromEntries(
  Object.entries(CATEGORIES).flatMap(([key, c]) => c.types.map((type) => [type, key]))
);

// Times in messages are South African, like the rest of the app: "Sat 22 Nov, 10:00".
const timeFormat = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Africa/Johannesburg', weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});
function when(date) {
  const p = Object.fromEntries(timeFormat.formatToParts(new Date(date)).map((x) => [x.type, x.value]));
  return `${p.weekday} ${p.day} ${p.month}, ${p.hour}:${p.minute}`;
}

const matchup = (f) => `${f.homeTeam.name} v ${f.awayTeam.name}`;

async function loadFixture(id) {
  const { rows } = await pool.query(`SELECT ${FIXTURE_SELECT} ${FIXTURE_FROM} WHERE f.id = $1`, [id]);
  return rows[0] ? mapFixture(rows[0]) : null;
}

const fixtureData = (f) => ({
  fixtureId: f.id,
  homeTeamId: f.homeTeam.id,
  awayTeamId: f.awayTeam.id,
  competitionId: f.competition ? f.competition.id : null,
});

// Saves one notification for every listed person whose setting for this type is on, and pushes it to
// their phones. Only learners receive them, unless the category names other roles.
// recipients is a SQL subquery returning user ids (with $1, $2... from recipientParams), or a list of ids.
// exceptUserId: one id, or a list of ids, who never get it (whoever caused it).
async function insert(type, { title, body, data }, recipients, recipientParams = [], exceptUserId = null) {
  const except = [].concat(exceptUserId).filter(Boolean);
  const { column, roles = ['learner'] } = CATEGORIES[CATEGORY_OF[type]];
  const list = Array.isArray(recipients);
  const params = list ? [recipients] : [...recipientParams];
  const source = list ? 'SELECT unnest($1::int[])' : recipients;
  params.push(roles, type, title, body || null, JSON.stringify(data || {}), except);
  const n = params.length;
  const { rows } = await pool.query(
    `INSERT INTO notifications (user_id, type, title, body, data)
     SELECT u.id, $${n - 4}, $${n - 3}, $${n - 2}, $${n - 1}::jsonb
       FROM users u
       JOIN roles r ON r.id = u.role_id AND r.name = ANY($${n - 5}::text[])
       LEFT JOIN notification_settings ns ON ns.user_id = u.id
      WHERE u.id IN (${source})
        AND u.id <> ALL($${n}::int[])
        AND COALESCE(ns.${column}, TRUE)
     RETURNING id, user_id`,
    params
  );
  // The same people get it on their phones too (in the background; see utils/push.js).
  pushNotifications(rows.map((r) => ({
    id: Number(r.id), userId: r.user_id, type, title, body: body || null, data: data || {},
  })));
  return rows.length;
}

// People who care about a fixture: both teams' coaches, players on either team, and anyone who
// favourites either team, follows either school or follows the competition. (insert() then keeps only
// the roles the notification type is for: coaches only get fixture changes.)
const FIXTURE_AUDIENCE = `
  SELECT coach_id FROM teams WHERE coach_id IS NOT NULL AND id = ANY($1::int[])
  UNION SELECT user_id FROM team_members WHERE status = 'active' AND team_id = ANY($1::int[])
  UNION SELECT user_id FROM user_favorite_teams WHERE team_id = ANY($1::int[])
  UNION SELECT user_id FROM user_followed_schools WHERE school_id = ANY($2::int[])
  UNION SELECT user_id FROM competition_follows WHERE competition_id = $3`;

async function toFixtureAudience(f, type, message, exceptUserId) {
  const schools = [f.homeTeam.school, f.awayTeam.school].filter(Boolean).map((s) => s.id);
  return insert(type, { ...message, data: fixtureData(f) }, FIXTURE_AUDIENCE,
    [[f.homeTeam.id, f.awayTeam.id], schools, f.competition ? f.competition.id : null], exceptUserId);
}

// Logs instead of throwing, so a notification problem never fails the request that caused it.
const safely = (fn) => async (...args) => {
  try {
    return await fn(...args);
  } catch (err) {
    console.error('Notification failed:', err.message);
    return 0;
  }
};

// ------------------------------------------------------------------ fixtures

// actorId: the person who scheduled it, or a list (an accepted match invitation leaves out both coaches,
// who already got the invitation's own notifications).
const fixtureScheduled = safely(async (fixtureId, actorId) => {
  const f = await loadFixture(fixtureId);
  if (!f) return 0;
  return toFixtureAudience(f, 'fixture_scheduled', {
    title: `New match: ${matchup(f)}`,
    body: [when(f.matchDate), f.venue, f.competition && f.competition.name].filter(Boolean).join(' · '),
  }, actorId);
});

// before: the fixture as it was (from mapFixture). Sends one notification for the most important change.
const fixtureChanged = safely(async (before, actorId) => {
  const f = await loadFixture(before.id);
  if (!f) return 0;
  if (f.status !== before.status && f.status === 'cancelled') {
    return toFixtureAudience(f, 'fixture_cancelled', { title: `Cancelled: ${matchup(f)}`, body: `Was set for ${when(before.matchDate)}` }, actorId);
  }
  if (f.status !== before.status && f.status === 'postponed') {
    return toFixtureAudience(f, 'fixture_postponed', { title: `Postponed: ${matchup(f)}`, body: `Was set for ${when(before.matchDate)}` }, actorId);
  }
  const moved = new Date(f.matchDate).getTime() !== new Date(before.matchDate).getTime();
  const newVenue = (f.venue || null) !== (before.venue || null);
  const backOn = before.status !== 'scheduled' && f.status === 'scheduled';
  if (!moved && !newVenue && !backOn) return 0;
  return toFixtureAudience(f, 'fixture_rescheduled', {
    title: `${backOn ? 'Back on' : 'Match updated'}: ${matchup(f)}`,
    body: [when(f.matchDate), f.venue].filter(Boolean).join(' · '),
  }, actorId);
});

const matchResult = safely(async (fixtureId, actorId, { corrected = false } = {}) => {
  const f = await loadFixture(fixtureId);
  if (!f || !f.score) return 0;
  return toFixtureAudience(f, 'match_result', {
    title: `${corrected ? 'Result corrected' : 'Full time'}: ${f.homeTeam.name} ${f.score.home} - ${f.score.away} ${f.awayTeam.name}`,
    body: f.competition ? f.competition.name : 'Friendly',
  }, actorId);
});

// ------------------------------------------------------------------ team membership

const MEMBERSHIP = {
  join_approved: (team) => ({ title: `You're in: ${team.name}`, body: 'Your request to join was approved.' }),
  join_declined: (team) => ({ title: `Join request declined: ${team.name}`, body: 'The coach declined your request to join.' }),
  squad_added: (team) => ({ title: `Added to ${team.name}`, body: 'Your coach added you to the squad.' }),
  squad_removed: (team) => ({ title: `Removed from ${team.name}`, body: 'Your coach removed you from the squad.' }),
};

const membership = safely(async (type, teamId, userId) => {
  const { rows: [team] } = await pool.query('SELECT id, name FROM teams WHERE id = $1', [teamId]);
  if (!team) return 0;
  return insert(type, { ...MEMBERSHIP[type](team), data: { teamId: team.id } }, [userId]);
});

// The team's active players.
const TEAM_PLAYERS = "SELECT user_id FROM team_members WHERE team_id = $1 AND status = 'active'";

// before, after: the team as mapFullTeam returns it. Tells every player what the coach changed;
// nothing is sent when nothing they would see changed.
function teamChanges(before, after) {
  const changed = (a, b) => (a ?? null) !== (b ?? null);
  const list = [];
  if (changed(before.name, after.name)) list.push(`New name: ${after.name}`);
  if (changed(before.sport && before.sport.id, after.sport && after.sport.id)) {
    list.push(after.sport ? `Sport: ${after.sport.name}` : 'Sport removed');
  }
  if (changed(before.school && before.school.id, after.school && after.school.id)) {
    list.push(after.school ? `School: ${after.school.name}` : 'School removed');
  }
  if (changed(before.level, after.level)) list.push(after.level ? `Level: ${levelLabel(after.level)}` : 'Level removed');
  if (changed(before.genderCategory, after.genderCategory)) {
    list.push(after.genderCategory ? `Category: ${after.genderCategory === 'girls' ? 'Girls' : after.genderCategory === 'boys' ? 'Boys' : 'Mixed'}` : 'Category removed');
  }
  if (changed(before.location, after.location)) list.push(after.location ? `Home ground: ${after.location}` : 'Home ground removed');
  if (changed(before.description, after.description)) list.push('New team description');
  if (changed(before.foundedYear, after.foundedYear)) list.push(after.foundedYear ? `Founded ${after.foundedYear}` : 'Founding year removed');
  if (changed(before.logoUrl, after.logoUrl)) list.push(after.logoUrl ? 'New team logo' : 'Team logo removed');
  return list;
}

const teamUpdated = safely(async (before, after, actorId) => {
  const changes = teamChanges(before, after);
  if (!changes.length) return 0;
  return insert('team_updated', {
    title: `Team updated: ${after.name}`,
    body: changes.join(' · '),
    data: { teamId: after.id },
  }, TEAM_PLAYERS, [after.id], actorId);
});

// before, after: the player's { jerseyNumber, position } on the team.
const playerUpdated = safely(async (teamId, userId, before, after) => {
  const changes = [];
  if ((before.jerseyNumber ?? null) !== (after.jerseyNumber ?? null)) {
    changes.push(after.jerseyNumber !== null && after.jerseyNumber !== undefined
      ? `Your jersey number is now ${after.jerseyNumber}` : 'Your jersey number was removed');
  }
  if ((before.position || null) !== (after.position || null)) {
    changes.push(after.position ? `Your position is now ${after.position}` : 'Your position was removed');
  }
  if (!changes.length) return 0;
  const { rows: [team] } = await pool.query('SELECT id, name FROM teams WHERE id = $1', [teamId]);
  if (!team) return 0;
  return insert('player_updated', {
    title: `${team.name}: your details changed`,
    body: changes.join(' · '),
    data: { teamId: team.id },
  }, [Number(userId)]);
});

// ------------------------------------------------------------------ join requests (for coaches)

// The team's coach hears that a learner asked to join, or left. data.learnerId opens their profile.
async function toTeamCoach(type, teamId, learnerId, message) {
  const { rows: [row] } = await pool.query(
    `SELECT t.id, t.name, t.coach_id, u.first_name, u.last_name, lp.grade, lp.class_name
       FROM teams t
       JOIN users u ON u.id = $2
       LEFT JOIN learner_profiles lp ON lp.user_id = u.id
      WHERE t.id = $1`,
    [teamId, learnerId]
  );
  if (!row || !row.coach_id) return 0;
  const name = [row.first_name, row.last_name].filter(Boolean).join(' ') || 'A learner';
  const grade = [row.grade ? `Grade ${row.grade}` : null, row.class_name].filter(Boolean).join(' ');
  return insert(type, {
    ...message(name, row.name, grade),
    data: { teamId: row.id, learnerId: Number(learnerId) },
  }, [row.coach_id], [], Number(learnerId));
}

const joinRequested = safely((teamId, learnerId) => toTeamCoach('join_requested', teamId, learnerId,
  (name, team, grade) => ({
    title: `Join request: ${name}`,
    body: [`Wants to join ${team}`, grade].filter(Boolean).join(' · '),
  })));

const playerLeft = safely((teamId, learnerId) => toTeamCoach('player_left', teamId, learnerId,
  (name, team) => ({ title: `${name} left ${team}`, body: 'They left the team in the app.' })));

// ------------------------------------------------------------------ reminders (for coaches)

const REMINDERS = {
  reminder_lineup: (f) => ({
    title: `Pick your lineup: ${matchup(f)}`,
    body: [`Kick-off ${when(f.matchDate)}`, f.venue].filter(Boolean).join(' · '),
  }),
  reminder_result: (f) => ({
    title: `Record the result: ${matchup(f)}`,
    body: `Played ${when(f.matchDate)}. The score isn't in yet.`,
  }),
  reminder_report: (f) => ({
    title: `File the match report: ${matchup(f)}`,
    body: f.score ? `Full time: ${f.homeTeam.name} ${f.score.home} - ${f.score.away} ${f.awayTeam.name}` : null,
  }),
};

// One coach's reminder about one match. data.teamId is their side; data.fixtureId opens the match.
const coachReminder = safely(async (type, fixtureId, teamId, coachUserId) => {
  const f = await loadFixture(fixtureId);
  if (!f) return 0;
  return insert(type, {
    ...REMINDERS[type](f),
    data: { ...fixtureData(f), teamId: Number(teamId) },
  }, [coachUserId]);
});

// ------------------------------------------------------------------ lineups

// players: [{ userId, role: 'starter'|'bench' }]. previous: the same for the lineup it replaced, so a
// resubmitted lineup only notifies players who are new to it or moved between starting and the bench.
const lineupSelected = safely(async (fixtureId, teamId, players, previous = []) => {
  const f = await loadFixture(fixtureId);
  if (!f) return 0;
  const team = f.homeTeam.id === teamId ? f.homeTeam : f.awayTeam;
  const before = new Map(previous.map((p) => [p.userId, p.role]));
  let sent = 0;
  for (const role of ['starter', 'bench']) {
    const ids = players.filter((p) => p.role === role && before.get(p.userId) !== role).map((p) => p.userId);
    if (!ids.length) continue;
    sent += await insert('lineup_selected', {
      title: role === 'starter' ? `You're starting: ${matchup(f)}` : `You're on the bench: ${matchup(f)}`,
      body: [team.name, when(f.matchDate), f.venue].filter(Boolean).join(' · '),
      data: { ...fixtureData(f), teamId: team.id, role },
    }, ids);
  }
  // Named before, left out now.
  const now = new Set(players.map((p) => p.userId));
  const dropped = previous.map((p) => p.userId).filter((id) => !now.has(id));
  sent += await removedFromLineup(f, team, dropped);
  return sent;
});

async function removedFromLineup(f, team, userIds, withdrawn = false) {
  if (!userIds.length) return 0;
  return insert('lineup_removed', {
    title: `${withdrawn ? 'Lineup withdrawn' : 'Not in the lineup'}: ${matchup(f)}`,
    body: [team.name, withdrawn ? 'The coach withdrew the lineup' : null, when(f.matchDate)].filter(Boolean).join(' · '),
    data: { ...fixtureData(f), teamId: team.id },
  }, userIds);
}

// The coach withdrew the whole lineup: tell everyone who was named in it.
const lineupWithdrawn = safely(async (fixtureId, teamId, userIds) => {
  const f = await loadFixture(fixtureId);
  if (!f) return 0;
  const team = f.homeTeam.id === Number(teamId) ? f.homeTeam : f.awayTeam;
  return removedFromLineup(f, team, userIds, true);
});

// ------------------------------------------------------------------ match invitations (for coaches)

const INVITATION_MESSAGES = {
  match_invitation_received: (inv) => ({
    title: `Match invitation: ${matchup(inv)}`,
    body: [`From ${inv.inviterTeam.name}`, when(inv.matchDate), inv.venue].filter(Boolean).join(' · '),
  }),
  match_invitation_accepted: (inv) => ({
    title: `Accepted: ${matchup(inv)}`,
    body: [`${inv.invitedTeam.name} accepted`, when(inv.matchDate)].join(' · '),
  }),
  match_invitation_declined: (inv) => ({
    title: `Declined: ${matchup(inv)}`,
    body: [`${inv.invitedTeam.name} declined`, inv.responseMessage].filter(Boolean).join(' · '),
  }),
  match_invitation_cancelled: (inv) => ({
    title: `Invitation withdrawn: ${matchup(inv)}`,
    body: [`${inv.inviterTeam.name} withdrew it`, when(inv.matchDate)].join(' · '),
  }),
};

// inv: a match invitation as the API returns it. Goes to one side's coach; the person who acted
// never gets their own notification.
const matchInvitation = safely(async (type, inv, recipientUserId, actorId) => {
  if (!recipientUserId) return 0;
  return insert(type, {
    ...INVITATION_MESSAGES[type](inv),
    data: { matchInvitationId: inv.id, fixtureId: inv.fixtureId, homeTeamId: inv.homeTeam.id, awayTeamId: inv.awayTeam.id },
  }, [recipientUserId], [], actorId);
});

// ------------------------------------------------------------------ live scoring (for coaches)

// goal: as GET /api/fixtures/:id/goals returns it; f: the fixture (from mapFixture).
const GOAL_MESSAGES = {
  goal_confirmation_needed: (goal, f) => ({
    title: `Confirm goal: ${goal.team.name}${goal.minute !== null ? ` (${goal.minute}')` : ''}`,
    body: [matchup(f), goal.player && goal.player.name, goal.points > 1 ? `${goal.points} points` : null].filter(Boolean).join(' · '),
  }),
  goal_disputed: (goal, f) => ({
    title: `Goal disputed: ${goal.team.name}${goal.minute !== null ? ` (${goal.minute}')` : ''}`,
    body: [matchup(f), goal.disputeReason].filter(Boolean).join(' · '),
  }),
};

const goal = safely(async (type, goalObject, fixtureId, recipientUserId, actorId) => {
  if (!recipientUserId) return 0;
  const f = await loadFixture(fixtureId);
  if (!f) return 0;
  return insert(type, {
    ...GOAL_MESSAGES[type](goalObject, f),
    data: { ...fixtureData(f), goalId: goalObject.id, teamId: goalObject.team.id },
  }, [recipientUserId], [], actorId);
});

// ------------------------------------------------------------------ live matches (for learners)

const scoreLine = (f) => `${f.homeTeam.name} ${f.score ? f.score.home : 0} - ${f.score ? f.score.away : 0} ${f.awayTeam.name}`;
const goalDetail = (g) => [g.minute !== null && g.minute !== undefined ? `${g.minute}'` : null,
  g.player && g.player.name, g.points > 1 ? `${g.points} points` : null];

const matchStarted = safely(async (fixtureId, actorId) => {
  const f = await loadFixture(fixtureId);
  if (!f) return 0;
  return toFixtureAudience(f, 'match_started', {
    title: `Kick-off: ${matchup(f)}`,
    body: [f.venue, f.competition && f.competition.name].filter(Boolean).join(' · ') || 'The match is live',
  }, actorId);
});

// goalObject: as the live scoring routes return it. Sent when a goal starts counting (confirmed), so a
// goal that is later disputed never reaches learners. The fixture's score already includes it.
const goalScored = safely(async (goalObject, fixtureId, actorId) => {
  const f = await loadFixture(fixtureId);
  if (!f || f.status !== 'live') return 0;
  return toFixtureAudience(f, 'goal_scored', {
    title: `Goal ${goalObject.team.name}: ${scoreLine(f)}`,
    body: goalDetail(goalObject).filter(Boolean).join(' · ') || null,
  }, actorId);
});

// A goal that had counted was taken away; the score has already dropped.
const goalRemoved = safely(async (goalObject, fixtureId, actorId) => {
  const f = await loadFixture(fixtureId);
  if (!f || f.status !== 'live') return 0;
  return toFixtureAudience(f, 'goal_removed', {
    title: `Goal ruled out: ${goalObject.team.name}`,
    body: [...goalDetail(goalObject), `Now ${scoreLine(f)}`].filter(Boolean).join(' · '),
  }, actorId);
});

module.exports = {
  CATEGORIES, CATEGORY_OF, fixtureScheduled, fixtureChanged, matchResult, membership, lineupSelected, matchInvitation, goal,
  matchStarted, goalScored, goalRemoved, teamUpdated, playerUpdated, lineupWithdrawn, joinRequested, playerLeft, coachReminder,
};
