-- Automation run log: time index for "actions in the last 24 hours" (Automations page, dashboard tile)
-- and for pruning runs older than 180 days in the automation sweep.
CREATE INDEX IF NOT EXISTS automation_run_time ON automation_run(created_at);
