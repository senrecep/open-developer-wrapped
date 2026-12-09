// Test helpers for the audit log (plan §11).
import type { DatabaseHandle } from '@odw/db';

/** Makes every audit insert fail (a broken or read-only audit table) until the returned function is called. */
export function blockAuditInserts(handle: DatabaseHandle): () => void {
  handle.sqlite.exec("CREATE TRIGGER audit_test_block BEFORE INSERT ON audit_events BEGIN SELECT RAISE(ABORT, 'audit blocked'); END");
  return () => handle.sqlite.exec('DROP TRIGGER audit_test_block');
}

/** Every audit row, oldest first. */
export function auditRows(handle: DatabaseHandle): Array<Record<string, unknown>> {
  return handle.sqlite.prepare('SELECT * FROM audit_events ORDER BY ts, id').all() as Array<Record<string, unknown>>;
}
