// Works out what a chat message to the Sportstures assistant is asking about. Pure: no database.
// The assistant understands a fixed set of questions (no AI model): each intent below is matched by
// keywords, and routes/assistant.js answers it from the database.

// In order: the first match wins, so more specific questions come before general ones
// ("next match" before "matches", "live score" before "score").
const INTENTS = [
  { intent: 'tasks', pattern: /\b(to-?do|todos?|outstanding|needs? (my )?attention|admin|tasks?|what (do|should) i (need to )?do|anything (to do|due)|record (a |the |our )?(results?|scores?))\b/ },
  { intent: 'live', pattern: /\b(live|right now|on now|currently playing|happening now)\b/ },
  { intent: 'lineup', pattern: /\b(line-?ups?|starting (xi|team|line)|team sheet|selection)\b/ },
  { intent: 'report', pattern: /\b(match reports?|reports?)\b/ },
  { intent: 'requests', pattern: /\b(join requests?|requests?|approve|approvals?|waiting to join)\b/ },
  { intent: 'standings', pattern: /\b(standings?|log|table|position|placed|rank(ing)?s?|title race|top of|league)\b/ },
  { intent: 'record', pattern: /\b(record|form|win rate|season|stats|statistics|performance|performing|how are we doing)\b/ },
  { intent: 'next', pattern: /\b(next (match|game|fixture|one)|when do we play|when are we playing|who (do|are) we play(ing)?|playing next|play next)\b/ },
  { intent: 'results', pattern: /\b(results?|last (match|game|week|weekend)|latest|how did (we|i|they) (do|play)|scores?|did we win|won|lost|beat)\b/ },
  { intent: 'fixtures', pattern: /\b(fixtures?|schedule|upcoming|this week|today|tonight|tomorrow|weekend|matches|games|calendar)\b/ },
  { intent: 'squad', pattern: /\b(squad|players|roster|team size|how many players)\b/ },
  { intent: 'myTeams', pattern: /\b(my teams?|which teams?|what teams?|join a team|am i on)\b/ },
];

const SMALL_TALK = [
  { intent: 'greeting', pattern: /^(hi+|hello|hey+|howzit|hola|sawubona|molo|dumela|yo|good (morning|afternoon|evening|day))\b/ },
  { intent: 'thanks', pattern: /\b(thanks|thank you|thx|cheers|shot|appreciate)\b/ },
  { intent: 'help', pattern: /\b(help|what can you do|what do you do|how does this work|who are you)\b/ },
];

function normalise(message) {
  return String(message || '')
    .toLowerCase()
    .replace(/[’']/g, "'")
    .replace(/[^a-z0-9' -]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

// The intent of `message`: one of the INTENTS, else greeting, thanks or help, else 'unknown'.
// A question wins over small talk, so "hi, when do we play?" is answered as a question.
function detectIntent(message) {
  const text = normalise(message);
  for (const { intent, pattern } of INTENTS) if (pattern.test(text)) return intent;
  for (const { intent, pattern } of SMALL_TALK) if (pattern.test(text)) return intent;
  return 'unknown';
}

// Which days a fixtures question is about: 'today', 'tomorrow', 'weekend' or 'week' (the next 7 days).
function detectPeriod(message) {
  const text = normalise(message);
  if (/\b(today|tonight)\b/.test(text)) return 'today';
  if (/\btomorrow\b/.test(text)) return 'tomorrow';
  if (/\bweekend\b/.test(text)) return 'weekend';
  return 'week';
}

module.exports = { detectIntent, detectPeriod, normalise };
