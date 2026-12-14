/**
 * Tiny TOML helpers — just enough to inject / replace / remove a
 * single dotted-key table block (`[mcp_servers.codegraph]`) inside an
 * existing `~/.codex/config.toml`. We deliberately do NOT try to be a
 * general TOML parser/serializer; that would mean pulling in a
 * dependency (~50KB) for ~6 lines of output.
 *
 * Strategy: treat the file as text. Find the `[mcp_servers.codegraph]`
 * header line, splice it (and the lines that follow it until the next
 * `[...]` header or EOF) in or out. Everything outside that block is
 * preserved verbatim, byte-for-byte.
 *
 * Limitations (acceptable for our narrow use):
 *   - Finds our table by its full dotted key in any valid spelling
 *     (whitespace, quoted segments). Any following `[...]` or `[[...]]`
 *     header ends the block. Keys written as inline tables under
 *     `[mcp_servers]` are not detected.
 *   - Doesn't validate sibling TOML — if the file is malformed
 *     elsewhere, our injection won't fix it but won't make it worse.
 *   - Quotes string values with double quotes; escapes `\` and `"`.
 */

/**
 * Serialize a record into the body lines of a TOML table. Values
 * supported: string, string[]. Other types throw — the codex MCP
 * config only needs these two.
 */
export function serializeTomlTableBody(values: Record<string, string | string[]>): string {
  const lines: string[] = [];
  for (const [key, value] of Object.entries(values)) {
    if (typeof value === 'string') {
      lines.push(`${key} = ${quoteString(value)}`);
    } else if (Array.isArray(value) && value.every((v) => typeof v === 'string')) {
      const parts = value.map(quoteString).join(', ');
      lines.push(`${key} = [${parts}]`);
    } else {
      throw new Error(`Unsupported TOML value type for key "${key}"`);
    }
  }
  return lines.join('\n');
}

function quoteString(s: string): string {
  // TOML basic strings: backslash and double-quote escapes; control
  // chars not expected in our payload (paths/args).
  return '"' + s.replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"';
}

/**
 * Build a full table block: header line + body. Suitable for direct
 * insertion into a TOML file.
 */
export function buildTomlTable(header: string, values: Record<string, string | string[]>): string {
  return `[${header}]\n${serializeTomlTableBody(values)}`;
}

/**
 * Insert or replace a top-level dotted-key TOML table block in the
 * given file content. Preserves all other content verbatim.
 *
 * Returns `'inserted'` when the table was newly added, `'replaced'`
 * when an existing one was rewritten, `'unchanged'` when the
 * existing block already matches `block` byte-for-byte.
 */
export function upsertTomlTable(
  fileContent: string,
  header: string,
  block: string,
): { content: string; action: 'inserted' | 'replaced' | 'unchanged' } {
  const found = findTableBlock(fileContent, header);

  if (!found) {
    // Insert at end with separating blank line if there's existing content.
    const trimmed = fileContent.trimEnd();
    const sep = trimmed.length > 0 ? '\n\n' : '';
    return {
      content: trimmed + sep + block + '\n',
      action: 'inserted',
    };
  }

  const { start: headerIdx, end: blockEnd } = found;
  const existingBlock = fileContent.substring(headerIdx, blockEnd).replace(/\n+$/, '');

  if (existingBlock === block) {
    return { content: fileContent, action: 'unchanged' };
  }

  const before = fileContent.substring(0, headerIdx);
  const after = fileContent.substring(blockEnd);
  // Trim trailing blank lines from `before` (we'll re-add one) and
  // leading blank lines from `after` so the file shape stays clean.
  const beforeClean = before.replace(/\n+$/, '');
  const afterClean = after.replace(/^\n+/, '');
  const sepBefore = beforeClean.length > 0 ? '\n\n' : '';
  const sepAfter = afterClean.length > 0 ? '\n\n' : '\n';
  return {
    content: beforeClean + sepBefore + block + sepAfter + afterClean,
    action: 'replaced',
  };
}

/**
 * Remove a top-level dotted-key TOML table block. Returns the
 * possibly-empty new content + an action flag.
 */
export function removeTomlTable(
  fileContent: string,
  header: string,
): { content: string; action: 'removed' | 'not-found' } {
  const found = findTableBlock(fileContent, header);
  if (!found) return { content: fileContent, action: 'not-found' };

  const { start: headerIdx, end: blockEnd } = found;
  const before = fileContent.substring(0, headerIdx).replace(/\n+$/, '');
  const after = fileContent.substring(blockEnd).replace(/^\n+/, '');
  const joined = before + (before && after ? '\n\n' : '') + after;
  return { content: joined, action: 'removed' };
}

/**
 * A line that is a TOML table header: `[a.b]` or array-of-tables
 * `[[a.b]]`, with optional surrounding whitespace and trailing comment.
 * Quoted key segments may contain brackets (`[servers."x[dev]"]`).
 * Requiring the whole line to be a header keeps lines inside multi-line
 * array values (e.g. `  "x",`) from matching.
 */
const ANY_HEADER_LINE =
  /^[ \t]*\[\[?(?:[^[\]"'#\n]|"(?:[^"\\\n]|\\.)*"|'[^'\n]*')+\]\]?[ \t]*(#.*)?$/;

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Regex for one specific `[dotted.key]` table header line, accepting any
 * valid TOML spelling: whitespace around brackets and dots, and bare or
 * quoted key segments (`[ mcp_servers . "codegraph" ]`).
 */
function headerLineRegex(header: string): RegExp {
  const segs = header.split('.').map((seg) => {
    const e = escapeRegExp(seg);
    return `(?:${e}|"${e}"|'${e}')`;
  });
  const body = segs.join('[ \\t]*\\.[ \\t]*');
  return new RegExp(`^[ \\t]*\\[[ \\t]*${body}[ \\t]*\\][ \\t]*(#.*)?$`);
}

/** Byte offsets of the start of each line. */
function lineStarts(content: string): number[] {
  const starts = [0];
  for (let i = 0; i < content.length; i++) {
    if (content[i] === '\n') starts.push(i + 1);
  }
  return starts;
}

function lineAt(content: string, start: number): string {
  const nl = content.indexOf('\n', start);
  return content.substring(start, nl === -1 ? content.length : nl).replace(/\r$/, '');
}

/**
 * Locate the table block for `header`: `start` is the byte index of its
 * header line, `end` the index of the next table header of any kind
 * (including `[[...]]`, which ends the block too) or EOF. Returns null
 * when the table is absent.
 */
function findTableBlock(content: string, header: string): { start: number; end: number } | null {
  const re = headerLineRegex(header);
  const starts = lineStarts(content);
  for (let i = 0; i < starts.length; i++) {
    if (!re.test(lineAt(content, starts[i]!))) continue;
    for (let j = i + 1; j < starts.length; j++) {
      if (ANY_HEADER_LINE.test(lineAt(content, starts[j]!))) {
        return { start: starts[i]!, end: starts[j]! };
      }
    }
    return { start: starts[i]!, end: content.length };
  }
  return null;
}
