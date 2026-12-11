
ALTER TABLE projects ADD COLUMN auto_resume TEXT NOT NULL DEFAULT '{"enabled":false,"delayMin":30,"maxAttempts":2}';
