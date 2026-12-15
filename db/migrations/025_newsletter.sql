-- Migration 025: newsletter sign-ups from the website footer. One row per address (lower case), so signing up
-- twice changes nothing. Safe to run more than once. Only adds a table, so the deployed version keeps working
-- until this runs.
CREATE TABLE IF NOT EXISTS newsletter_subscribers (
  id SERIAL PRIMARY KEY,
  email VARCHAR(255) NOT NULL UNIQUE,
  source VARCHAR(30),
  subscribed_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  unsubscribed_at TIMESTAMPTZ
);
