
ALTER TABLE task_templates ADD COLUMN params TEXT NOT NULL DEFAULT '[]';
ALTER TABLE task_templates ADD COLUMN verification TEXT NOT NULL DEFAULT '[]';
