
ALTER TABLE agents ADD COLUMN parent_agent_id TEXT;
CREATE INDEX IF NOT EXISTS idx_agents_parent ON agents(parent_agent_id);
