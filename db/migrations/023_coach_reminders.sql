-- Migration 023: reminders to coaches for what needs their attention (submit a lineup, record a
-- result, file a match report), and their setting. Safe to run more than once. Requires migrations
-- 001 to 022. Only adds, so the deployed version keeps working until this runs.

ALTER TABLE notification_settings ADD COLUMN IF NOT EXISTS coach_reminders BOOLEAN NOT NULL DEFAULT TRUE;

-- One row per reminder sent, so each one goes out once per match, team and kind.
CREATE TABLE IF NOT EXISTS coach_reminders (
  fixture_id INTEGER NOT NULL REFERENCES fixtures(id) ON DELETE CASCADE,
  team_id INTEGER NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  kind VARCHAR(20) NOT NULL CHECK (kind IN ('lineup', 'result', 'report')),
  sent_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (fixture_id, team_id, kind)
);
