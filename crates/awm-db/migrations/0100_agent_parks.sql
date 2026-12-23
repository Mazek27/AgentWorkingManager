-- What a parked agent waits for (AWM-679, docs/plans/park-and-wake.md section 2): at most one wait per agent.
CREATE TABLE IF NOT EXISTS agent_parks (
  agent_id         TEXT PRIMARY KEY REFERENCES agents(id) ON DELETE CASCADE,
  task_id          TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  subtask_id       TEXT REFERENCES subtasks(id) ON DELETE CASCADE,
  kind             TEXT NOT NULL,   -- command | file | lease | task | question
  target           TEXT NOT NULL,   -- what is waited for, one line
  resume           TEXT NOT NULL,   -- prepared text, max 2000 chars
  session_id       TEXT,            -- parent session
  harness_agent_id TEXT,            -- id for SendMessage / $.session.send
  since            TEXT NOT NULL,
  deadline         TEXT NOT NULL,
  wake_claimed_at  TEXT
);
CREATE INDEX IF NOT EXISTS idx_agent_parks_task ON agent_parks(task_id);
