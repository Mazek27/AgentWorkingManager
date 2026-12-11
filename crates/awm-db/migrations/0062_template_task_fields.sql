
ALTER TABLE task_templates ADD COLUMN task_description TEXT;
ALTER TABLE task_templates ADD COLUMN criteria TEXT NOT NULL DEFAULT '[]';
ALTER TABLE task_templates ADD COLUMN priority TEXT;
ALTER TABLE task_templates ADD COLUMN estimate TEXT;
