/**
 * Complexity tests
 *
 * Covers:
 *   - tool detection (only madge is externally probed now)
 *   - native AST cyclomatic-complexity analyzer (the primary analyzer)
 *   - complexity_metrics schema/migration applied to fresh + legacy DBs
 *   - QueryBuilder insert / get / clear / linkComplexityToNodes
 *   - a database the @mschreib28/codegraph fork built (its v4/v5 numbering)
 *   - CodeGraph.analyzeComplexity end to end, scoping, and re-index cleanup
 *   - the codegraph_complexity MCP tool
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';

import { CodeGraph } from '../src';
import { DatabaseConnection, getDatabasePath } from '../src/db';
import { QueryBuilder } from '../src/db/queries';
import { CURRENT_SCHEMA_VERSION, ensureForkTables, getCurrentVersion, runMigrations } from '../src/db/migrations';
import { createDatabase } from '../src/db/sqlite-adapter';
import { ToolHandler } from '../src/mcp/tools';

vi.mock('child_process', async () => {
  const actual = await vi.importActual<typeof import('child_process')>('child_process');
  return {
    ...actual,
    execFile: vi.fn(actual.execFile),
  };
});

import { execFile } from 'child_process';

const actualChildProcess = await vi.importActual<typeof import('child_process')>('child_process');

/** madge reported missing (its probe errors); every other execFile runs for real. */
function madgeUnavailable(): void {
  vi.mocked(execFile).mockImplementation(((cmd: string, args: any, opts: any, cb: any) => {
    if (cmd === 'npx') {
      const callback = typeof opts === 'function' ? opts : cb;
      setImmediate(() => callback(new Error('not found'), '', ''));
      return { on: () => {} } as any;
    }
    return (actualChildProcess.execFile as any)(cmd, args, opts, cb);
  }) as any);
}

function restoreExecFile(): void {
  vi.mocked(execFile).mockImplementation(actualChildProcess.execFile as any);
}

function tempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-complexity-'));
}

function cleanup(dir: string): void {
  if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
}

describe('Complexity tool detection', () => {
  afterEach(restoreExecFile);

  it('reports madge available when its probe succeeds', async () => {
    vi.mocked(execFile).mockImplementation(((_cmd: string, _args: any, _opts: any, cb: any) => {
      const callback = typeof _opts === 'function' ? _opts : cb;
      const child = { on: () => {} };
      setImmediate(() => callback(null, '6.1.0', ''));
      return child as any;
    }) as any);

    const { detectAvailableTools } = await import('../src/complexity/tool-detection');
    const result = await detectAvailableTools('/tmp');
    expect(result.madge).toBe(true);
  });

  it('reports madge unavailable when probe errors', async () => {
    vi.mocked(execFile).mockImplementation(((_cmd: string, _args: any, _opts: any, cb: any) => {
      const callback = typeof _opts === 'function' ? _opts : cb;
      const child = { on: () => {} };
      setImmediate(() => callback(new Error('not found'), '', ''));
      return child as any;
    }) as any);

    const { detectAvailableTools } = await import('../src/complexity/tool-detection');
    const result = await detectAvailableTools('/tmp');
    expect(result.madge).toBe(false);
  });
});

describe('Native AST analyzer', () => {
  let dir: string;

  beforeEach(() => {
    dir = tempDir();
  });

  afterEach(() => {
    cleanup(dir);
  });

  async function runOn(relPath: string, content: string) {
    const full = path.join(dir, relPath);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, 'utf-8');
    const { createNativeAnalyzer } = await import('../src/complexity/analyzers/native');
    const analyzer = createNativeAnalyzer();
    return analyzer.analyze({ projectRoot: dir, files: [relPath], computedAt: 12345, warnings: [] });
  }

  it('reports CC=1 for a function with no decisions', async () => {
    const records = await runOn('a.ts', `
      function plain() { return 42; }
    `);
    const plain = records.find((r) => r.symbolName === 'plain');
    expect(plain).toBeDefined();
    expect(plain!.value).toBe(1);
    expect(plain!.tool).toBe('native');
    expect(plain!.metric).toBe('cyclomatic');
    expect(plain!.language).toBe('typescript');
  });

  it('counts a single if as +1 (CC=2)', async () => {
    const records = await runOn('b.ts', `
      function branchy(x: number) { if (x > 0) return 1; return 2; }
    `);
    const fn = records.find((r) => r.symbolName === 'branchy');
    expect(fn?.value).toBe(2);
  });

  it('counts && and || as decisions', async () => {
    const records = await runOn('c.ts', `
      function combo(a: boolean, b: boolean, c: boolean) {
        if (a && b || c) return 1;
        return 0;
      }
    `);
    // 1 (base) + 1 (if) + 1 (&&) + 1 (||) = 4
    const fn = records.find((r) => r.symbolName === 'combo');
    expect(fn?.value).toBe(4);
  });

  it('counts each switch case', async () => {
    const records = await runOn('d.ts', `
      function pick(n: number) {
        switch (n) {
          case 1: return 'a';
          case 2: return 'b';
          case 3: return 'c';
          default: return 'z';
        }
      }
    `);
    // tree-sitter-typescript emits `switch_case` for `case` and `switch_default`
    // for `default`. We follow ESLint/McCabe and only count `case` clauses, since
    // `default` is the fallthrough path rather than a true decision point.
    // 1 (base) + 3 (cases) = 4.
    const fn = records.find((r) => r.symbolName === 'pick');
    expect(fn?.value).toBe(4);
  });

  it('does not inflate outer CC with nested function decisions', async () => {
    const records = await runOn('e.ts', `
      function outer() {
        function inner(x: number) {
          if (x) return 1;
          if (x > 1) return 2;
          return 0;
        }
        return inner(0);
      }
    `);
    const outer = records.find((r) => r.symbolName === 'outer');
    const inner = records.find((r) => r.symbolName === 'inner');
    expect(outer?.value).toBe(1);
    expect(inner?.value).toBe(3);
  });

  it('names an arrow function after its variable, and leaves a callback anonymous', async () => {
    const records = await runOn('f.ts', `
      const fn = (x: number) => x > 0 ? 1 : -1;
      [1, 2].map((y) => y || 0);
    `);
    expect(records.find((r) => r.symbolName === 'fn')?.value).toBe(2);
    // arrow_function passed as an argument: nothing names it
    const callback = records.find((r) => r.symbolName === null);
    expect(callback?.value).toBe(2);
  });

  it('tells two anonymous functions on one line apart by column', async () => {
    const records = await runOn('h.ts', `const r = [1, 2].map((x) => x || 0).filter((y) => y && 1);\n`);
    const anon = records.filter((r) => r.symbolName === null);
    expect(anon).toHaveLength(2);
    expect(anon.map((r) => r.startLine)).toEqual([1, 1]);
    expect(new Set(anon.map((r) => r.startColumn)).size).toBe(2);
  });

  it('handles Python: if/elif/and produces expected CC', async () => {
    const records = await runOn('g.py', [
      'def check(x, y):',
      '    if x and y:',
      '        return 1',
      '    elif x or y:',
      '        return 2',
      '    return 0',
    ].join('\n'));
    // 1 (base) + 1 (if) + 1 (and) + 1 (elif) + 1 (or) = 5
    const fn = records.find((r) => r.symbolName === 'check');
    expect(fn?.language).toBe('python');
    expect(fn?.value).toBe(5);
  });

  it('skips files in unsupported languages without throwing', async () => {
    const records = await runOn('readme.txt', 'plain text');
    expect(records).toEqual([]);
  });
});

describe('Native analyzer across languages', () => {
  // Each sample: 1 + if + a short-circuit operator + one more decision
  // (loop, case, guard, elif...), so a grammar whose node names drift shows
  // up here as a wrong count or a missing name.
  const SAMPLES: Array<[string, string, Array<[string | null, number]>]> = [
    ['a.go', 'package m\nfunc f(x int) int { if x > 0 && x < 9 { return 1 }\n for i := 0; i < x; i++ {}\n switch x { case 1: return 2\n default: return 3 } }\n', [['f', 6]]],
    ['a.rs', 'fn f(x: i32) -> i32 { if x > 0 && x < 9 { return 1; } match x { 1 => 2, _ => 3 } }\n', [['f', 5]]],
    ['A.java', 'class A { int f(int x) { if (x > 0 || x < -9) return 1; for (int i=0;i<x;i++) {} return x > 2 ? 1 : 0; } }\n', [['f', 5]]],
    ['a.c', 'int f(int x) { if (x > 0 && x < 9) return 1; while (x) x--; return x ? 1 : 0; }\n', [['f', 5]]],
    ['a.cpp', 'int f(int x) { if (x > 0 && x < 9) return 1; auto g = [](int y){ if (y) return 1; return 0; }; return 0; }\n', [[null, 2], ['f', 3]]],
    ['a.cs', 'class A { int F(int? x) { if (x > 0 && x < 9) return 1; foreach (var i in new int[0]) {} return x ?? 0; } }\n', [['F', 5]]],
    ['a.php', '<?php function f($x) { if ($x > 0 && $x < 9) { return 1; } elseif ($x) { return 2; } foreach ([] as $i) {} return 0; }\n', [['f', 5]]],
    ['a.rb', 'def f(x)\n  if x > 0 && x < 9\n    1\n  elsif x\n    2\n  end\nend\n', [['f', 4]]],
    ['a.swift', 'func f(x: Int) -> Int { if x > 0 && x < 9 { return 1 }\n guard x != 3 else { return 0 }\n return 2 }\n', [['f', 4]]],
    ['a.kt', 'fun f(x: Int): Int { if (x > 0 && x < 9) return 1\n when (x) { 1 -> return 2\n else -> return 3 } }\n', [['f', 5]]],
    ['a.dart', 'int f(int x) { if (x > 0 && x < 9) return 1; for (var i = 0; i < x; i++) {} return 0; }\nclass A { int m(int x) { return x > 0 ? 1 : 0; } }\n', [['f', 4], ['m', 2]]],
    ['a.pas', 'unit a;\ninterface\nimplementation\nfunction F(x: Integer): Integer;\nbegin\n  if (x > 0) AND (x < 9) then Result := 1;\n  while x > 0 do x := x - 1;\nend;\nend.\n', [['F', 4]]],
  ];

  let dir: string;
  beforeEach(() => { dir = tempDir(); });
  afterEach(() => { cleanup(dir); });

  it.each(SAMPLES)('%s', async (file, source, expected) => {
    fs.writeFileSync(path.join(dir, file), source, 'utf-8');
    const { createNativeAnalyzer } = await import('../src/complexity/analyzers/native');
    const warnings: import('../src/complexity/types').AnalyzerWarning[] = [];
    const records = await createNativeAnalyzer().analyze({ projectRoot: dir, files: [file], computedAt: 0, warnings });
    expect(warnings).toEqual([]);
    expect(records.map((r) => [r.symbolName, r.value])).toEqual(expected);
  });
});

describe('complexity_metrics schema', () => {
  let dir: string;

  beforeEach(() => {
    dir = tempDir();
  });

  afterEach(() => {
    cleanup(dir);
  });

  it('creates complexity_metrics table on a fresh database', () => {
    const db = DatabaseConnection.initialize(path.join(dir, 'test.db'));
    const row = db
      .getDb()
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='complexity_metrics'")
      .get();
    expect(row).toBeDefined();

    const indexes = db
      .getDb()
      .prepare("SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='complexity_metrics'")
      .all() as Array<{ name: string }>;
    const names = indexes.map((r) => r.name);
    expect(names).toContain('idx_complexity_file');
    expect(names).toContain('idx_complexity_node');
    expect(names).toContain('idx_complexity_metric');

    expect(db.getSchemaVersion()?.version).toBe(CURRENT_SCHEMA_VERSION);
    db.close();
  });

  it('adds complexity_metrics to an upstream-built database on open, outside the version chain', () => {
    const dbPath = path.join(dir, 'legacy.db');
    DatabaseConnection.initialize(dbPath).close();

    // Set it back to what the release before this table made.
    const { db: raw } = createDatabase(dbPath);
    raw.exec(`
      DROP TABLE complexity_metrics;
      INSERT OR IGNORE INTO schema_versions (version, applied_at, description) VALUES (17, 0, 'legacy fixture');
    `);
    const exists = () => raw
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='complexity_metrics'")
      .get();
    expect(exists()).toBeUndefined();
    raw.close();

    const db = DatabaseConnection.open(dbPath);
    expect(db.getDb().prepare("SELECT name FROM sqlite_master WHERE type='index' AND name='idx_complexity_unique_col'").get()).toBeDefined();
    // The fork never takes a schema version of its own: upstream owns the chain.
    expect(CURRENT_SCHEMA_VERSION).toBe(17);
    expect(getCurrentVersion(db.getDb())).toBe(CURRENT_SCHEMA_VERSION);
    // Running it again changes nothing.
    ensureForkTables(db.getDb());
    expect(getCurrentVersion(db.getDb())).toBe(CURRENT_SCHEMA_VERSION);
    db.close();
  });

  it('reads metrics from a table an older fork build wrote, before any writable open upgrades it', () => {
    // A read-only open skips ensureForkTables, so the table may lack start_column.
    const dbPath = path.join(dir, 'old-shape.db');
    const { db: raw } = createDatabase(dbPath);
    raw.exec(`
      CREATE TABLE complexity_metrics (
        id INTEGER PRIMARY KEY AUTOINCREMENT, file_path TEXT NOT NULL, node_id TEXT,
        symbol_name TEXT, start_line INTEGER, language TEXT NOT NULL, tool TEXT NOT NULL,
        metric TEXT NOT NULL, value REAL NOT NULL, computed_at INTEGER NOT NULL
      );
      INSERT INTO complexity_metrics (file_path, symbol_name, start_line, language, tool, metric, value, computed_at)
        VALUES ('src/a.ts', 'fn', 1, 'typescript', 'native', 'cyclomatic', 4, 0);
    `);
    const q = new QueryBuilder(raw);
    const all = q.getAllComplexityMetrics();
    expect(all).toHaveLength(1);
    expect(all[0]!.startColumn ?? null).toBeNull();
    expect(q.getComplexityForFile('src/a.ts')).toHaveLength(1);
    raw.close();
  });

  it('migrates a database the fork built, whose v4/v5 were its complexity migrations', () => {
    // The fork's own schema.sql at its v5, as its initialize() wrote it: the
    // complexity table is there, upstream's v4/v5 changes are not.
    const dbPath = path.join(dir, 'fork.db');
    const { db: raw } = createDatabase(dbPath);
    raw.exec(fs.readFileSync(path.join(__dirname, 'fixtures', 'fork-schema-v5.sql'), 'utf-8'));
    raw.prepare('INSERT INTO schema_versions (version, applied_at, description) VALUES (5, ?, ?)')
      .run(Date.now(), 'Initial schema includes all migrations');
    raw.prepare(`INSERT INTO complexity_metrics (file_path, symbol_name, start_line, language, tool, metric, value, computed_at)
                 VALUES ('src/a.ts', 'fn', 1, 'typescript', 'native', 'cyclomatic', 4, 0)`).run();
    expect(raw.prepare("SELECT 1 FROM pragma_table_info('nodes') WHERE name = 'return_type'").get()).toBeUndefined();
    raw.close();

    const db = DatabaseConnection.open(dbPath);
    const d = db.getDb();
    expect(getCurrentVersion(d)).toBe(CURRENT_SCHEMA_VERSION);
    // Upstream's v5 ran instead of being skipped.
    expect(d.prepare("SELECT 1 FROM pragma_table_info('nodes') WHERE name = 'return_type'").get()).toBeDefined();
    const versions = (d.prepare('SELECT version, description FROM schema_versions WHERE version IN (4, 5) ORDER BY version').all() as Array<{ version: number; description: string }>);
    expect(versions.map((v) => v.version)).toEqual([4, 5]);
    expect(versions[1]!.description).toMatch(/return_type/);
    // The fork's metrics survive, in the upgraded table.
    expect(new QueryBuilder(d).getAllComplexityMetrics()).toHaveLength(1);
    expect(d.prepare("SELECT 1 FROM pragma_table_info('complexity_metrics') WHERE name = 'start_column'").get()).toBeDefined();
    expect(d.prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'idx_complexity_unique'").get()).toBeUndefined();
    expect(d.prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'idx_complexity_unique_col'").get()).toBeDefined();
    db.close();

    // Opening it again is an ordinary open.
    const again = DatabaseConnection.open(dbPath);
    expect(getCurrentVersion(again.getDb())).toBe(CURRENT_SCHEMA_VERSION);
    again.close();
  });

  it('upgrades a complexity table that has the old unique index (no start_column)', () => {
    const dbPath = path.join(dir, 'old-index.db');
    DatabaseConnection.initialize(dbPath).close();
    // The table as the first port made it: no column, the column-less index.
    const { db: raw } = createDatabase(dbPath);
    raw.exec(`
      DROP TABLE complexity_metrics;
      CREATE TABLE complexity_metrics (
        id INTEGER PRIMARY KEY AUTOINCREMENT, file_path TEXT NOT NULL, node_id TEXT,
        symbol_name TEXT, start_line INTEGER, language TEXT NOT NULL, tool TEXT NOT NULL,
        metric TEXT NOT NULL, value REAL NOT NULL, computed_at INTEGER NOT NULL,
        FOREIGN KEY (node_id) REFERENCES nodes(id) ON DELETE SET NULL
      );
      CREATE UNIQUE INDEX idx_complexity_unique ON complexity_metrics(
        file_path, tool, metric, COALESCE(symbol_name, ''), COALESCE(start_line, -1));
      INSERT INTO complexity_metrics (file_path, symbol_name, start_line, language, tool, metric, value, computed_at)
        VALUES ('a.ts', NULL, 1, 'typescript', 'native', 'cyclomatic', 2, 0);
    `);
    raw.close();

    const db = DatabaseConnection.open(dbPath);
    const d = db.getDb();
    expect(d.prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'idx_complexity_unique'").get()).toBeUndefined();
    expect(d.prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'idx_complexity_unique_col'").get()).toBeDefined();
    const q = new QueryBuilder(d);
    expect(q.getAllComplexityMetrics()).toHaveLength(1);
    // The new key tells two same-line functions apart.
    q.insertComplexityRecords([
      { filePath: 'a.ts', symbolName: null, startLine: 1, startColumn: 4, language: 'typescript', tool: 'native', metric: 'cyclomatic', value: 3, computedAt: 0 },
      { filePath: 'a.ts', symbolName: null, startLine: 1, startColumn: 20, language: 'typescript', tool: 'native', metric: 'cyclomatic', value: 4, computedAt: 0 },
    ]);
    expect(q.getAllComplexityMetrics()).toHaveLength(3);
    db.close();
  });
});

describe('QueryBuilder complexity methods', () => {
  let dir: string;
  let db: DatabaseConnection;
  let queries: QueryBuilder;

  beforeEach(() => {
    dir = tempDir();
    db = DatabaseConnection.initialize(path.join(dir, 'test.db'));
    queries = new QueryBuilder(db.getDb());
  });

  afterEach(() => {
    db.close();
    cleanup(dir);
  });

  it('inserts and reads complexity records', () => {
    const now = Date.now();
    queries.insertComplexityRecords([
      {
        filePath: 'src/a.ts',
        symbolName: 'foo',
        startLine: 10,
        language: 'typescript',
        tool: 'native',
        metric: 'cyclomatic',
        value: 7,
        computedAt: now,
      },
      {
        filePath: 'src/a.ts',
        symbolName: null,
        startLine: null,
        language: 'typescript',
        tool: 'madge',
        metric: 'fan_in',
        value: 3,
        computedAt: now,
      },
      {
        filePath: 'src/b.py',
        symbolName: 'bar',
        startLine: 1,
        language: 'python',
        tool: 'native',
        metric: 'cyclomatic',
        value: 12,
        computedAt: now,
      },
    ]);

    const all = queries.getAllComplexityMetrics();
    expect(all).toHaveLength(3);

    const a = queries.getComplexityForFile('src/a.ts');
    expect(a).toHaveLength(2);
    // ordered by metric ASC, value DESC
    expect(a[0].metric).toBe('cyclomatic');
    expect(a[0].value).toBe(7);
    expect(a[1].metric).toBe('fan_in');
  });

  it('clearComplexityMetrics removes everything', () => {
    queries.insertComplexityRecords([
      {
        filePath: 'x.ts',
        symbolName: 'fn',
        startLine: 1,
        language: 'typescript',
        tool: 'native',
        metric: 'cyclomatic',
        value: 4,
        computedAt: Date.now(),
      },
    ]);
    expect(queries.getAllComplexityMetrics()).toHaveLength(1);
    queries.clearComplexityMetrics();
    expect(queries.getAllComplexityMetrics()).toHaveLength(0);
  });

  it('linkComplexityToNodes resolves node_id by file+name+line then file+name', () => {
    db.getDb()
      .prepare(
        `INSERT INTO nodes (id, kind, name, qualified_name, file_path, language,
           start_line, end_line, start_column, end_column,
           is_exported, is_async, is_static, is_abstract, updated_at)
         VALUES (?, 'function', 'precise', 'precise', 'src/a.ts', 'typescript',
           10, 20, 0, 0, 0, 0, 0, 0, ?)`
      )
      .run('node-precise', Date.now());
    db.getDb()
      .prepare(
        `INSERT INTO nodes (id, kind, name, qualified_name, file_path, language,
           start_line, end_line, start_column, end_column,
           is_exported, is_async, is_static, is_abstract, updated_at)
         VALUES (?, 'function', 'loose', 'loose', 'src/a.ts', 'typescript',
           50, 60, 0, 0, 0, 0, 0, 0, ?)`
      )
      .run('node-loose', Date.now());

    queries.insertComplexityRecords([
      {
        filePath: 'src/a.ts',
        symbolName: 'precise',
        startLine: 10,
        language: 'typescript',
        tool: 'native',
        metric: 'cyclomatic',
        value: 5,
        computedAt: Date.now(),
      },
      {
        filePath: 'src/a.ts',
        symbolName: 'loose',
        startLine: 999, // line mismatch — should still link via name fallback
        language: 'typescript',
        tool: 'native',
        metric: 'cyclomatic',
        value: 8,
        computedAt: Date.now(),
      },
      {
        filePath: 'src/a.ts',
        symbolName: 'unknown_symbol',
        startLine: 1,
        language: 'typescript',
        tool: 'native',
        metric: 'cyclomatic',
        value: 2,
        computedAt: Date.now(),
      },
    ]);

    queries.linkComplexityToNodes();

    const rows = queries.getAllComplexityMetrics();
    const precise = rows.find((r) => r.symbolName === 'precise');
    const loose = rows.find((r) => r.symbolName === 'loose');
    const unknown = rows.find((r) => r.symbolName === 'unknown_symbol');
    expect(precise?.nodeId).toBe('node-precise');
    expect(loose?.nodeId).toBe('node-loose');
    expect(unknown?.nodeId).toBeNull();
  });
});

describe('QueryBuilder complexity dedup + cascade (Fix 2 / Fix 5)', () => {
  let dir: string;
  let db: DatabaseConnection;
  let queries: QueryBuilder;

  beforeEach(() => {
    dir = tempDir();
    db = DatabaseConnection.initialize(path.join(dir, 'test.db'));
    queries = new QueryBuilder(db.getDb());
  });

  afterEach(() => {
    db.close();
    cleanup(dir);
  });

  it('insertComplexityRecords is idempotent against (file,tool,metric,symbol,line)', () => {
    const record = {
      filePath: 'src/dup.ts',
      symbolName: 'foo',
      startLine: 10,
      language: 'typescript',
      tool: 'native',
      metric: 'cyclomatic',
      value: 5,
      computedAt: Date.now(),
    };

    queries.insertComplexityRecords([record]);
    queries.insertComplexityRecords([{ ...record, value: 9 }]); // re-run with new value

    const all = queries.getAllComplexityMetrics();
    expect(all).toHaveLength(1);
    expect(all[0]!.value).toBe(9); // INSERT OR REPLACE keeps the latest value
  });

  it('storeComplexityRecords inserts and links atomically', () => {
    db.getDb()
      .prepare(
        `INSERT INTO nodes (id, kind, name, qualified_name, file_path, language,
           start_line, end_line, start_column, end_column,
           is_exported, is_async, is_static, is_abstract, updated_at)
         VALUES (?, 'function', 'fn', 'fn', 'src/x.ts', 'typescript',
           1, 2, 0, 0, 0, 0, 0, 0, ?)`
      )
      .run('node-1', Date.now());

    queries.storeComplexityRecords([
      {
        filePath: 'src/x.ts',
        symbolName: 'fn',
        startLine: 1,
        language: 'typescript',
        tool: 'native',
        metric: 'cyclomatic',
        value: 3,
        computedAt: Date.now(),
      },
    ]);

    const rows = queries.getAllComplexityMetrics();
    expect(rows).toHaveLength(1);
    expect(rows[0]!.nodeId).toBe('node-1'); // proves link ran in same call
  });

  it('deleteFile removes complexity_metrics rows for that file', () => {
    queries.insertComplexityRecords([
      {
        filePath: 'src/a.ts', symbolName: 'fn', startLine: 1,
        language: 'typescript', tool: 'native', metric: 'cyclomatic',
        value: 4, computedAt: Date.now(),
      },
      {
        filePath: 'src/b.ts', symbolName: 'gn', startLine: 1,
        language: 'typescript', tool: 'native', metric: 'cyclomatic',
        value: 6, computedAt: Date.now(),
      },
    ]);

    expect(queries.getAllComplexityMetrics()).toHaveLength(2);

    queries.deleteFile('src/a.ts');

    const remaining = queries.getAllComplexityMetrics();
    expect(remaining).toHaveLength(1);
    expect(remaining[0]!.filePath).toBe('src/b.ts');
  });
});

describe('Native analyzer warnings (Fix 3)', () => {
  let dir: string;

  beforeEach(() => {
    dir = tempDir();
  });

  afterEach(() => {
    cleanup(dir);
  });

  it('records a warning when a file cannot be read instead of failing silently', async () => {
    const { createNativeAnalyzer } = await import('../src/complexity/analyzers/native');
    const analyzer = createNativeAnalyzer();
    const warnings: import('../src/complexity/types').AnalyzerWarning[] = [];

    // Reference a .ts file that does not exist on disk — readFileSync will throw.
    const records = await analyzer.analyze({
      projectRoot: dir,
      files: ['missing.ts'],
      computedAt: Date.now(),
      warnings,
    });

    expect(records).toEqual([]);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]!.filePath).toBe('missing.ts');
    expect(warnings[0]!.tool).toBe('native');
    expect(warnings[0]!.reason).toMatch(/read failed/);
  });
});

describe('CodeGraph.analyzeComplexity', () => {
  let dir: string;
  let cg: CodeGraph;

  beforeEach(async () => {
    vi.mocked(execFile).mockClear();
    madgeUnavailable();
    dir = tempDir();
    fs.mkdirSync(path.join(dir, 'src', 'core'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'lib'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', 'core', 'route.ts'), [
      'export function route(kind: string, n: number): number {',
      '  if (kind === "a" && n > 0) return 1;',
      '  for (let i = 0; i < n; i++) { if (i % 2) return i; }',
      '  return n > 10 ? 2 : 3;',
      '}',
      '',
    ].join('\n'));
    fs.writeFileSync(path.join(dir, 'lib', 'util.py'), [
      'def check(x):',
      '    if x:',
      '        return 1',
      '    return 0',
      '',
    ].join('\n'));
    cg = await CodeGraph.init(dir, { index: true });
  });

  afterEach(() => {
    cg.close();
    cleanup(dir);
    restoreExecFile();
  });

  it('records cyclomatic complexity for every indexed language and links nodes', async () => {
    const summary = await cg.analyzeComplexity();
    expect(summary.toolsRun).toEqual(['native']);
    // madge is opt-in: not run, not even probed.
    expect(summary.toolsSkipped).toEqual([]);
    expect(vi.mocked(execFile).mock.calls.some((c) => c[0] === 'npx')).toBe(false);
    expect(summary.filesAnalyzed).toBe(2);
    expect(summary.warnings).toEqual([]);

    const rows = cg.getComplexityMetrics();
    const route = rows.find((r) => r.symbolName === 'route');
    // 1 + if + && + for + if + ternary
    expect(route?.value).toBe(6);
    expect(route?.filePath).toBe('src/core/route.ts');
    expect(route?.nodeId).toBeTruthy();
    const check = rows.find((r) => r.symbolName === 'check');
    expect(check?.value).toBe(2);
    expect(check?.language).toBe('python');

    expect(cg.getComplexityForFile('lib/util.py').map((r) => r.symbolName)).toEqual(['check']);
  });

  it('scopes a run to a directory and keeps the rest of the project\'s metrics', async () => {
    await cg.analyzeComplexity();
    expect(cg.getComplexityMetrics()).toHaveLength(2);

    const scoped = await cg.analyzeComplexity({ targetPath: 'src' });
    expect(scoped.filesAnalyzed).toBe(1);
    expect(cg.getComplexityMetrics().map((r) => r.filePath).sort()).toEqual(['lib/util.py', 'src/core/route.ts']);

    const byLanguage = await cg.analyzeComplexity({ language: 'python' });
    expect(byLanguage.filesAnalyzed).toBe(1);
    expect(cg.getComplexityMetrics()).toHaveLength(2);
  });

  it('drops a file\'s metrics when the file is re-indexed or removed', async () => {
    await cg.analyzeComplexity();
    fs.writeFileSync(path.join(dir, 'lib', 'util.py'), 'def check(x):\n    return x\n');
    await cg.sync();
    expect(cg.getComplexityForFile('lib/util.py')).toEqual([]);
    expect(cg.getComplexityForFile('src/core/route.ts')).toHaveLength(1);

    fs.rmSync(path.join(dir, 'src', 'core', 'route.ts'));
    await cg.sync();
    expect(cg.getComplexityMetrics()).toEqual([]);
  });

  it('serves codegraph_complexity: analyze, get with filters, get-file', async () => {
    const handler = new ToolHandler(cg);
    const text = (r: { content: Array<{ text?: string }> }) => r.content[0]!.text as string;

    const empty = await handler.execute('codegraph_complexity', { action: 'get' });
    expect(empty.isError).toBeFalsy();
    expect(text(empty)).toMatch(/No complexity metrics stored/);

    const analyzed = await handler.execute('codegraph_complexity', { action: 'analyze' });
    expect(analyzed.isError).toBeFalsy();
    expect(text(analyzed)).toMatch(/Metrics recorded:\*\* 2/);

    const top = await handler.execute('codegraph_complexity', { action: 'get', minValue: 5 });
    expect(text(top)).toMatch(/\*\*route\*\* — `src\/core\/route\.ts:1` → 6/);
    expect(text(top)).not.toMatch(/check/);

    const file = await handler.execute('codegraph_complexity', { action: 'get-file', filePath: 'lib/util.py' });
    expect(text(file)).toMatch(/\*\*check\*\* — `lib\/util\.py:1` → 2/);

    const missing = await handler.execute('codegraph_complexity', { action: 'get-file', filePath: 'nope.ts' });
    expect(missing.isError).toBeFalsy();
    expect(text(missing)).toMatch(/No complexity metrics found/);

    const bad = await handler.execute('codegraph_complexity', { action: 'explode' });
    expect(bad.isError).toBe(true);
  });
});

/**
 * Stand in for `npx --no-install madge`: the probe answers `version`, and a
 * graph call answers what `respond` returns for it.
 */
function fakeMadge(respond: (args: string[]) => { err?: Error | null; stdout: string }): string[][] {
  const calls: string[][] = [];
  vi.mocked(execFile).mockImplementation(((cmd: string, args: any, opts: any, cb: any) => {
    if (cmd !== 'npx') return (actualChildProcess.execFile as any)(cmd, args, opts, cb);
    const callback = typeof opts === 'function' ? opts : cb;
    calls.push(args);
    const reply = args.includes('--version') ? { err: null, stdout: '8.0.0' } : respond(args);
    setImmediate(() => callback(reply.err ?? null, reply.stdout, ''));
    return { on: () => {} } as any;
  }) as any);
  return calls;
}

function exitError(code: number): Error {
  return Object.assign(new Error(`Command failed with exit code ${code}`), { code });
}

describe('madge analyzer (opt-in)', () => {
  afterEach(restoreExecFile);

  it('builds the graph from every indexed JS/TS file and records only the scope', async () => {
    const calls = fakeMadge((args) => args.includes('--circular')
      ? { err: exitError(1), stdout: JSON.stringify([['src/b.ts', 'src/c.ts']]) } // --circular exits 1 on a cycle
      : { stdout: JSON.stringify({ 'lib/a.ts': ['src/b.ts'], 'src/b.ts': ['src/c.ts'], 'src/c.ts': ['src/b.ts'] }) });
    const { createMadgeAnalyzer } = await import('../src/complexity/analyzers/madge');
    const records = await createMadgeAnalyzer(true).analyze({
      projectRoot: os.tmpdir(),
      files: ['src/b.ts'],
      graphFiles: ['lib/a.ts', 'src/b.ts', 'src/c.ts'],
      computedAt: 0,
      warnings: [],
    });
    // Both top-level folders went to madge, not just the scope's.
    expect(calls[0]).toEqual(expect.arrayContaining(['lib', 'src']));
    const byMetric = Object.fromEntries(records.map((r) => [r.metric, r]));
    expect(records.every((r) => r.filePath === 'src/b.ts')).toBe(true);
    // lib/a.ts (outside the scope) and src/c.ts both import it.
    expect(byMetric.fan_in?.value).toBe(2);
    expect(byMetric.fan_out?.value).toBe(1);
    expect(byMetric.is_circular?.value).toBe(1);
  });

  it.each([
    ['a non-zero exit', { err: exitError(2), stdout: '' }],
    ['output that is not JSON', { stdout: 'Processed 3 files' }],
    ['JSON of the wrong shape', { stdout: '[1, 2]' }],
  ])('rejects %s', async (_name, reply) => {
    fakeMadge(() => reply);
    const { createMadgeAnalyzer } = await import('../src/complexity/analyzers/madge');
    await expect(createMadgeAnalyzer(true).analyze({
      projectRoot: os.tmpdir(), files: ['a.ts'], computedAt: 0, warnings: [],
    })).rejects.toThrow(/madge failed/);
  });
});

describe('CodeGraph.analyzeComplexity with madge', () => {
  let dir: string;
  let cg: CodeGraph;

  beforeEach(async () => {
    dir = tempDir();
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'py'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', 'a.ts'), "import { b } from './b';\nexport function a() { return b(); }\n");
    fs.writeFileSync(path.join(dir, 'src', 'b.ts'), 'export function b() { return 1; }\n');
    fs.writeFileSync(path.join(dir, 'py', 'm.py'), 'def m(x):\n    return x\n');
    cg = await CodeGraph.init(dir, { index: true });
  });

  afterEach(() => {
    cg.close();
    cleanup(dir);
    restoreExecFile();
  });

  it('stores madge metrics only when asked for', async () => {
    fakeMadge((args) => args.includes('--circular')
      ? { stdout: '[]' }
      : { stdout: JSON.stringify({ 'src/a.ts': ['src/b.ts'], 'src/b.ts': [] }) });
    const summary = await cg.analyzeComplexity({ madge: true });
    expect(summary.toolsRun).toEqual(['native', 'madge']);
    expect(cg.getComplexityForFile('src/b.ts').find((r) => r.metric === 'fan_in')?.value).toBe(1);
  });

  it('does not probe madge for a scope with no JS/TS files', async () => {
    const calls = fakeMadge(() => ({ stdout: '{}' }));
    const summary = await cg.analyzeComplexity({ madge: true, targetPath: 'py' });
    expect(calls).toEqual([]);
    expect(summary.toolsRun).toEqual(['native']);
  });

  it('keeps saved madge rows when a madge run fails, and says so', async () => {
    fakeMadge((args) => args.includes('--circular')
      ? { stdout: '[]' }
      : { stdout: JSON.stringify({ 'src/a.ts': ['src/b.ts'], 'src/b.ts': [] }) });
    await cg.analyzeComplexity({ madge: true });
    const saved = cg.getComplexityMetrics().filter((r) => r.tool === 'madge');
    expect(saved.length).toBeGreaterThan(0);

    fakeMadge(() => ({ err: exitError(1), stdout: 'Error: something broke' }));
    const summary = await cg.analyzeComplexity({ madge: true });
    expect(summary.toolsRun).toEqual(['native']);
    expect(summary.warnings).toEqual([expect.objectContaining({ tool: 'madge', reason: expect.stringMatching(/madge failed/) })]);
    expect(cg.getComplexityMetrics().filter((r) => r.tool === 'madge')).toHaveLength(saved.length);

    // A run without madge leaves them alone too.
    await cg.analyzeComplexity();
    expect(cg.getComplexityMetrics().filter((r) => r.tool === 'madge')).toHaveLength(saved.length);
  });

  it('stores two anonymous functions on one line as two rows', async () => {
    fs.writeFileSync(path.join(dir, 'src', 'b.ts'), 'export const r = [1].map((x) => x || 0).filter((y) => y && 1);\n');
    await cg.sync();
    const summary = await cg.analyzeComplexity();
    const anon = cg.getComplexityForFile('src/b.ts').filter((r) => r.symbolName === null);
    expect(anon).toHaveLength(2);
    expect(summary.metricsRecorded).toBe(cg.getComplexityMetrics().length);
  });
});
