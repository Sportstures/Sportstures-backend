// The Sportstures assistant chat, mounted at /api/assistant. No AI model and no outside service: it
// recognises a fixed set of questions (utils/assistantIntents.js) and answers them from the database.
// Signed in, about the asker's own teams. Coaches: the teams they coach. Learners: the teams they play
// for, or their school's teams when they're not on one yet. Not signed in (the app's public landing
// page): about everyone's public fixtures, results and leagues, with buttons to log in for the rest.
//
// Replies are plain text in the app's chat format: the first line is a heading, "•" lines are a list.
const express = require('express');
const { body } = require('express-validator');
const pool = require('../../db/config');
const validate = require('../middleware/validate');
const { optionalAuthenticate } = require('../middleware/auth');
const { assistantLimiter } = require('../middleware/rateLimits');
const { FIXTURE_SELECT, FIXTURE_FROM, mapFixture, FULL_TEAM_SELECT, mapFullTeam } = require('../utils/serializers');
const { teamRecord } = require('../utils/standings');
const { MATCH_WINDOW, actionItems } = require('../utils/coachTasks');
const { competitionTable } = require('../utils/competitionTable');
const { detectIntent, detectPeriod } = require('../utils/assistantIntents');

const router = express.Router();

const ZONE = 'Africa/Johannesburg';
const MAX_TEAMS = 5; // teams named in one answer
const MAX_ROWS = 5; // fixtures or results listed in one answer

const SUGGESTIONS = {
  coach: ["What's my next match?", 'What needs my attention?', 'How did we do last time?',
    'Where are we on the log?', 'How is our season going?', 'How is the squad?'],
  learner: ['When do we play next?', "What's on this week?", 'Latest results',
    'Where are we on the log?', 'How is our season going?', 'Which teams am I on?'],
  public: ["What's on this week?", 'Any matches live?', 'Latest results', "Who's top of the log?",
    'What can you do?'],
};

// ------------------------------------------------------------------ formatting

const dayFormat = new Intl.DateTimeFormat('en-ZA', { timeZone: ZONE, weekday: 'short', day: 'numeric', month: 'short' });
const timeFormat = new Intl.DateTimeFormat('en-ZA', { timeZone: ZONE, hour: '2-digit', minute: '2-digit', hour12: false });
const isoDay = new Intl.DateTimeFormat('en-CA', { timeZone: ZONE, year: 'numeric', month: '2-digit', day: '2-digit' });
const weekday = new Intl.DateTimeFormat('en-US', { timeZone: ZONE, weekday: 'short' });

const when = (date) => `${dayFormat.format(new Date(date))}, ${timeFormat.format(new Date(date))}`;
const dayOf = (date) => isoDay.format(new Date(date)); // YYYY-MM-DD in South Africa

// "Jeppe High U/16" style: the school, then the team's own name unless it already names the school.
function teamName(team) {
  if (!team) return 'TBC';
  const school = team.school && team.school.name;
  if (!school || team.name.toLowerCase().includes(school.toLowerCase())) return team.name;
  return `${school} ${team.name}`;
}

const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

// One fixture as a list row, from the point of view of `mine` (a Set of team ids).
function fixtureLine(f, mine) {
  const home = mine.has(f.homeTeam.id);
  const ours = home ? f.homeTeam : f.awayTeam;
  const theirs = home ? f.awayTeam : f.homeTeam;
  const where = [home ? 'home' : 'away', f.venue, f.competition && f.competition.name].filter(Boolean).join(' · ');
  const live = f.status === 'live' ? ' 🔴 LIVE' : '';
  return `• ${when(f.matchDate)} — ${teamName(ours)} vs ${teamName(theirs)} (${where})${live}`;
}

// One finished fixture as a list row with the score and Won/Lost/Drew for our side.
function resultLine(f, mine) {
  const s = f.score;
  if (!s) return `• ${dayFormat.format(new Date(f.matchDate))} — ${teamName(f.homeTeam)} vs ${teamName(f.awayTeam)}: no score yet`;
  const home = mine.has(f.homeTeam.id);
  const us = home ? s.home : s.away;
  const them = home ? s.away : s.home;
  const outcome = us > them ? 'Won' : us < them ? 'Lost' : 'Drew';
  return `• ${dayFormat.format(new Date(f.matchDate))} — ${teamName(home ? f.homeTeam : f.awayTeam)} ${us}–${them} `
    + `${teamName(home ? f.awayTeam : f.homeTeam)} · ${outcome}`;
}

// ------------------------------------------------------------------ data

// The teams an answer is about, and how to describe them.
async function teamsFor(user) {
  const load = async (where, params) => (await pool.query(
    `${FULL_TEAM_SELECT} WHERE ${where} ORDER BY t.id LIMIT ${MAX_TEAMS}`, params)).rows.map(mapFullTeam);

  if (user.role === 'coach') {
    return { teams: await load('t.coach_id = $1', [user.id]), scope: 'coach' };
  }
  const own = await load(
    "t.id IN (SELECT team_id FROM team_members WHERE user_id = $1 AND status = 'active')", [user.id]);
  if (own.length) return { teams: own, scope: 'member' };
  const school = await load(
    't.school_id = (SELECT school_id FROM learner_profiles WHERE user_id = $1)', [user.id]);
  return { teams: school, scope: school.length ? 'school' : 'none' };
}

async function fixtures(where, params, { order = 'ASC', limit = MAX_ROWS } = {}) {
  const { rows } = await pool.query(
    `SELECT ${FIXTURE_SELECT} ${FIXTURE_FROM}
      WHERE (f.home_team_id = ANY($1::int[]) OR f.away_team_id = ANY($1::int[])) AND ${where}
      ORDER BY f.match_date ${order}, f.id ${order} LIMIT ${limit}`,
    params
  );
  return rows.map(mapFixture);
}

const upcoming = (ids, limit) => fixtures(
  `f.status IN ('scheduled', 'live') AND f.match_date >= now() - ${MATCH_WINDOW}`, [ids], { limit });

// ------------------------------------------------------------------ actions

// Buttons under a reply that open a screen in the app. Each is
//   { label, type, fixtureId?, teamId?, competitionId? }
// with type one of: match, lineup, result, report, squad, team, competition, find_schools, profile,
// login, signup.
const MAX_ACTIONS = 4;

const shortName = (team) => (team && team.school && team.school.name) || (team && team.name) || 'TBC';
const opponentOf = (f, mine) => (mine.has(f.homeTeam.id) ? f.awayTeam : f.homeTeam);

const matchAction = (f, mine, label) => ({
  label: label || `Open vs ${shortName(opponentOf(f, mine))}`, type: 'match', fixtureId: f.id,
});
const teamAction = (team) => ({ label: `Open ${teamName(team)}`, type: 'team', teamId: team.id });
const FIND_SCHOOLS = { label: 'Find Schools', type: 'find_schools' };
const EDIT_PROFILE = { label: 'Edit profile', type: 'profile' };

// The button for a coach's "Needs attention" item.
function taskAction(item, team) {
  if (item.type === 'review_join_requests') return { label: 'Review join requests', type: 'squad', teamId: team.id };
  const opponent = shortName(item.fixture.homeTeam.id === team.id ? item.fixture.awayTeam : item.fixture.homeTeam);
  const [verb, type] = {
    submit_lineup: ['Submit lineup', 'lineup'],
    record_result: ['Record result', 'result'],
    file_report: ['File report', 'report'],
  }[item.type];
  return { label: `${verb} vs ${opponent}`, type, fixtureId: item.fixture.id, teamId: team.id };
}

// A reply: its text and the buttons that go with it.
const say = (lines, actions = []) => ({
  text: Array.isArray(lines) ? lines.join('\n') : lines,
  actions: actions.slice(0, MAX_ACTIONS),
});

// ------------------------------------------------------------------ answers

// Each answer gets ({ user, teams, ids, mine, scope, message }) and returns say(text, actions).
const answers = {
  async next({ user, ids, mine }) {
    const [f, after] = await upcoming(ids, 2);
    if (!f) return say('No matches coming up\nThere are no fixtures scheduled for your teams yet.');
    const lines = [f.status === 'live' ? 'Playing right now 🔴' : 'Your next match', fixtureLine(f, mine)];
    if (f.status !== 'live') {
      const days = Math.round((new Date(dayOf(f.matchDate)) - new Date(dayOf(new Date()))) / 86400000);
      lines.push(days === 0 ? "That's today. Good luck! 💪" : days === 1 ? "That's tomorrow." : `That's in ${days} days.`);
    }
    if (after) lines.push('', 'After that:', fixtureLine(after, mine));

    const actions = [matchAction(f, mine, 'Open match')];
    const ours = mine.has(f.homeTeam.id) ? f.homeTeam : f.awayTeam;
    const lineupIn = mine.has(f.homeTeam.id) ? f.lineupSubmitted.home : f.lineupSubmitted.away;
    if (user.role === 'coach' && f.status === 'scheduled' && !lineupIn) {
      actions.push({ label: 'Submit lineup', type: 'lineup', fixtureId: f.id, teamId: ours.id });
    }
    if (after) actions.push(matchAction(after, mine));
    return say(lines, actions);
  },

  async fixtures({ ids, mine, message }) {
    const period = detectPeriod(message);
    const today = dayOf(new Date());
    const tomorrow = dayOf(new Date(Date.now() + 86400000));
    const soon = await fixtures(
      `f.status IN ('scheduled', 'live') AND f.match_date >= now() - ${MATCH_WINDOW}
         AND f.match_date < now() + interval '8 days'`, [ids], { limit: 20 });
    const picked = soon.filter((f) => {
      const day = dayOf(f.matchDate);
      if (period === 'today') return day === today;
      if (period === 'tomorrow') return day === tomorrow;
      if (period === 'weekend') return ['Sat', 'Sun'].includes(weekday.format(new Date(f.matchDate)));
      return true;
    }).slice(0, MAX_ROWS);

    const label = { today: 'today', tomorrow: 'tomorrow', weekend: 'this weekend', week: 'in the next 7 days' }[period];
    if (picked.length) {
      return say([`Your matches ${label}`, ...picked.map((f) => fixtureLine(f, mine))],
        picked.map((f) => matchAction(f, mine)));
    }
    const later = await upcoming(ids, 1);
    return say([`No matches ${label}`,
      later.length ? `Your next one is:\n${fixtureLine(later[0], mine)}` : 'There are no fixtures scheduled for your teams yet.',
    ], later.map((f) => matchAction(f, mine, 'Open match')));
  },

  async live({ ids, mine }) {
    const now = await fixtures("f.status = 'live'", [ids]);
    if (!now.length) return say('Nothing live right now\nNone of your teams are playing at the moment.');
    return say(['Live now 🔴', ...now.map((f) => {
      const s = f.score || { home: 0, away: 0 };
      return `• ${teamName(f.homeTeam)} ${s.home}–${s.away} ${teamName(f.awayTeam)}`;
    })], now.map((f) => matchAction(f, mine, now.length === 1 ? 'Watch live' : undefined)));
  },

  async results({ ids, mine }) {
    const recent = await fixtures("f.status = 'finished'", [ids], { order: 'DESC', limit: MAX_ROWS });
    if (!recent.length) return say('No results yet\nYour teams have no finished matches yet.');
    return say(['Latest results', ...recent.map((f) => resultLine(f, mine))], recent.map((f) => matchAction(f, mine)));
  },

  async record({ teams, ids }) {
    const { rows } = await pool.query(
      `SELECT f.home_team_id, f.away_team_id, sc.home_team_score, sc.away_team_score
         FROM fixtures f JOIN scores sc ON sc.fixture_id = f.id
        WHERE f.status = 'finished' AND (f.home_team_id = ANY($1::int[]) OR f.away_team_id = ANY($1::int[]))
        ORDER BY f.match_date, f.id`, [ids]);
    const finished = rows.map((r) => ({
      homeTeamId: r.home_team_id, awayTeamId: r.away_team_id, homeScore: r.home_team_score, awayScore: r.away_team_score,
    }));
    const lines = ['Season so far'];
    for (const team of teams) {
      const r = teamRecord(team.id, finished);
      if (!r.played) { lines.push(`• ${teamName(team)}: no results yet`); continue; }
      lines.push(`• ${teamName(team)}: P${r.played} W${r.won} D${r.drawn} L${r.lost}`
        + ` · win rate ${r.winRate}% · form ${r.form.join('')}`);
    }
    return say(lines, teams.map(teamAction));
  },

  async standings({ ids, mine }) {
    const { rows: comps } = await pool.query(
      `SELECT c.* FROM competitions c
        WHERE c.id IN (SELECT competition_id FROM fixtures
                        WHERE status <> 'cancelled' AND (home_team_id = ANY($1::int[]) OR away_team_id = ANY($1::int[])))
        ORDER BY c.id DESC LIMIT 3`, [ids]);
    if (!comps.length) {
      return say("No log yet\nYour teams aren't in a league or cup yet, so there's no table to show. Ask me about your results instead.");
    }
    const lines = ['Where you stand'];
    for (const comp of comps) {
      const table = await competitionTable(comp);
      const leader = table[0];
      for (const row of table.filter((r) => mine.has(r.team.id))) {
        lines.push(`• ${comp.name}: ${teamName(row.team)} ${ordinal(row.position)} of ${table.length}`
          + ` · ${plural(row.points, 'pt')} (W${row.won} D${row.drawn} L${row.lost})`);
      }
      if (leader && !mine.has(leader.team.id) && leader.played) {
        lines.push(`  Top: ${teamName(leader.team)} on ${plural(leader.points, 'pt')}`);
      }
    }
    return say(lines, comps.map((c) => ({ label: `Open ${c.name}`, type: 'competition', competitionId: c.id })));
  },

  async tasks(ctx) {
    const { user, teams } = ctx;
    if (user.role !== 'coach') return answers.next(ctx);
    const lines = ['Needs your attention'];
    const actions = [];
    for (const team of teams) {
      for (const item of await actionItems(team.id)) {
        lines.push(taskLine(item, team));
        actions.push(taskAction(item, team));
      }
    }
    if (lines.length === 1) return say("You're all caught up ✅\nNo lineups, results, reports or join requests waiting.");
    return say(lines.slice(0, 1 + MAX_ROWS * 2), actions);
  },

  async lineup(ctx) {
    if (ctx.user.role !== 'coach') {
      const next = await answers.next(ctx);
      return say(`${next.text}\n\nYour coach picks the lineup. It shows on the match page once it's in.`, next.actions);
    }
    return focusedTasks(ctx, 'submit_lineup', 'Lineups to submit', 'Every lineup for the next 7 days is in ✅');
  },

  async report(ctx) {
    if (ctx.user.role !== 'coach') return answers.results(ctx);
    return focusedTasks(ctx, 'file_report', 'Match reports to file', 'No match reports waiting ✅');
  },

  async requests(ctx) {
    if (ctx.user.role !== 'coach') return answers.myTeams(ctx);
    return focusedTasks(ctx, 'review_join_requests', 'Join requests', 'No one is waiting to join ✅');
  },

  async squad(ctx) {
    if (ctx.user.role !== 'coach') return answers.myTeams(ctx);
    const lines = ['Your squad'];
    for (const team of ctx.teams) {
      const waiting = (await pool.query(
        "SELECT count(*)::int AS n FROM team_members WHERE team_id = $1 AND status = 'pending'", [team.id])).rows[0].n;
      lines.push(`• ${teamName(team)}: ${plural(team.playerCount, 'player')}`
        + (waiting ? ` · ${waiting} waiting for approval` : ''));
    }
    return say(lines, ctx.teams.map((t) => ({ label: 'Open squad', type: 'squad', teamId: t.id })));
  },

  async myTeams({ user, teams, scope }) {
    if (user.role === 'coach') return say(['Your teams', ...teams.map((t) => `• ${teamName(t)}`)], teams.map(teamAction));
    const { rows: pending } = await pool.query(
      `SELECT t.name FROM team_members tm JOIN teams t ON t.id = tm.team_id
        WHERE tm.user_id = $1 AND tm.status = 'pending' ORDER BY t.name`, [user.id]);
    const lines = [];
    const actions = [];
    if (scope === 'member') {
      lines.push('Your teams', ...teams.map((t) => `• ${teamName(t)}`));
      actions.push(...teams.map(teamAction));
    } else {
      lines.push("You're not on a team yet", 'Find your school in Find Schools and ask to join a team.');
      actions.push(FIND_SCHOOLS);
    }
    if (pending.length) lines.push('', 'Waiting for the coach to approve:', ...pending.map((t) => `• ${t.name}`));
    return say(lines, actions);
  },
};

function ordinal(n) {
  const s = ['th', 'st', 'nd', 'rd'];
  const v = n % 100;
  return `${n}${s[(v - 20) % 10] || s[v] || s[0]}`;
}

function taskLine(item, team) {
  if (item.type === 'review_join_requests') {
    return `• ${teamName(team)}: ${plural(item.count, 'join request')} to review`;
  }
  const f = item.fixture;
  const opponent = teamName(f.homeTeam.id === team.id ? f.awayTeam : f.homeTeam);
  const what = { submit_lineup: 'Submit a lineup', record_result: 'Record the result', file_report: 'File a match report' }[item.type];
  return `• ${what}: vs ${opponent} (${when(f.matchDate)})`;
}

async function focusedTasks({ teams }, type, heading, none) {
  const lines = [heading];
  const actions = [];
  for (const team of teams) {
    for (const item of await actionItems(team.id)) {
      if (item.type !== type) continue;
      lines.push(taskLine(item, team));
      actions.push(taskAction(item, team));
    }
  }
  return lines.length === 1 ? say(none) : say(lines.slice(0, 1 + MAX_ROWS), actions);
}

// Answers that need no teams.
function smallTalk(intent, user) {
  const name = user.first_name || user.firstName;
  const coach = user.role === 'coach';
  const topics = coach
    ? 'your next match, what needs your attention (lineups, results, reports, join requests), results, your season record, the log and your squad'
    : 'your next match, fixtures this week, results, your season record, the log and your teams';
  switch (intent) {
    case 'greeting': return `Hey${name ? ` ${name}` : ''}! 👋\nI can tell you about ${topics}. What would you like to know?`;
    case 'thanks': return 'Any time! 🙌\nAsk me whenever you need fixtures, results or the log.';
    case 'help': return `What I can help with\nI answer from your real Sportstures data. Ask me about ${topics}.`;
    default: return `I'm not sure about that one 🤔\nI can tell you about ${topics}. Try one of the suggestions below.`;
  }
}

// ------------------------------------------------------------------ not signed in

const LOG_IN = { label: 'Log in', type: 'login' };
const SIGN_UP = { label: 'Create account', type: 'signup' };

// Fixtures for everyone (FIXTURE_SELECT rows, mapped), by kick-off.
async function publicFixtures(where, { order = 'ASC', limit = MAX_ROWS } = {}) {
  const { rows } = await pool.query(
    `SELECT ${FIXTURE_SELECT} ${FIXTURE_FROM} WHERE ${where}
      ORDER BY f.match_date ${order}, f.id ${order} LIMIT ${limit}`);
  return rows.map(mapFixture);
}

const vs = (f) => `${teamName(f.homeTeam)} vs ${teamName(f.awayTeam)}`;
const openMatch = (f) => ({ label: `${shortName(f.homeTeam)} v ${shortName(f.awayTeam)}`, type: 'match', fixtureId: f.id });

const publicAnswers = {
  async fixtures({ message }) {
    const period = detectPeriod(message);
    const today = dayOf(new Date());
    const tomorrow = dayOf(new Date(Date.now() + 86400000));
    const soon = (await publicFixtures(
      `f.status IN ('scheduled', 'live') AND f.match_date >= now() - ${MATCH_WINDOW}
         AND f.match_date < now() + interval '8 days'`, { limit: 40 }))
      .filter((f) => {
        const day = dayOf(f.matchDate);
        if (period === 'today') return day === today;
        if (period === 'tomorrow') return day === tomorrow;
        if (period === 'weekend') return ['Sat', 'Sun'].includes(weekday.format(new Date(f.matchDate)));
        return true;
      }).slice(0, MAX_ROWS);
    const label = { today: 'today', tomorrow: 'tomorrow', weekend: 'this weekend', week: 'in the next 7 days' }[period];
    if (soon.length) {
      return say([`Matches ${label}`, ...soon.map((f) => {
        const where = [f.venue, f.competition && f.competition.name].filter(Boolean).join(' · ');
        return `• ${when(f.matchDate)} — ${vs(f)}${where ? ` (${where})` : ''}${f.status === 'live' ? ' 🔴 LIVE' : ''}`;
      })], soon.map(openMatch));
    }
    const [later] = await publicFixtures(`f.status = 'scheduled' AND f.match_date >= now()`, { limit: 1 });
    return say([`No matches ${label}`,
      later ? `The next one is:\n• ${when(later.matchDate)} — ${vs(later)}` : 'There are no fixtures scheduled yet.'],
    later ? [openMatch(later)] : []);
  },

  async live() {
    const now = await publicFixtures("f.status = 'live'");
    if (!now.length) return say('Nothing live right now\nNo matches are being played at the moment.');
    return say(['Live now 🔴', ...now.map((f) => {
      const sc = f.score || { home: 0, away: 0 };
      return `• ${teamName(f.homeTeam)} ${sc.home}–${sc.away} ${teamName(f.awayTeam)}`;
    })], now.map(openMatch));
  },

  async results() {
    const recent = await publicFixtures("f.status = 'finished' AND EXISTS (SELECT 1 FROM scores x WHERE x.fixture_id = f.id)",
      { order: 'DESC' });
    if (!recent.length) return say('No results yet\nNo matches have finished yet.');
    return say(['Latest results', ...recent.map((f) => `• ${dayFormat.format(new Date(f.matchDate))} — `
      + `${teamName(f.homeTeam)} ${f.score.home}–${f.score.away} ${teamName(f.awayTeam)}`)], recent.map(openMatch));
  },

  async standings() {
    // The leagues with the most recent results.
    const { rows: comps } = await pool.query(
      `SELECT c.* FROM competitions c
         JOIN fixtures f ON f.competition_id = c.id AND f.status = 'finished'
        GROUP BY c.id ORDER BY max(f.match_date) DESC LIMIT 3`);
    if (!comps.length) return say("No log yet\nNo league has any results yet.");
    const lines = ['Top of the log'];
    for (const comp of comps) {
      const [first, second] = await competitionTable(comp);
      if (!first) continue;
      lines.push(`• ${comp.name}: ${teamName(first.team)} on ${plural(first.points, 'pt')}`
        + (second ? `, then ${teamName(second.team)} on ${plural(second.points, 'pt')}` : ''));
    }
    return say(lines, comps.map((c) => ({ label: `Open ${c.name}`, type: 'competition', competitionId: c.id })));
  },
};
publicAnswers.next = publicAnswers.fixtures;

// Questions about "my team" need a login.
const PERSONAL = {
  record: 'your season record',
  tasks: 'what needs your attention',
  lineup: 'your lineups',
  report: 'your match reports',
  requests: 'your join requests',
  squad: 'your squad',
  myTeams: 'your teams',
};

const PUBLIC_TOPICS = 'upcoming fixtures, live matches, the latest results and who is top of the log';

function publicAnswer(intent, message) {
  if (publicAnswers[intent]) return publicAnswers[intent]({ message });
  if (PERSONAL[intent]) {
    return say(`Log in to see ${PERSONAL[intent]}\nI can answer about your own team once you're signed in. `
      + `Until then, ask me about ${PUBLIC_TOPICS}.`, [LOG_IN, SIGN_UP]);
  }
  switch (intent) {
    case 'greeting':
      return say(`Hi! 👋\nI'm Sportstures AI. Ask me about ${PUBLIC_TOPICS}. Log in to ask about your own team.`);
    case 'thanks': return say('Any time! 🙌\nAsk me whenever you need fixtures, results or the log.');
    case 'help':
      return say(`What I can help with\nI answer from real Sportstures data: ${PUBLIC_TOPICS}. `
        + 'Log in and I can also tell you about your own team.', [LOG_IN, SIGN_UP]);
    default:
      return say(`I'm not sure about that one 🤔\nAsk me about ${PUBLIC_TOPICS}. Try one of the suggestions below.`);
  }
}

// ------------------------------------------------------------------ route

// POST /api/assistant/chat  { "message": "When do we play next?" }
//   -> { intent, reply, actions, suggestions }  (actions: see the top of the actions section)
// Login optional: without one, the answers are about public fixtures, results and leagues.
router.post(
  '/chat',
  assistantLimiter,
  optionalAuthenticate,
  [body('message').isString().withMessage('message must be text').trim()
    .isLength({ min: 1, max: 500 }).withMessage('message must be 1 to 500 characters')],
  validate,
  async (req, res, next) => {
    try {
      const user = req.user;
      const intent = detectIntent(req.body.message);
      if (!user) {
        const answer = await publicAnswer(intent, req.body.message);
        return res.json({
          intent, reply: answer.text, actions: answer.actions, suggestions: SUGGESTIONS.public,
        });
      }
      const suggestions = SUGGESTIONS[user.role === 'coach' ? 'coach' : 'learner'];

      let answer;
      if (!answers[intent]) {
        answer = say(smallTalk(intent, user));
      } else {
        const { teams, scope } = await teamsFor(user);
        if (!teams.length) {
          answer = user.role === 'coach'
            ? say("You don't have a team yet\nCreate your team first, then I can help with its matches.")
            : say("I don't know your teams yet\nAdd your school to your profile, or ask to join a team in Find Schools.",
              [FIND_SCHOOLS, EDIT_PROFILE]);
        } else {
          const ids = teams.map((t) => t.id);
          answer = await answers[intent]({
            user, teams, ids, mine: new Set(ids), scope, message: req.body.message,
          });
          if (scope === 'school' && !['myTeams', 'requests', 'squad'].includes(intent)) {
            answer = say(`${answer.text}\n\nThis is for your school's teams. Join a team to see just yours.`,
              [...answer.actions.slice(0, MAX_ACTIONS - 1), FIND_SCHOOLS]);
          }
        }
      }
      res.json({ intent, reply: answer.text, actions: answer.actions, suggestions });
    } catch (err) {
      next(err);
    }
  }
);

module.exports = router;
