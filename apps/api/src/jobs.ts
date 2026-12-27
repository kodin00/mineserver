import { EventEmitter } from "node:events";
import type { Operation, ServerActivity } from "@mineserver/shared";
import type { Store } from "./db.js";

interface ServerMutation {
  kind: string;
  token: symbol;
  startedAt: number;
  step: string | null;
  percent: number | null;
}

/** Omit `percent` for steps without measurable progress. */
export type ReportProgress = (step: string, percent?: number) => void;

export interface ServerMutationLease {
  report: ReportProgress;
  release(): void;
}

export class ServerMutationCoordinator {
  private readonly active = new Map<string, ServerMutation>();

  current(serverId: string): string | null {
    return this.active.get(serverId)?.kind ?? null;
  }

  list(): Array<Omit<ServerActivity, "serverName">> {
    return [...this.active].map(([serverId, mutation]) => ({
      serverId,
      kind: mutation.kind,
      step: mutation.step,
      percent: mutation.percent,
      elapsedSeconds: Math.floor((Date.now() - mutation.startedAt) / 1000),
    }));
  }

  assertAvailable(serverId: string) {
    const kind = this.current(serverId);
    if (kind) {
      throw Object.assign(
        new Error(`Another server change is already running (${kind})`),
        { statusCode: 409 },
      );
    }
  }

  acquire(serverId: string, kind: string): ServerMutationLease {
    this.assertAvailable(serverId);
    const token = Symbol(kind);
    const mutation: ServerMutation = {
      kind,
      token,
      startedAt: Date.now(),
      step: null,
      percent: null,
    };
    this.active.set(serverId, mutation);
    let released = false;
    return {
      report: (step, percent) => {
        mutation.step = step;
        mutation.percent = percent ?? null;
      },
      release: () => {
        if (released) return;
        released = true;
        if (this.active.get(serverId)?.token === token) {
          this.active.delete(serverId);
        }
      },
    };
  }

  async runExclusive<T>(
    serverId: string,
    kind: string,
    task: () => Promise<T>,
  ): Promise<T> {
    const lease = this.acquire(serverId, kind);
    try {
      return await task();
    } finally {
      lease.release();
    }
  }
}

export class JobRunner extends EventEmitter {
  readonly mutations = new ServerMutationCoordinator();
  private inFlight = 0;
  private idleWaiters: Array<() => void> = [];

  constructor(private readonly store: Store) {
    super();
  }

  /**
   * Resolves when no operation is executing. Used by graceful shutdown so a
   * SIGTERM during a backup restore cannot land inside the rename window.
   */
  async drain(maxWaitMs: number): Promise<void> {
    if (this.inFlight === 0) return;
    await new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        this.idleWaiters = this.idleWaiters.filter((item) => item !== done);
        resolve();
      };
      const timer = setTimeout(done, maxWaitMs);
      this.idleWaiters.push(done);
    });
  }

  run(
    serverId: string | null,
    kind: string,
    task: () => Promise<unknown>,
  ): Operation {
    return this.createOperation(serverId, kind, task);
  }

  runExclusive(
    serverId: string,
    kind: string,
    task: (report: ReportProgress) => Promise<unknown>,
  ): Operation {
    const lease = this.mutations.acquire(serverId, kind);
    try {
      return this.createOperation(serverId, kind, async () => {
        try {
          return await task(lease.report);
        } finally {
          lease.release();
        }
      });
    } catch (error) {
      lease.release();
      throw error;
    }
  }

  private createOperation(
    serverId: string | null,
    kind: string,
    task: () => Promise<unknown>,
  ): Operation {
    const now = new Date().toISOString();
    const operation: Operation = {
      id: crypto.randomUUID(),
      serverId,
      kind,
      status: "queued",
      message: null,
      createdAt: now,
      updatedAt: now,
    };
    this.store.insertOperation(operation);
    this.emit("operation", operation);
    void this.execute(operation, task);
    return operation;
  }

  private async execute(operation: Operation, task: () => Promise<unknown>) {
    this.inFlight += 1;
    try {
      await this.runOperation(operation, task);
    } finally {
      this.inFlight -= 1;
      if (this.inFlight === 0) {
        for (const waiter of [...this.idleWaiters]) waiter();
      }
    }
  }

  /**
   * Status bookkeeping is best effort. A database error here must neither
   * become an unhandled rejection nor stop the task from running, because the
   * task's own `finally` is what releases the server mutation lease.
   */
  private record(
    id: string,
    status: Operation["status"],
    message: string | null,
  ) {
    try {
      this.store.updateOperation(id, status, message);
    } catch (error) {
      console.error(`[mineserver] Could not record operation ${id}:`, error);
    }
  }

  private async runOperation(
    operation: Operation,
    task: () => Promise<unknown>,
  ) {
    this.record(operation.id, "running", null);
    this.emit("operation", {
      ...operation,
      status: "running",
      updatedAt: new Date().toISOString(),
    });
    try {
      const result = await task();
      // A task may return a human-readable summary of what it did; anything
      // else keeps the previous generic message.
      const message =
        typeof result === "string" && result.trim()
          ? result.slice(0, 4000)
          : "Completed";
      this.record(operation.id, "succeeded", message);
      this.emit("operation", {
        ...operation,
        status: "succeeded",
        message,
        updatedAt: new Date().toISOString(),
      });
    } catch (error: any) {
      const message = String(error?.message ?? error).slice(0, 4000);
      this.record(operation.id, "failed", message);
      this.emit("operation", {
        ...operation,
        status: "failed",
        message,
        updatedAt: new Date().toISOString(),
      });
    }
  }
}
