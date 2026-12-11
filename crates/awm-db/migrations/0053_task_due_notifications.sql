
CREATE TABLE IF NOT EXISTS task_due_notifications (
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  state TEXT NOT NULL,
  due_date TEXT NOT NULL,
  notified_at TEXT NOT NULL,
  PRIMARY KEY (task_id, state, due_date)
);
