
ALTER TABLE projects ADD COLUMN definition_of_done TEXT NOT NULL DEFAULT '[]';
ALTER TABLE tasks ADD COLUMN dod_check TEXT;
