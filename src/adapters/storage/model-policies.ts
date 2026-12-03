import type { DatabaseSync } from 'node:sqlite';
import { DomainError, parse } from '../../contracts/index.js';
import { defaultModelPolicy, taskModelPolicySchema } from '../../contracts/models.js';

export function sqliteModelPolicies(db: DatabaseSync, transaction: <T>(work: () => T) => T,
                                    requireTask: (taskId: string) => unknown) {
  db.exec(`CREATE TABLE IF NOT EXISTS task_model_policies (
    task_id TEXT NOT NULL REFERENCES tasks(id), revision INTEGER NOT NULL, body TEXT NOT NULL,
    PRIMARY KEY(task_id, revision)
  )`);
  function read(taskId: string) {
    const row = db.prepare('SELECT body FROM task_model_policies WHERE task_id=? ORDER BY revision DESC LIMIT 1').get(taskId);
    return row ? parse(taskModelPolicySchema, JSON.parse(String(row.body))) : defaultModelPolicy();
  }
  return { read, update(taskId: string, input: unknown) {
    const policy = parse(taskModelPolicySchema, input);
    return transaction(() => {
      requireTask(taskId);
      if (read(taskId).revision !== policy.revision) throw new DomainError('CONFLICT', '模型选择已更新，请刷新任务页');
      const next = { ...policy, revision: policy.revision + 1 };
      db.prepare('INSERT INTO task_model_policies VALUES(?,?,?)').run(taskId, next.revision, JSON.stringify(next));
      return next;
    });
  } };
}
