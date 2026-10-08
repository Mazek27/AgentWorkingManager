// Result shaping shared by the MCP tools and resources, so `get_task` and `awm://task/{taskId}` return the
// same JSON.
import type { DodItem, TaskDetail } from '@awm/shared';

/** get_task / awm://task/{taskId} return at most this many activity entries (newest first). */
export const MCP_TASK_ACTIVITY_LIMIT = 20;
/** get_task returns at most this many questions (newest first, cancelled ones omitted). */
export const MCP_TASK_QUESTIONS_LIMIT = 10;

// structuredContent must be a JSON object, so TaskDetail is returned as-is (it is one) with activity and
// questions trimmed (cancelled questions are noise for agents).
export const trim = (detail: TaskDetail): TaskDetail => ({
  ...detail,
  activity: detail.activity.slice(0, MCP_TASK_ACTIVITY_LIMIT),
  questions: detail.questions.filter((q) => q.status !== 'cancelled').slice(0, MCP_TASK_QUESTIONS_LIMIT),
});

/** The `get_task` result: the trimmed detail plus the project's current Definition of Done. */
export const taskResult = (detail: TaskDetail, definitionOfDone: DodItem[]): TaskDetail & { definitionOfDone: DodItem[] } => ({
  ...trim(detail),
  definitionOfDone,
});
