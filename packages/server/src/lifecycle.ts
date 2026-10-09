/** Shutdown state the HTTP layer reads (CONTRACT "Graceful shutdown"). */
export interface ServerLifecycle {
  /** True once the server is draining: `GET /api/health` answers 503 `draining`. */
  isDraining(): boolean;
  /**
   * Aborted when the server stops accepting connections: open SSE streams end and `wait_for_answer` long polls return
   * their timed-out result, so clients reconnect / repeat the call (through the proxy, to the other instance).
   */
  readonly shutdown: AbortSignal;
}

export interface ServerLifecycleControl extends ServerLifecycle {
  startDraining(): void;
  /** Aborts `shutdown` (also enters draining). Idempotent. */
  stop(): void;
}

export function createLifecycle(): ServerLifecycleControl {
  let draining = false;
  const controller = new AbortController();
  return {
    isDraining: () => draining,
    shutdown: controller.signal,
    startDraining() {
      draining = true;
    },
    stop() {
      draining = true;
      controller.abort();
    },
  };
}
