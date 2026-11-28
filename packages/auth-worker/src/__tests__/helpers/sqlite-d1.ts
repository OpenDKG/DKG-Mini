/**
 * D1 stand-in backed by real SQLite (`node:sqlite`) and the repo's own SQL files,
 * so constraints, upserts, RETURNING and triggers behave as SQLite does.
 * Each statement is one atomic step; `latencyMs` adds a round-trip delay before it,
 * so concurrent requests interleave between statements as they do on D1.
 */
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import type {
  D1AllResult,
  D1Database,
  D1PreparedStatement,
  D1RunResult,
} from '../../index.js';

export function readWorkerSql(relativePath: string): string {
  return readFileSync(new URL(`../../../${relativePath}`, import.meta.url), 'utf8');
}

export class SqliteD1 implements D1Database {
  readonly sqlite = new DatabaseSync(':memory:');
  latencyMs = 0;
  /** Runs just before each statement, to inject a competing write or a failure. */
  beforeStatement?: (query: string) => void;

  constructor(sqlFiles: string[] = ['schema.sql']) {
    for (const file of sqlFiles) {
      this.sqlite.exec(readWorkerSql(file));
    }
  }

  prepare(query: string): D1PreparedStatement {
    return new SqliteD1Statement(this, query, []);
  }

  async roundTrip(query: string): Promise<void> {
    await this.delay();
    this.beforeStatement?.(query);
  }

  private async delay(): Promise<void> {
    if (this.latencyMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, this.latencyMs));
    } else {
      await Promise.resolve();
    }
  }

  /** Test inspection helpers (synchronous, outside the D1 interface). */
  rows<T = Record<string, unknown>>(sql: string, ...values: unknown[]): T[] {
    return this.sqlite.prepare(sql).all(...(values as never[])).map((row) => ({ ...row }) as T);
  }

  count(table: string): number {
    return Number(this.rows<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table}`)[0]!.n);
  }
}

class SqliteD1Statement implements D1PreparedStatement {
  constructor(
    private readonly db: SqliteD1,
    private readonly query: string,
    private readonly params: unknown[]
  ) {}

  bind(...values: unknown[]): D1PreparedStatement {
    return new SqliteD1Statement(this.db, this.query, values);
  }

  async first<T = Record<string, unknown>>(colName?: string): Promise<T | null> {
    const res = await this.all<T>();
    const row = res.results[0];
    if (row === undefined) return null;
    if (colName) {
      return ((row as Record<string, unknown>)[colName] ?? null) as T | null;
    }
    return row;
  }

  async all<T = Record<string, unknown>>(): Promise<D1AllResult<T>> {
    await this.db.roundTrip(this.query);
    return { results: this.db.rows<T>(this.query, ...this.params), success: true };
  }

  async run(): Promise<D1RunResult> {
    await this.db.roundTrip(this.query);
    const info = this.db.sqlite.prepare(this.query).run(...(this.params as never[]));
    return { success: true, meta: { changes: Number(info.changes) } };
  }
}
