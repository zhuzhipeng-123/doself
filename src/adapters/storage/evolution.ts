import type { DatabaseSync } from 'node:sqlite';
import { evolutionApprovalEvidenceSchema, evolutionPlanSchema, evolutionReportSchema,
  evolutionRuleSchema, runFeedbackSchema } from '../../contracts/evolution.js';
import type { EvolutionStore } from '../../contracts/evolution.js';
import { parse } from '../../contracts/index.js';

export function sqliteEvolution(db: DatabaseSync, transaction: EvolutionStore['transaction']): EvolutionStore {
  transaction(() => db.exec(`
    CREATE TABLE IF NOT EXISTS evolution_rules (
      task_id TEXT NOT NULL REFERENCES tasks(id), revision INTEGER NOT NULL CHECK (revision > 0), body TEXT NOT NULL,
      PRIMARY KEY(task_id, revision)
    );
    CREATE TABLE IF NOT EXISTS evolution_plans (
      candidate_id TEXT PRIMARY KEY REFERENCES studio_automation_candidates(id), task_id TEXT NOT NULL, base_revision INTEGER NOT NULL,
      rule_revision INTEGER NOT NULL, digest TEXT UNIQUE NOT NULL, body TEXT NOT NULL,
      FOREIGN KEY(task_id, base_revision) REFERENCES task_revisions(task_id, revision),
      FOREIGN KEY(task_id, rule_revision) REFERENCES evolution_rules(task_id, revision)
    );
    CREATE TABLE IF NOT EXISTS evolution_reports (
      candidate_id TEXT PRIMARY KEY REFERENCES evolution_plans(candidate_id), digest TEXT UNIQUE NOT NULL, body TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS evolution_approvals (
      candidate_id TEXT PRIMARY KEY REFERENCES evolution_reports(candidate_id), operation TEXT NOT NULL CHECK (operation = 'approve'),
      task_id TEXT NOT NULL, revision INTEGER NOT NULL, body TEXT NOT NULL,
      FOREIGN KEY(candidate_id, operation) REFERENCES studio_automation_releases(candidate_id, operation),
      FOREIGN KEY(task_id, revision) REFERENCES task_revisions(task_id, revision)
    );
    CREATE TABLE IF NOT EXISTS evolution_run_feedback (
      run_id TEXT NOT NULL REFERENCES runs(id), request_id TEXT NOT NULL, id TEXT UNIQUE NOT NULL,
      task_id TEXT NOT NULL, revision INTEGER NOT NULL, body TEXT NOT NULL,
      PRIMARY KEY (run_id, request_id),
      FOREIGN KEY(task_id, revision) REFERENCES task_revisions(task_id, revision)
    );
  `));
  return {
    transaction,
    rule(taskId) {
      const row = db.prepare('SELECT revision, body FROM evolution_rules WHERE task_id=? ORDER BY revision DESC LIMIT 1').get(taskId);
      return row && { revision: Number(row.revision), rule: parse(evolutionRuleSchema, JSON.parse(String(row.body))) };
    },
    saveRule({ revision, rule }) {
      db.prepare('INSERT INTO evolution_rules VALUES(?,?,?)').run(rule.taskId, revision, JSON.stringify(rule));
    },
    plan(candidateId) {
      const row = db.prepare('SELECT rule_revision, body FROM evolution_plans WHERE candidate_id=?').get(candidateId);
      return row && { ruleRevision: Number(row.rule_revision), plan: parse(evolutionPlanSchema, JSON.parse(String(row.body))) };
    },
    savePlan({ ruleRevision, plan }) {
      db.prepare('INSERT INTO evolution_plans VALUES(?,?,?,?,?,?)')
        .run(plan.candidate.id, plan.target.taskId, plan.baseline.revision, ruleRevision, plan.digest, JSON.stringify(plan));
    },
    report(candidateId) {
      const row = db.prepare('SELECT body FROM evolution_reports WHERE candidate_id=?').get(candidateId);
      return row && parse(evolutionReportSchema, JSON.parse(String(row.body)));
    },
    saveReport(candidateId, report) {
      db.prepare('INSERT INTO evolution_reports VALUES(?,?,?)').run(candidateId, report.digest, JSON.stringify(report));
    },
    approval(candidateId) {
      const row = db.prepare('SELECT body FROM evolution_approvals WHERE candidate_id=?').get(candidateId);
      return row && parse(evolutionApprovalEvidenceSchema, JSON.parse(String(row.body)));
    },
    saveApproval(approval) {
      db.prepare("INSERT INTO evolution_approvals VALUES(?,'approve',?,?,?)")
        .run(approval.candidateId, approval.taskId, approval.revision, JSON.stringify(approval));
    },
    feedback(runId, requestId) {
      const row = requestId === undefined
        ? db.prepare('SELECT body FROM evolution_run_feedback WHERE run_id=? ORDER BY rowid DESC LIMIT 1').get(runId)
        : db.prepare('SELECT body FROM evolution_run_feedback WHERE run_id=? AND request_id=?').get(runId, requestId);
      return row && parse(runFeedbackSchema, JSON.parse(String(row.body)));
    },
    saveFeedback(feedback) {
      db.prepare('INSERT INTO evolution_run_feedback VALUES(?,?,?,?,?,?)')
        .run(feedback.runId, feedback.requestId, feedback.id, feedback.taskId, feedback.revision, JSON.stringify(feedback));
    },
  };
}
