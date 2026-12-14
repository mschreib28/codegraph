/**
 * madge analyzer: derives JS/TS dependency metrics (fan-in, fan-out, circular).
 *
 * `madge --json` emits a map of file → list of files it depends on. From this
 * we count outgoing deps per file (fan-out) and reverse it to get fan-in. We
 * also flag files that participate in any circular dependency cycle.
 */

import { execFile } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { Language } from '../../types';
import { AnalyzerContext, ComplexityRecord, LanguageAnalyzer } from '../types';

const SUPPORTED_LANGUAGES: Language[] = ['typescript', 'javascript', 'tsx', 'jsx'];
const TIMEOUT_MS = 180_000;

export interface MadgeJson { [file: string]: string[] }

/**
 * Run madge and parse its JSON. Rejects when the command fails or prints
 * something that is not the expected JSON, so a broken run is reported and
 * never read as "no dependencies" (which would overwrite saved metrics).
 * `--circular` exits non-zero when it finds a cycle, so for it a non-zero
 * exit with a valid array on stdout is a success.
 */
export function runMadge(projectRoot: string, paths: string[], json: 'deps'): Promise<MadgeJson>;
export function runMadge(projectRoot: string, paths: string[], json: 'circular'): Promise<string[][]>;
export function runMadge(projectRoot: string, paths: string[], json: 'deps' | 'circular'): Promise<MadgeJson | string[][]> {
  return new Promise((resolve, reject) => {
    // --basedir keeps madge's output relative to the project root, as the
    // indexed paths are, whatever roots are passed. A tsconfig is passed only
    // when there is one: madge fails outright on a missing --ts-config.
    const baseArgs = [
      '--no-install',
      'madge',
      '--json',
      '--basedir', '.',
      ...(fs.existsSync(path.join(projectRoot, 'tsconfig.json')) ? ['--ts-config', 'tsconfig.json'] : []),
      '--extensions', 'ts,tsx,js,jsx,mjs,cjs',
    ];
    const args = json === 'circular'
      ? [...baseArgs, '--circular', ...paths]
      : [...baseArgs, ...paths];
    execFile('npx', args, {
      cwd: projectRoot,
      timeout: TIMEOUT_MS,
      windowsHide: true,
      maxBuffer: 128 * 1024 * 1024,
    }, (err, stdout, stderr) => {
      const fail = (why: string) => {
        const detail = String(stderr ?? '').trim().split('\n')[0];
        reject(new Error(`madge ${json === 'circular' ? '--circular ' : ''}failed: ${why}${detail ? ` (${detail})` : ''}`));
      };
      let parsed: unknown;
      try {
        parsed = JSON.parse(String(stdout ?? ''));
      } catch {
        fail(err ? err.message : 'output was not JSON');
        return;
      }
      if (json === 'circular') {
        if (Array.isArray(parsed) && parsed.every((c) => Array.isArray(c))) resolve(parsed as string[][]);
        else fail(err ? err.message : 'unexpected --circular output');
        return;
      }
      if (err) { fail(err.message); return; }
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        && Object.values(parsed).every((v) => Array.isArray(v))) {
        resolve(parsed as MadgeJson);
      } else {
        fail('unexpected output');
      }
    });
  });
}

export function createMadgeAnalyzer(available: boolean): LanguageAnalyzer {
  return {
    languages: SUPPORTED_LANGUAGES,
    tool: 'madge',
    available,
    async analyze(ctx: AnalyzerContext): Promise<ComplexityRecord[]> {
      if (!available || ctx.files.length === 0) return [];

      // The graph is built from every indexed JS/TS file, so a file's fan-in
      // counts importers outside a scoped run's folder; records are kept for
      // the scope's files only. madge takes entry roots, not a long file
      // list: pass the distinct top-level dirs.
      const roots = collectRoots(ctx.graphFiles ?? ctx.files);
      const deps = await runMadge(ctx.projectRoot, roots, 'deps');
      const circular = await runMadge(ctx.projectRoot, roots, 'circular');

      // Paths are relative to the project root (--basedir); made POSIX like the index.
      const posix = (p: string) => p.replace(/\\/g, '/');
      const fanOut = new Map<string, number>();
      const fanIn = new Map<string, number>();
      for (const [rawFile, targets] of Object.entries(deps)) {
        const file = posix(rawFile);
        fanOut.set(file, targets.length);
        for (const rawTarget of targets) {
          const tgt = posix(rawTarget);
          fanIn.set(tgt, (fanIn.get(tgt) ?? 0) + 1);
          if (!fanOut.has(tgt)) fanOut.set(tgt, 0);
        }
      }

      const circularSet = new Set<string>();
      for (const cycle of circular) {
        for (const f of cycle) circularSet.add(posix(f));
      }

      const fileSet = new Set(ctx.files);
      const records: ComplexityRecord[] = [];
      for (const file of new Set([...fanOut.keys(), ...fanIn.keys()])) {
        if (!fileSet.has(file)) continue;

        const language = ctx.fileLanguages?.get(file) ?? inferLanguage(file);
        const out = fanOut.get(file) ?? 0;
        const incoming = fanIn.get(file) ?? 0;
        records.push({
          filePath: file, language, tool: 'madge', metric: 'fan_out',
          value: out, computedAt: ctx.computedAt,
        });
        records.push({
          filePath: file, language, tool: 'madge', metric: 'fan_in',
          value: incoming, computedAt: ctx.computedAt,
        });
        if (circularSet.has(file)) {
          records.push({
            filePath: file, language, tool: 'madge', metric: 'is_circular',
            value: 1, computedAt: ctx.computedAt,
          });
        }
      }
      return records;
    },
  };
}

function collectRoots(files: string[]): string[] {
  const tops = new Set<string>();
  for (const f of files) {
    // Indexed paths are POSIX on every platform.
    const top = f.replace(/\\/g, '/').split('/')[0];
    if (top) tops.add(top);
  }
  return Array.from(tops);
}

function inferLanguage(filePath: string): Language {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === '.ts') return 'typescript';
  if (ext === '.tsx') return 'tsx';
  if (ext === '.jsx') return 'jsx';
  return 'javascript';
}
