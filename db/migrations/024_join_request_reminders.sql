-- Migration 024: join requests that reached their coach as a notification, so the reminders job can send
-- the ones made before coaches were notified (and only once). Safe to run more than once. Requires
-- migrations 001 to 023. Only adds a table, so the deployed version keeps working until this runs.
CREATE TABLE IF NOT EXISTS join_request_reminders (
  team_id INTEGER NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  sent_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (team_id, user_id)
);
