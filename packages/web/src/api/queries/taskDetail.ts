import type { TaskDetail as SharedTaskDetail } from '@awm/shared';

/**
 * A task detail as the web holds it: the shared `TaskDetail` without `activity`. `useTask` asks for
 * `activityLimit=0` (the feed has its own paged query, `useTaskActivity`), so the field is always `[]` there and no
 * web code may read it; the shared type keeps it for the server and the MCP tools.
 */
export type TaskDetail = Omit<SharedTaskDetail, 'activity'>;
