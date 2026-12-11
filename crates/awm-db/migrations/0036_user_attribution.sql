
ALTER TABLE task_documents ADD COLUMN user_id TEXT;
ALTER TABLE task_documents ADD COLUMN user_name TEXT;
ALTER TABLE document_versions ADD COLUMN user_id TEXT;
ALTER TABLE document_versions ADD COLUMN user_name TEXT;
ALTER TABLE decisions ADD COLUMN user_id TEXT;
ALTER TABLE decisions ADD COLUMN user_name TEXT;
ALTER TABLE note_versions ADD COLUMN user_id TEXT;
ALTER TABLE note_versions ADD COLUMN user_name TEXT;
