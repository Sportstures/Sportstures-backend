-- Migration 021: phones that receive push notifications (Firebase Cloud Messaging tokens).
-- Safe to run more than once. Requires migrations 001 to 020. Only adds a table, so the deployed
-- version keeps working until this runs.

-- One row per installed app. A token belongs to one person at a time: signing in as someone else on
-- the same phone moves it to them. Removed when the app signs out, or when Firebase says it is dead.
CREATE TABLE IF NOT EXISTS push_devices (
  id SERIAL PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token VARCHAR(4096) NOT NULL UNIQUE,
  platform VARCHAR(10) NOT NULL CHECK (platform IN ('android', 'ios')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_push_devices_user ON push_devices (user_id);
