
ALTER TABLE agents ADD COLUMN role TEXT CHECK (role IS NULL OR role IN ('planner', 'implementer', 'reviewer', 'other'));
