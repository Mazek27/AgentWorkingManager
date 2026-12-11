
CREATE INDEX IF NOT EXISTS idx_worker_runs_finished ON worker_runs(agent_id, finished_at, started_at) WHERE outcome IS NOT NULL;
