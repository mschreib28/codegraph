/**
 * Native cyclomatic-complexity analyzer.
 *
 * Walks the tree-sitter ASTs that codegraph already produces during indexing
 * and counts decision points per function. No external tool required, so it
 * works for every language with a tree-sitter grammar — including Angular and
 * other TypeScript projects where the previous ESLint-based path silently
 * produced zero metrics on flat-config v9.
 *
 * Grammars are the same web-tree-sitter WASM grammars the extractor loads, via
 * `extraction/grammars`; only the languages present in the batch are loaded.
 *
 * Cyclomatic complexity = 1 + sum of decision points inside the function body,
 * stopping at nested function boundaries (so nested closures get their own
 * count rather than inflating the outer function's number).
 */

import * as fs from 'fs';
import * as path from 'path';
import type { Node as TSNode } from 'web-tree-sitter';
import { Language } from '../../types';
import { getParser, initGrammars, loadGrammarsForLanguages, detectLanguage } from '../../extraction/grammars';
import { AnalyzerContext, ComplexityRecord, LanguageAnalyzer } from '../types';

interface LanguageRule {
  /** Node types whose subtree is one cyclomatic-complexity unit. */
  functionNodes: Set<string>;
  /** Node types that add +1 to the enclosing function's CC. */
  decisionNodes: Set<string>;
  /**
   * Node types whose `operator` field text counts as a decision when it
   * matches one of these strings. Covers `&&`, `||`, `??`, etc.
   */
  binaryOps: { nodeTypes: Set<string>; operators: Set<string> };
  /**
   * Field on a function node that holds its name. `null` for languages where
   * we want to keep the symbol anonymous everywhere (rare).
   */
  nameField: string | null;
  /**
   * When the name field is absent, the first direct named child of one of
   * these types is the name (Kotlin's and Dart's grammars give no field).
   */
  nameChildTypes?: Set<string>;
  /** Function nodes that never carry a name (a C++ lambda's declarator is its parameters). */
  unnamedNodes?: Set<string>;
  /**
   * An unnamed function assigned where its parent names it (`const f = () =>`,
   * a class field): parent node type -> the parent's field holding the name.
   */
  nameFromParent?: Record<string, string>;
  /** Name read by hand, for grammars where it sits in a child node (Pascal). */
  nameOf?: (node: TSNode) => string | null;
  /**
   * Grammars that put a function's body beside its signature rather than in
   * it (Dart): the body node of type `body` that follows a signature, or the
   * signature's wrapper, is walked as part of that function.
   */
  siblingBody?: { body: string; wrappers: Set<string> };
}

const LANGUAGE_RULES: Partial<Record<Language, LanguageRule>> = {
  // tree-sitter-javascript / tree-sitter-typescript share most node names.
  typescript: jsLikeRules(),
  tsx: jsLikeRules(),
  javascript: jsLikeRules(),
  jsx: jsLikeRules(),

  python: {
    functionNodes: new Set(['function_definition', 'lambda']),
    decisionNodes: new Set([
      'if_statement',
      'elif_clause',
      'for_statement',
      'while_statement',
      'except_clause',
      'case_clause',
      'conditional_expression',
    ]),
    binaryOps: {
      nodeTypes: new Set(['boolean_operator']),
      operators: new Set(['and', 'or']),
    },
    nameField: 'name',
  },

  go: {
    functionNodes: new Set(['function_declaration', 'method_declaration', 'func_literal']),
    decisionNodes: new Set([
      'if_statement',
      'for_statement',
      'expression_case',
      'default_case',
      'type_case',
      'communication_case',
    ]),
    binaryOps: {
      nodeTypes: new Set(['binary_expression']),
      operators: new Set(['&&', '||']),
    },
    nameField: 'name',
  },

  rust: {
    functionNodes: new Set(['function_item', 'closure_expression']),
    decisionNodes: new Set([
      'if_expression',
      'match_arm',
      'while_expression',
      'for_expression',
      'loop_expression',
      'try_expression',
    ]),
    binaryOps: {
      nodeTypes: new Set(['binary_expression']),
      operators: new Set(['&&', '||']),
    },
    nameField: 'name',
  },

  java: {
    functionNodes: new Set(['method_declaration', 'constructor_declaration', 'lambda_expression']),
    decisionNodes: new Set([
      'if_statement',
      'for_statement',
      'enhanced_for_statement',
      'while_statement',
      'do_statement',
      'switch_block_statement_group',
      'catch_clause',
      'ternary_expression',
    ]),
    binaryOps: {
      nodeTypes: new Set(['binary_expression']),
      operators: new Set(['&&', '||']),
    },
    nameField: 'name',
  },

  c: cLikeRules(),
  cpp: {
    ...cLikeRules(),
    functionNodes: new Set(['function_definition', 'lambda_expression']),
    unnamedNodes: new Set(['lambda_expression']),
  },

  csharp: {
    functionNodes: new Set([
      'method_declaration',
      'constructor_declaration',
      'local_function_statement',
      'lambda_expression',
      'anonymous_method_expression',
    ]),
    decisionNodes: new Set([
      'if_statement',
      'for_statement',
      'for_each_statement',
      'foreach_statement',
      'while_statement',
      'do_statement',
      'switch_section',
      'catch_clause',
      'conditional_expression',
    ]),
    binaryOps: {
      nodeTypes: new Set(['binary_expression']),
      operators: new Set(['&&', '||', '??']),
    },
    nameField: 'name',
  },

  php: {
    functionNodes: new Set([
      'function_definition',
      'method_declaration',
      'arrow_function',
      'anonymous_function',
      'anonymous_function_creation_expression',
    ]),
    decisionNodes: new Set([
      'if_statement',
      'else_if_clause',
      'for_statement',
      'foreach_statement',
      'while_statement',
      'do_statement',
      'case_statement',
      'catch_clause',
      'conditional_expression',
    ]),
    binaryOps: {
      nodeTypes: new Set(['binary_expression']),
      operators: new Set(['&&', '||', 'and', 'or', 'xor', '??']),
    },
    nameField: 'name',
  },

  ruby: {
    functionNodes: new Set(['method', 'singleton_method', 'lambda', 'block', 'do_block']),
    decisionNodes: new Set([
      'if',
      'elsif',
      'unless',
      'while',
      'until',
      'for',
      'when',
      'rescue',
      'conditional',
    ]),
    binaryOps: {
      nodeTypes: new Set(['binary']),
      operators: new Set(['&&', '||', 'and', 'or']),
    },
    nameField: 'name',
  },

  swift: {
    functionNodes: new Set(['function_declaration', 'init_declaration', 'lambda_literal']),
    decisionNodes: new Set([
      'if_statement',
      'guard_statement',
      'for_statement',
      'while_statement',
      'repeat_while_statement',
      'switch_entry',
      'catch_clause',
    ]),
    binaryOps: {
      nodeTypes: new Set(['conjunction_expression', 'disjunction_expression']),
      operators: new Set(['&&', '||']),
    },
    nameField: 'name',
  },

  kotlin: {
    functionNodes: new Set(['function_declaration', 'anonymous_function', 'lambda_literal']),
    decisionNodes: new Set([
      'if_expression',
      'when_entry',
      'for_statement',
      'while_statement',
      'do_while_statement',
      'catch_block',
    ]),
    binaryOps: {
      nodeTypes: new Set(['conjunction_expression', 'disjunction_expression']),
      operators: new Set(['&&', '||']),
    },
    nameField: 'name',
    nameChildTypes: new Set(['simple_identifier']),
  },

  dart: {
    // A Dart function is a signature followed by a sibling function_body (a
    // method wraps its signature in method_signature); a closure keeps its
    // body inside function_expression.
    functionNodes: new Set(['function_signature', 'function_expression']),
    decisionNodes: new Set([
      'if_statement',
      'for_statement',
      'while_statement',
      'do_statement',
      'switch_statement_case',
      'switch_case',
      'catch_clause',
      'conditional_expression',
    ]),
    binaryOps: {
      nodeTypes: new Set(['logical_and_expression', 'logical_or_expression', 'if_null_expression']),
      operators: new Set(['&&', '||', '??']),
    },
    nameField: 'name',
    nameChildTypes: new Set(['identifier']),
    siblingBody: { body: 'function_body', wrappers: new Set(['method_signature']) },
  },

  pascal: {
    // tree-sitter-pascal: a routine with a body is defProc (its heading is a
    // declProc child holding the name); anonymous methods are lambda.
    functionNodes: new Set(['defProc', 'lambda']),
    decisionNodes: new Set([
      'if',
      'ifElse',
      'for',
      'foreach',
      'while',
      'repeat',
      'caseCase',
      'exceptionHandler',
    ]),
    binaryOps: {
      nodeTypes: new Set(['exprBinary']),
      operators: new Set(['and', 'or']),
    },
    nameField: null,
    nameOf: (node) => {
      const heading = node.namedChildren.find((c) => c?.type === 'declProc');
      return heading?.childForFieldName('name')?.text || null;
    },
  },
};

function jsLikeRules(): LanguageRule {
  return {
    functionNodes: new Set([
      'function_declaration',
      'function_expression',
      'arrow_function',
      'method_definition',
      'generator_function_declaration',
      'generator_function',
      'function',
    ]),
    decisionNodes: new Set([
      'if_statement',
      'for_statement',
      'for_in_statement',
      'while_statement',
      'do_statement',
      'switch_case',
      'catch_clause',
      'ternary_expression',
    ]),
    binaryOps: {
      nodeTypes: new Set(['binary_expression']),
      operators: new Set(['&&', '||', '??']),
    },
    nameField: 'name',
    // The graph names these functions after their variable or field, so the
    // metric links to that node.
    nameFromParent: {
      variable_declarator: 'name',
      public_field_definition: 'name',
      field_definition: 'property',
    },
  };
}

function cLikeRules(): LanguageRule {
  return {
    functionNodes: new Set(['function_definition']),
    decisionNodes: new Set([
      'if_statement',
      'for_statement',
      'while_statement',
      'do_statement',
      'case_statement',
      'conditional_expression',
    ]),
    binaryOps: {
      nodeTypes: new Set(['binary_expression']),
      operators: new Set(['&&', '||']),
    },
    nameField: 'declarator',
  };
}

const SUPPORTED_LANGUAGES: Language[] = Object.keys(LANGUAGE_RULES) as Language[];

interface FunctionEntry {
  node: TSNode;
  rule: LanguageRule;
  count: number;
}

function getFunctionName(node: TSNode, rule: LanguageRule): string | null {
  if (rule.unnamedNodes?.has(node.type)) return null;
  if (rule.nameOf) return rule.nameOf(node);
  const named = rule.nameField ? node.childForFieldName(rule.nameField) : null;
  if (!named && rule.nameFromParent && node.parent) {
    const field = rule.nameFromParent[node.parent.type];
    const name = field ? node.parent.childForFieldName(field) : null;
    if (name) return name.text || null;
  }
  if (!named) {
    if (!rule.nameChildTypes) return null;
    const child = node.namedChildren.find((c) => c !== null && rule.nameChildTypes!.has(c.type));
    return child?.text || null;
  }
  // C/C++ name lives nested inside the declarator subtree — descend until we hit
  // an identifier, otherwise return the whole declarator text as a fallback.
  if (rule.nameField === 'declarator') {
    const ident = findFirstIdentifier(named);
    if (ident) return ident.text;
    return named.text || null;
  }
  return named.text || null;
}

/** Longest operator any rule lists (`and`, `xor`): a longer child is an operand. */
const MAX_OPERATOR_LENGTH = 3;

/**
 * How many of a binary node's direct children are counted operators. Grammars
 * differ in where the operator sits: an `operator` field (JS, Go), an
 * anonymous token (Kotlin, Swift), a named token node (Dart's
 * logical_and_operator, Pascal's kAnd), so every short direct child is
 * checked. Case-insensitive for Pascal's `AND`.
 */
function countOperators(node: TSNode, operators: Set<string>): number {
  let count = 0;
  for (const child of node.children) {
    if (!child || child.endIndex - child.startIndex > MAX_OPERATOR_LENGTH) continue;
    if (operators.has(child.text.toLowerCase())) count++;
  }
  return count;
}

function findFirstIdentifier(node: TSNode): TSNode | null {
  if (node.type === 'identifier' || node.type === 'field_identifier' || node.type === 'type_identifier') {
    return node;
  }
  for (const child of node.namedChildren) {
    if (!child) continue;
    const found = findFirstIdentifier(child);
    if (found) return found;
  }
  return null;
}

function analyzeFile(
  filePath: string,
  content: string,
  language: Language,
  computedAt: number
): ComplexityRecord[] {
  const rule = LANGUAGE_RULES[language];
  if (!rule) return [];

  const parser = getParser(language);
  if (!parser) return [];

  const tree = parser.parse(content);
  if (!tree) return [];
  try {
    return walkTree(tree.rootNode, rule, filePath, language, computedAt);
  } finally {
    // Trees live in WASM memory: free each one, or a large project's run
    // grows the heap by every file it parsed.
    tree.delete();
  }
}

function walkTree(
  root: TSNode,
  rule: LanguageRule,
  filePath: string,
  language: Language,
  computedAt: number
): ComplexityRecord[] {
  const records: ComplexityRecord[] = [];
  const stack: FunctionEntry[] = [];

  // Dart bodies already walked as part of the signature before them.
  const consumed = new Set<number>();

  function walk(node: TSNode): void {
    const isFunction = rule.functionNodes.has(node.type);

    if (isFunction) {
      stack.push({ node, rule, count: 1 });
    } else if (stack.length > 0) {
      const top = stack[stack.length - 1]!;
      if (rule.decisionNodes.has(node.type)) {
        top.count += 1;
      } else if (rule.binaryOps.nodeTypes.has(node.type)) {
        top.count += countOperators(node, rule.binaryOps.operators);
      }
    }

    for (const child of node.namedChildren) {
      if (!child || consumed.has(child.id)) continue;
      walk(child);
    }

    if (isFunction) {
      if (rule.siblingBody) {
        const anchor = node.parent && rule.siblingBody.wrappers.has(node.parent.type) ? node.parent : node;
        const body = anchor.nextNamedSibling;
        if (body && body.type === rule.siblingBody.body) {
          consumed.add(body.id);
          walk(body);
        }
      }
      const entry = stack.pop()!;
      records.push({
        filePath,
        symbolName: getFunctionName(entry.node, entry.rule),
        startLine: entry.node.startPosition.row + 1,
        startColumn: entry.node.startPosition.column,
        language,
        tool: 'native',
        metric: 'cyclomatic',
        value: entry.count,
        computedAt,
      });
    }
  }

  walk(root);
  return records;
}

export function createNativeAnalyzer(): LanguageAnalyzer {
  return {
    languages: SUPPORTED_LANGUAGES,
    tool: 'native',
    available: true,
    async analyze(ctx: AnalyzerContext): Promise<ComplexityRecord[]> {
      if (ctx.files.length === 0) return [];

      // Parsers are loaded lazily per language. Initialize the WASM runtime
      // and load only the grammars we actually need for this batch.
      await initGrammars();
      const filesByLanguage = new Map<Language, string[]>();
      for (const file of ctx.files) {
        const lang = ctx.fileLanguages?.get(file) ?? detectLanguage(file);
        if (!LANGUAGE_RULES[lang]) continue;
        let bucket = filesByLanguage.get(lang);
        if (!bucket) { bucket = []; filesByLanguage.set(lang, bucket); }
        bucket.push(file);
      }
      await loadGrammarsForLanguages([...filesByLanguage.keys()]);

      const records: ComplexityRecord[] = [];
      for (const [language, files] of filesByLanguage) {
        for (const relPath of files) {
          const fullPath = path.isAbsolute(relPath)
            ? relPath
            : path.join(ctx.projectRoot, relPath);
          let content: string;
          try {
            content = fs.readFileSync(fullPath, 'utf-8');
          } catch (err) {
            ctx.warnings.push({
              filePath: relPath,
              reason: `read failed: ${err instanceof Error ? err.message : String(err)}`,
              tool: 'native',
            });
            continue;
          }
          try {
            records.push(...analyzeFile(relPath, content, language, ctx.computedAt));
          } catch (err) {
            // A single pathological file shouldn't kill the whole run.
            ctx.warnings.push({
              filePath: relPath,
              reason: `parse failed: ${err instanceof Error ? err.message : String(err)}`,
              tool: 'native',
            });
            continue;
          }
        }
      }
      return records;
    },
  };
}
