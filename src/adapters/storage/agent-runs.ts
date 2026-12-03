import type { DatabaseSync } from 'node:sqlite';
import type { AgentExecution, AgentReply } from '../../contracts/agent-task.js';

type Receipt = { reply: AgentReply | null };

export function sqliteAgentRuns(db: DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS agent_task_runs (
    run_id TEXT PRIMARY KEY REFERENCES runs(id), execution TEXT NOT NULL, receipt TEXT, native_done INTEGER NOT NULL DEFAULT 0
  )`);
  return {
    pin(runId: string, execution: AgentExecution) {
      db.prepare('INSERT INTO agent_task_runs(run_id, execution) VALUES (?, ?)').run(runId, JSON.stringify(execution));
    },
    get(runId: string) {
      const row = db.prepare('SELECT execution, receipt, native_done FROM agent_task_runs WHERE run_id=?').get(runId);
      return row && { execution: JSON.parse(String(row.execution)) as AgentExecution,
        receipt: row.receipt === null ? undefined : JSON.parse(String(row.receipt)) as Receipt, nativeDone: row.native_done === 1 };
    },
    saveReceipt(runId: string, receipt: Receipt) {
      db.prepare('UPDATE agent_task_runs SET receipt=? WHERE run_id=?').run(JSON.stringify(receipt), runId);
    },
    completeNative(runId: string) {
      db.prepare('UPDATE agent_task_runs SET native_done=1 WHERE run_id=?').run(runId);
    },
  };
}
