/**
 * ComplexityAnalyzer
 *
 * Orchestrates the per-language complexity analyzers (native AST + madge) and
 * persists results into the `complexity_metrics` table.
 *
 * The native analyzer covers cyclomatic complexity for every tree-sitter
 * language codegraph already parses, and runs no project code. madge is an
 * opt-in supplement (`madge: true`, `codegraph complexity --madge`) for JS/TS
 * dependency metrics (fan-in / fan-out / circular); it runs the project's own
 * madge install, so it is never run by default or from the MCP tool.
 *
 * Indexing-only code: `src/index.ts` reaches this module through `engine()`
 * (`src/lazy-engine.ts`), never with an import of its own.
 */

import { Language } from '../types';
import { QueryBuilder } from '../db/queries';
import { detectAvailableTools } from './tool-detection';
import { createNativeAnalyzer } from './analyzers/native';
import { createMadgeAnalyzer } from './analyzers/madge';
import {
  AnalyzerContext,
  AnalyzerWarning,
  ComplexityProgress,
  ComplexityRecord,
  ComplexityRunSummary,
  ComplexityTool,
  LanguageAnalyzer,
  ToolAvailability,
} from './types';

export * from './types';
export { detectAvailableTools } from './tool-detection';

export interface AnalyzeOptions {
  /** Restrict to a single language (e.g. 'python') if set. */
  language?: Language;
  /**
   * Restrict analysis to this subdirectory, relative to the project root.
   * Only grammars for languages present in that subtree are loaded — e.g.
   * running from a pure-Python directory skips the TypeScript WASM parser.
   * Metrics for files outside it are kept.
   */
  targetPath?: string;
  /**
   * Also run madge for JS/TS fan-in / fan-out / circular metrics. Off by
   * default: madge is the PROJECT's own install (`npx --no-install madge`),
   * so turning it on runs code from the project's node_modules. Nothing is
   * probed or run unless this is set and JS/TS files are in scope.
   */
  madge?: boolean;
  onProgress?: (p: ComplexityProgress) => void;
}

/** Languages madge reads. */
const MADGE_LANGUAGES: ReadonlySet<Language> = new Set(['typescript', 'javascript', 'tsx', 'jsx']);

export class ComplexityAnalyzer {
  constructor(
    private projectRoot: string,
    private queries: QueryBuilder
  ) {}

  async analyze(options: AnalyzeOptions = {}): Promise<ComplexityRunSummary> {
    const start = Date.now();
    const onProgress = options.onProgress;

    // The files the index tracks: the scan's ignore rules, `codegraph.json`
    // excludes, extension overrides and size limits have already been applied,
    // and each carries the language it was parsed as.
    const prefix = normalizeTargetPath(options.targetPath);
    const fileLanguages = new Map<string, Language>();
    const allJsTs: string[] = [];
    for (const file of this.queries.getAllFiles()) {
      if (MADGE_LANGUAGES.has(file.language)) allJsTs.push(file.path);
      if (prefix && file.path !== prefix && !file.path.startsWith(prefix + '/')) continue;
      if (options.language && file.language !== options.language) continue;
      fileLanguages.set(file.path, file.language);
    }
    const filesByLang = groupByLanguage(fileLanguages);

    // madge only on request, and probed only when it has something to read.
    const wantMadge = options.madge === true && [...MADGE_LANGUAGES].some((l) => filesByLang.has(l));
    let tools: ToolAvailability = { madge: false };
    if (wantMadge) {
      onProgress?.({ phase: 'detecting', current: 0, total: 1 });
      tools = await detectAvailableTools(this.projectRoot);
      onProgress?.({ phase: 'detecting', current: 1, total: 1 });
    }

    const computedAt = Date.now();
    const analyzers = buildAnalyzers(tools, wantMadge);

    const allRecords: ComplexityRecord[] = [];
    const toolsRun: ComplexityTool[] = [];
    const toolsSkipped: { tool: ComplexityTool; reason: string }[] = [];
    const warnings: AnalyzerWarning[] = [];

    onProgress?.({ phase: 'analyzing', current: 0, total: analyzers.length });

    for (let i = 0; i < analyzers.length; i++) {
      const analyzer = analyzers[i]!;
      const files = collectFilesForAnalyzer(filesByLang, analyzer);
      if (files.length === 0) {
        onProgress?.({ phase: 'analyzing', tool: analyzer.tool, current: i + 1, total: analyzers.length });
        continue;
      }
      if (!analyzer.available) {
        toolsSkipped.push({ tool: analyzer.tool, reason: missingToolReason(analyzer.tool) });
        onProgress?.({ phase: 'analyzing', tool: analyzer.tool, current: i + 1, total: analyzers.length });
        continue;
      }
      const ctx: AnalyzerContext = {
        projectRoot: this.projectRoot,
        files,
        fileLanguages,
        graphFiles: analyzer.tool === 'madge' ? allJsTs : undefined,
        computedAt,
        warnings,
      };
      try {
        const records = await analyzer.analyze(ctx);
        for (const r of records) allRecords.push(r);
        toolsRun.push(analyzer.tool);
      } catch (err) {
        // A failed run is a warning, and the tool's saved rows stay: it is
        // not in toolsRun, so nothing of it is replaced below.
        warnings.push({
          filePath: prefix ?? '.',
          tool: analyzer.tool,
          reason: err instanceof Error ? err.message : String(err),
        });
      }
      onProgress?.({ phase: 'analyzing', tool: analyzer.tool, current: i + 1, total: analyzers.length });
    }

    onProgress?.({ phase: 'storing', current: 0, total: allRecords.length });
    if (toolsRun.length > 0) {
      // Replace the rows of the tools that ran, for the analyzed scope, so a
      // re-run reflects current state (a deleted or renamed function loses its
      // row). Rows of a tool that didn't run or failed are kept, and so are
      // the rest of the project's on a scoped run. One transaction.
      this.queries.replaceComplexityRecords(allRecords, scopeOf(prefix, options.language, fileLanguages), toolsRun);
    }
    onProgress?.({ phase: 'storing', current: allRecords.length, total: allRecords.length });

    const filesAnalyzed = new Set(allRecords.map(r => r.filePath)).size;

    return {
      filesAnalyzed,
      metricsRecorded: allRecords.length,
      toolsRun,
      toolsSkipped,
      warnings,
      durationMs: Date.now() - start,
    };
  }
}

/** POSIX, no leading `./`, no trailing slash; null for the whole project. */
function normalizeTargetPath(targetPath: string | undefined): string | null {
  if (!targetPath) return null;
  const p = targetPath.replace(/\\/g, '/').replace(/^\.\/+/, '').replace(/\/+$/, '');
  return p && p !== '.' ? p : null;
}

/**
 * What a run replaces: everything on a whole-project run, otherwise just the
 * files it looked at.
 */
function scopeOf(
  prefix: string | null,
  language: Language | undefined,
  files: Map<string, Language>
): string[] | null {
  if (!prefix && !language) return null;
  return [...files.keys()];
}

function buildAnalyzers(tools: ToolAvailability, withMadge: boolean): LanguageAnalyzer[] {
  const analyzers = [createNativeAnalyzer()];
  if (withMadge) analyzers.push(createMadgeAnalyzer(tools.madge));
  return analyzers;
}

function groupByLanguage(files: Map<string, Language>): Map<Language, string[]> {
  const map = new Map<Language, string[]>();
  for (const [file, lang] of files) {
    if (lang === 'unknown') continue;
    let bucket = map.get(lang);
    if (!bucket) { bucket = []; map.set(lang, bucket); }
    bucket.push(file);
  }
  return map;
}

function collectFilesForAnalyzer(
  byLang: Map<Language, string[]>,
  analyzer: LanguageAnalyzer
): string[] {
  const out: string[] = [];
  for (const lang of analyzer.languages) {
    const bucket = byLang.get(lang);
    if (bucket) for (const f of bucket) out.push(f);
  }
  return out;
}

function missingToolReason(tool: ComplexityTool): string {
  switch (tool) {
    case 'madge': return 'madge not found — install with `npm i -D madge`';
    case 'native': return 'native AST analyzer unavailable (this should not happen)';
  }
}
