-- Tasks only the human can do (owner inbox, AWM-674).
ALTER TABLE tasks ADD COLUMN owner_action INTEGER NOT NULL DEFAULT 0;
