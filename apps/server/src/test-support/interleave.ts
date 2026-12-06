// Places a competing operation between the SQL statements of the code under test, to check that a step is atomic
// across connections (the interleaving two server processes sharing the database could produce).
import type { DatabaseHandle } from '@odw/db';

type Sqlite = DatabaseHandle['sqlite'];
type Statement = ReturnType<Sqlite['prepare']>;
const EXECUTING = new Set<PropertyKey>(['get', 'run', 'all', 'iterate']);

/**
 * `handle`'s connection, wrapped so that `between` runs after every statement executed through it (prepared statement
 * or `exec`). Everything else passes through unchanged.
 */
export function interleaved(handle: Pick<DatabaseHandle, 'sqlite'>, between: () => void): Pick<DatabaseHandle, 'sqlite'> {
  const statement = (st: Statement): Statement => {
    const proxy: Statement = new Proxy(st, {
      get(target, key) {
        const value: unknown = Reflect.get(target, key, target);
        if (typeof value !== 'function') return value;
        return (...args: unknown[]) => {
          const result: unknown = Reflect.apply(value, target, args);
          if (EXECUTING.has(key)) between();
          return result === target ? proxy : result;
        };
      },
    });
    return proxy;
  };
  const sqlite: Sqlite = new Proxy(handle.sqlite, {
    get(target, key) {
      const value: unknown = Reflect.get(target, key, target);
      if (typeof value !== 'function') return value;
      if (key === 'prepare') return (source: string) => statement(target.prepare(source));
      return (...args: unknown[]) => {
        const result: unknown = Reflect.apply(value, target, args);
        if (key === 'exec') between();
        return result === target ? sqlite : result;
      };
    },
  });
  return { sqlite };
}

/**
 * Runs `op`; a SQLITE_BUSY error (the competitor met a lock held by the code under test, on a connection opened with
 * no busy wait) is returned as 'busy'. Any other error is rethrown.
 */
export function busyAsValue<T>(op: () => T): T | 'busy' {
  try {
    return op();
  } catch (err) {
    if (String((err as { code?: unknown }).code).startsWith('SQLITE_BUSY')) return 'busy';
    throw err;
  }
}
