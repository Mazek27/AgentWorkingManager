
CREATE TABLE IF NOT EXISTS decision_votes (
  id TEXT PRIMARY KEY,
  decision_id TEXT NOT NULL REFERENCES decisions(id) ON DELETE CASCADE,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  voter_kind TEXT NOT NULL CHECK (voter_kind IN ('agent', 'user')),
  voter_id TEXT NOT NULL,
  voter_name TEXT,
  vote TEXT NOT NULL CHECK (vote IN ('for', 'against')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS decision_votes_voter_uq ON decision_votes(decision_id, voter_kind, voter_id);
CREATE INDEX IF NOT EXISTS decision_votes_decision_idx ON decision_votes(decision_id);
