import type { DatabaseSync } from 'node:sqlite';
import { DomainError } from '../../contracts/index.js';
import type { BudgetLedger } from '../../contracts/execution.js';

export function createBudgetLedger(db: DatabaseSync, transaction: <T>(work: () => T) => T) {
  transaction(() => db.exec(`
    CREATE TABLE IF NOT EXISTS model_budgets (id TEXT PRIMARY KEY, ceiling INTEGER NOT NULL CHECK(ceiling>=0));
    CREATE TABLE IF NOT EXISTS model_reservations (
      budget_id TEXT NOT NULL REFERENCES model_budgets(id), request_id TEXT NOT NULL, reserved INTEGER NOT NULL,
      actual INTEGER, state TEXT NOT NULL, PRIMARY KEY(budget_id,request_id)
    );
  `));
  const chargeUnits = (units: number) => {
    if (!Number.isSafeInteger(units) || units < 0) throw new DomainError('INVALID_INPUT', 'Invalid budget units');
    return units;
  };
  const ledger: BudgetLedger = {
    reserve(id, requestId, units) {
      chargeUnits(units);
      transaction(() => {
        const budget = db.prepare('SELECT ceiling FROM model_budgets WHERE id=?').get(id);
        if (!budget) throw new DomainError('DENIED', 'Model budget is not authorized');
        if (db.prepare('SELECT 1 FROM model_reservations WHERE budget_id=? AND request_id=?').get(id, requestId)) {
          throw new DomainError('CONFLICT', 'Request already reserved or sent');
        }
        const taken = db.prepare('SELECT coalesce(sum(coalesce(actual,reserved)),0) AS units FROM model_reservations WHERE budget_id=?')
          .get(id);
        if (units > Number(budget.ceiling) - Number(taken?.units)) {
          throw new DomainError('BUDGET_EXCEEDED', 'Insufficient confirmed budget remaining');
        }
        db.prepare("INSERT INTO model_reservations VALUES (?,?,?,NULL,'reserved')").run(id, requestId, units);
      });
    },
    settle(id, requestId, actualUnits) {
      if (actualUnits !== null) chargeUnits(actualUnits);
      transaction(() => {
        const record = db.prepare('SELECT state FROM model_reservations WHERE budget_id=? AND request_id=?')
          .get(id, requestId);
        if (!record || record.state === 'settled') throw new DomainError('CONFLICT', 'Reservation is already closed or missing');
        db.prepare('UPDATE model_reservations SET actual=?, state=? WHERE budget_id=? AND request_id=?')
          .run(actualUnits, actualUnits === null ? 'unknown' : 'settled', id, requestId);
      });
    },
  };
  return {
    ...ledger,
    ensure(id: string, ceiling: number) {
      transaction(() => {
        const existing = db.prepare('SELECT ceiling FROM model_budgets WHERE id=?').get(id);
        if (existing && Number(existing.ceiling) !== ceiling) throw new DomainError('CONFLICT', 'Budget ID has a different authorized ceiling');
        if (!existing) db.prepare('INSERT INTO model_budgets VALUES (?,?)').run(id, chargeUnits(ceiling));
      });
    },
    authorize(id: string, ceiling: number) {
      transaction(() => {
        if (db.prepare('SELECT 1 FROM model_budgets WHERE id=?').get(id)) throw new DomainError('CONFLICT', 'Budget already defined');
        db.prepare('INSERT INTO model_budgets VALUES (?,?)').run(id, chargeUnits(ceiling));
      });
    },
  };
}
