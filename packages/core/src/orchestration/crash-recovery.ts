import type { RunStatus, RuntimeRequest, SubagentRecord } from "@q3code/contracts";
import type { Q3Database, RunOrchestrationRecord } from "../db/database.js";

export interface CrashRecoveryReport {
  rewoundRuns: string[];
  heldThreads: string[];
  cancelledApprovals: string[];
  downgradedQuestions: string[];
  cancelledSubagents: string[];
  pendingCheckpoints: RunOrchestrationRecord[];
}

const ACTIVE_RUN_STATUSES: RunStatus[] = ["running", "waiting_input"];
const APPROVAL_REQUEST_KINDS = new Set([
  "command_approval",
  "file_write_approval",
  "hook_approval",
  "plan_approval",
]);

/**
 * Reconciles persisted orchestration state after an unexpected crash or restart:
 * - Rewinds unaccepted `starting`/`running` runs (missing `providerTurnId`) back to
 *   `queued` and marks their thread `queueHeld = true`.
 * - Cancels (`expired`) orphaned live approval requests.
 * - Downgrades orphaned live `user_question` requests to `responseCapability = "message"`.
 * - Cancels orphaned in-flight background subagents.
 * - Returns completed turns with `checkpointPending = true` so the caller can resume capture.
 */
export function reconcileOnStartup(db: Q3Database): CrashRecoveryReport {
  const rewoundRuns: string[] = [];
  const heldThreadsSet = new Set<string>();
  const cancelledApprovals: string[] = [];
  const downgradedQuestions: string[] = [];
  const cancelledSubagents: string[] = [];

  const now = new Date().toISOString();

  db.transaction(() => {
    // 1. Rewind unaccepted starting/running runs (missing providerTurnId) -> queued + queueHeld=true
    const activeRuns = db.listRunsByStatus(ACTIVE_RUN_STATUSES);
    for (const record of activeRuns) {
      if (!record.providerTurnId) {
        db.updateRun(record.run.id, { status: "queued" });
        db.setThreadQueueHeld(record.run.threadId, true);
        db.updateThread(record.run.threadId, {
          status: "idle",
          activeRunId: undefined,
        });
        const attempts = db.listRunAttempts(record.run.id);
        for (const attempt of attempts) {
          if (attempt.status === "running" || attempt.status === "queued") {
            db.updateRunAttempt(attempt.id, {
              status: "cancelled",
              finishedAt: now,
              error: "Rewound on startup crash recovery before provider acceptance",
            });
          }
        }
        rewoundRuns.push(record.run.id);
        heldThreadsSet.add(record.run.threadId);
      }
    }

    // 2. Reconcile orphaned pending runtime requests
    const pendingRequests: RuntimeRequest[] = db.listRuntimeRequests({
      status: "pending",
    });
    for (const req of pendingRequests) {
      const mode = db.getRuntimeRequestCapabilityMode(req.id);
      if (APPROVAL_REQUEST_KINDS.has(req.kind)) {
        db.updateRuntimeRequest(req.id, {
          status: "expired",
          resolvedAt: now,
        });
        cancelledApprovals.push(req.id);
      } else if (req.kind === "user_question" && mode !== "message") {
        db.updateRuntimeRequest(req.id, {
          capability: {
            canApprove: false,
            canApproveSession: false,
            canDeny: false,
            canSelectOption: false,
            canReplyText: true,
          },
          responseCapabilityMode: "message",
        });
        downgradedQuestions.push(req.id);
      }
    }

    // 3. Cancel orphaned in-flight background subagents
    const allSubagents: SubagentRecord[] = db.listSubagents();
    for (const sub of allSubagents) {
      if (sub.status === "queued" || sub.status === "running" || sub.status === "waiting_input") {
        db.updateSubagent(sub.id, {
          status: "cancelled",
          finishedAt: now,
          resultSummary: "Cancelled on startup crash recovery",
        });
        cancelledSubagents.push(sub.id);
      }
    }
  });

  // 4. Collect completed runs whose async checkpoint capture did not finish before crash
  const pendingCheckpoints = db.listPendingCheckpointRuns();

  return {
    rewoundRuns,
    heldThreads: [...heldThreadsSet],
    cancelledApprovals,
    downgradedQuestions,
    cancelledSubagents,
    pendingCheckpoints,
  };
}

export class CrashRecovery {
  private readonly db: Q3Database;

  constructor(db: Q3Database) {
    this.db = db;
  }

  reconcileOnStartup(): CrashRecoveryReport {
    return reconcileOnStartup(this.db);
  }
}
