-- Migration 022: browsers can register for push notifications too (platform 'web').
-- Safe to run more than once. Requires migration 021. Only widens a check, so the deployed version
-- keeps working until this runs.
ALTER TABLE push_devices DROP CONSTRAINT IF EXISTS push_devices_platform_check;
ALTER TABLE push_devices ADD CONSTRAINT push_devices_platform_check CHECK (platform IN ('android', 'ios', 'web'));
