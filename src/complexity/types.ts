/**
 * Complexity analysis types.
 */

import { Language } from '../types';

export type ComplexityTool = 'native' | 'madge';
// The native analyzer emits 'cyclomatic' (one row per function). madge, run
// only when asked for (`codegraph complexity --madge`), emits 'fan_in',
// 'fan_out' and 'is_circular' (one row per JS/TS file). 'maintainability' is
// reserved for a future scorer; nothing emits it yet.
export type ComplexityMetric =
  | 'cyclomatic'
  | 'maintainability'
  | 'fan_in'
  | 'fan_out'
  | 'is_circular';

/**
 * One complexity measurement. file-level metrics have nodeId = null.
 */
export interface ComplexityRecord {
  filePath: string;          // project-relative
  nodeId?: string | null;    // links to nodes.id when available
  symbolName?: string | null;
  startLine?: number | null;
  /**
   * Column the symbol starts at (0-based, as tree-sitter and the nodes table
   * count). Part of the dedup key: two anonymous functions on one line are
   * two rows.
   */
  startColumn?: number | null;
  language: Language;
  tool: ComplexityTool;
  metric: ComplexityMetric;
  value: number;
  computedAt: number;
}

export interface ToolAvailability {
  /**
   * madge (fan-in/out + circular deps). Probed only when a run asks for it:
   * the probe and the run execute the project's own madge install.
   */
  madge: boolean;
}

export interface AnalyzerWarning {
  filePath: string;
  reason: string;
  tool: ComplexityTool;
}

export interface AnalyzerContext {
  projectRoot: string;
  files: string[];           // project-relative file paths
  /**
   * Language each file was indexed as, when known. Analyzers fall back to
   * detecting it from the extension; the index knows better (a Flow-typed
   * `.js` is indexed as TSX, a project can remap extensions).
   */
  fileLanguages?: Map<string, Language>;
  /**
   * Every indexed file the analyzer may read to build a whole-project graph
   * (madge), while records are emitted for `files` only. Defaults to `files`.
   */
  graphFiles?: string[];
  computedAt: number;
  /** Analyzers push per-file failures here so the orchestrator can surface them. */
  warnings: AnalyzerWarning[];
}

export interface LanguageAnalyzer {
  /** Languages this analyzer handles. */
  languages: Language[];
  /** Tool name used by this analyzer (for warnings). */
  tool: ComplexityTool;
  /** True if the underlying tool was found on the system. */
  available: boolean;
  /** Run the tool and return records. Files passed in are pre-filtered to handled languages. */
  analyze(ctx: AnalyzerContext): Promise<ComplexityRecord[]>;
}

export interface ComplexityRunSummary {
  filesAnalyzed: number;
  metricsRecorded: number;
  toolsRun: ComplexityTool[];
  toolsSkipped: { tool: ComplexityTool; reason: string }[];
  /**
   * Per-file failures (parse error, unreadable file), and a tool run that
   * failed as a whole (filePath is the run's scope). Empty on a clean run.
   */
  warnings: AnalyzerWarning[];
  durationMs: number;
}

export interface ComplexityProgress {
  phase: 'detecting' | 'analyzing' | 'storing';
  tool?: ComplexityTool;
  current: number;
  total: number;
}
