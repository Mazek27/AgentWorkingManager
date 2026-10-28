import type { ServerEvent } from '@awm/shared';
import type { Db } from '../db/index.js';
import type { EventBus, EventListener } from '../events.js';
import { logger } from '../log.js';
import { mergeTaskChanged } from './task-events.js';

/**
 * Who performed a mutation. `undefined` / no agentId means the UI (REST). `via: 'mcp'` marks an MCP call: always an
 * agent, even when it omitted its agentId (the review gate must not take it for the human). `replayed`: a write
 * replayed from the plugin's hook outbox (`x-awm-original-timestamp` header): attributed to the agent, but task and
 * subtask writes do not refresh its liveness (CONTRACT "Original timestamp (hook outbox)").
 */
export type Actor = { agentId?: string; via?: 'mcp'; replayed?: boolean } | undefined;

/** True for an agent: a known agentId (MCP or `x-awm-agent-id`), or any MCP call. */
export const isAgentActor = (actor: Actor): boolean => !!actor?.agentId || actor?.via === 'mcp';

export interface ServiceContext {
  db: Db;
  /**
   * Runs `fn` in an IMMEDIATE transaction (nested calls become savepoints).
   * Events queued with `emit` during `fn` are published once the outermost transaction commits,
   * and dropped if it rolls back.
   */
  mutate<T>(fn: () => T): T;
  /** Queues the event inside `mutate`, otherwise publishes immediately. */
  emit(event: ServerEvent): void;
  /** Listens to published (committed) events; returns the unsubscribe function. */
  subscribe(listener: EventListener): () => void;
  /**
   * Runs `fn` once the outermost transaction commits, after the queued events are published (side effects outside
   * the DB, e.g. Web Push sends of the notification router). Inside `mutate` it is queued like `emit`: dropped when
   * the transaction (or the savepoint it was queued in) rolls back. Outside a transaction it runs at once. Each `fn`
   * runs in its own try/catch; an error is logged and never reaches the caller.
   */
  afterCommit(fn: () => void): void;
}

/**
 * Dedupe key within one transaction; events with an activity hint are never merged (the key has its row id),
 * nor are `webhook.changed` events of different webhooks, `notification.changed` events of different users or
 * `lease.changed` events of different lease names, or `device.changed` events of different devices.
 * `status` / `from` of `task.changed` are not in the key: duplicates of one task merge them (`mergeTaskChanged`).
 */
const eventKey = (e: ServerEvent) =>
  `${e.type}|${e.projectId}|${e.taskId ?? ''}|${e.subtaskId ?? ''}|${e.questionId ?? ''}|${e.webhookId ?? ''}|${e.userId ?? ''}|${e.name ?? ''}|${e.deviceId ?? ''}|${e.activity?.id ?? ''}`;

export function createContext(db: Db, bus: EventBus): ServiceContext {
  let depth = 0;
  let pending: ServerEvent[] = [];
  let after: Array<() => void> = [];

  const runSafely = (fn: () => void) => {
    try {
      fn();
    } catch (err) {
      logger('server').error('afterCommit callback failed', { err });
    }
  };

  return {
    db,
    mutate<T>(fn: () => T): T {
      const mark = pending.length;
      const afterMark = after.length;
      let result: T;
      depth++;
      try {
        result = db.$client.transaction(fn).immediate();
      } catch (err) {
        pending.length = mark;
        after.length = afterMark;
        throw err;
      } finally {
        depth--;
      }
      if (depth === 0) {
        // Duplicates keep the first one's place; `task.changed` of one task merge their status / from instead.
        const index = new Map<string, number>();
        const batch: ServerEvent[] = [];
        for (const e of pending) {
          const key = eventKey(e);
          const at = index.get(key);
          if (at === undefined) {
            index.set(key, batch.length);
            batch.push(e);
          } else if (e.type === 'task.changed' && e.taskId) {
            batch[at] = mergeTaskChanged(batch[at]!, e);
          }
        }
        pending = [];
        const callbacks = after;
        after = [];
        for (const e of batch) bus.emit(e);
        for (const fn of callbacks) runSafely(fn);
      }
      return result;
    },
    emit(event) {
      if (depth > 0) pending.push(event);
      else bus.emit(event);
    },
    subscribe(listener) {
      return bus.subscribe(listener, { relayed: true });
    },
    afterCommit(fn) {
      if (depth > 0) after.push(fn);
      else runSafely(fn);
    },
  };
}
