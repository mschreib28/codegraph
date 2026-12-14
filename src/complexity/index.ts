/**
 * ComplexityAnalyzer
 *
 * Orchestrates the per-language complexity analyzers (native AST + madge) and
 * persists results into the `complexity_metrics` table.
 *
 * The native analyzer covers cyclomatic complexity for every tree-sitter
 * language codegraph already parses. madge stays as an optional supplement
 * for JS/TS dependency metrics (fan-in / fan-out / circular).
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
  onProgress?: (p: ComplexityProgress) => void;
}

export class ComplexityAnalyzer {
  constructor(
    private projectRoot: string,
    private queries: QueryBuilder
  ) {}

  async analyze(options: AnalyzeOptions = {}): Promise<ComplexityRunSummary> {
    const start = Date.now();
    const onProgress = options.onProgress;

    onProgress?.({ phase: 'detecting', current: 0, total: 1 });
    const tools = await detectAvailableTools(this.projectRoot);
    onProgress?.({ phase: 'detecting', current: 1, total: 1 });

    // The files the index tracks: the scan's ignore rules, `codegraph.json`
    // excludes, extension overrides and size limits have already been applied,
    // and each carries the language it was parsed as.
    const prefix = normalizeTargetPath(options.targetPath);
    const fileLanguages = new Map<string, Language>();
    for (const file of this.queries.getAllFiles()) {
      if (prefix && file.path !== prefix && !file.path.startsWith(prefix + '/')) continue;
      if (options.language && file.language !== options.language) continue;
      fileLanguages.set(file.path, file.language);
    }
    const filesByLang = groupByLanguage(fileLanguages);

    const computedAt = Date.now();
    const analyzers = buildAnalyzers(tools);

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
        computedAt,
        warnings,
      };
      try {
        const records = await analyzer.analyze(ctx);
        for (const r of records) allRecords.push(r);
        toolsRun.push(analyzer.tool);
      } catch (err) {
        toolsSkipped.push({
          tool: analyzer.tool,
          reason: err instanceof Error ? err.message : String(err),
        });
      }
      onProgress?.({ phase: 'analyzing', tool: analyzer.tool, current: i + 1, total: analyzers.length });
    }

    onProgress?.({ phase: 'storing', current: 0, total: allRecords.length });
    if (allRecords.length > 0 || fileLanguages.size > 0) {
      // Replace prior data for the analyzed scope so a re-run reflects current
      // state (a function that was deleted or renamed loses its row), while a
      // scoped run leaves the rest of the project's metrics alone. Clear,
      // insert and link share one transaction.
      this.queries.replaceComplexityRecords(allRecords, scopeOf(prefix, options.language, fileLanguages));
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

function buildAnalyzers(tools: ToolAvailability): LanguageAnalyzer[] {
  return [
    createNativeAnalyzer(),
    createMadgeAnalyzer(tools.madge),
  ];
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
