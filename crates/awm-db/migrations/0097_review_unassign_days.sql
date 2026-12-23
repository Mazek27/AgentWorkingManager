-- Days after which a todo task of a stale or removed agent is unassigned (AWM-689).
ALTER TABLE project_reviews ADD COLUMN unassign_days INTEGER NOT NULL DEFAULT 3;
