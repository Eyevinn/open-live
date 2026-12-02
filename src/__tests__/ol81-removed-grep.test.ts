/**
 * AC6 grep test (OL-82 ticket 4, issue #662, `docs/specs/tams-storage-output.md`
 * §4.1, §4.2, #657 AC6): after the OL-81 removal, no application code reads or
 * writes the OL-81 TAMS shapes — `ProductionDoc.tamsCapture`, `capture` on a
 * source assignment, or a `tams-connection` document. The only module allowed
 * to name them is the startup clean-up, which reads them through local types.
 *
 * Code only: comments are stripped first, so history notes ("OL-81 stored
 * `tamsCapture` …") are fine. Kept names that merely share a prefix
 * (`tamsCaptureRun`, `tamsCaptureState`, `lib/tams-connection.ts` helpers) do
 * not match.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync, statSync } from 'fs';
import { join, relative } from 'path';

const SRC = join(__dirname, '..');

/**
 * Modules allowed to name the OL-81 shapes. A config-file guard that refuses an
 * old file by its raw keys (OL-82 ticket 5, spec §6) belongs here too.
 */
const ALLOWED = new Set(['services/cleanup-ol81-tams.ts', 'lib/config-import-plan.ts']);

const PATTERNS: Array<[string, RegExp]> = [
  ['tamsCapture', /\btamsCapture\b/],
  ["'tams-connection' document type", /['"`]tams-connection['"`]/],
  ['getTamsConnectionsDb', /\bgetTamsConnectionsDb\b/],
  ['TamsConnectionDoc', /\bTamsConnectionDoc\b/],
  // `capture` as a property: `a.capture`, `capture: true`, `capture?: …`.
  // `this.capture` / `private capture` (the MP4 box parser's buffer) are unrelated.
  ['assignment capture', /(?<!this)\.capture\b|(?<!private )(?<![\w.])capture\??\s*:/],
];

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return name === '__tests__' ? [] : walk(path);
    return name.endsWith('.ts') ? [path] : [];
  });
}

/** Blank out block and line comments, keeping line numbers (a `//` right after `:` is a URL, not a comment). */
function stripComments(code: string): string {
  return code.replace(/\/\*[\s\S]*?\*\//g, (c) => c.replace(/[^\n]/g, '')).replace(/(^|[^:])\/\/.*$/gm, '$1');
}

describe('OL-81 TAMS shapes are named only by the clean-up module (AC6)', () => {
  const files = walk(SRC).map((path) => ({ rel: relative(SRC, path).split('\\').join('/'), path }));

  it('scans the application source', () => {
    expect(files.length).toBeGreaterThan(50);
    expect(files.some((f) => f.rel === 'services/cleanup-ol81-tams.ts')).toBe(true);
  });

  it.each(PATTERNS)('no module outside the clean-up names %s', (_label, re) => {
    const hits: string[] = [];
    for (const { rel, path } of files) {
      if (ALLOWED.has(rel)) continue;
      stripComments(readFileSync(path, 'utf8'))
        .split('\n')
        .forEach((line, i) => {
          if (re.test(line)) hits.push(`${rel}:${i + 1}: ${line.trim()}`);
        });
    }
    expect(hits).toEqual([]);
  });

  it('the patterns do find the shapes (the clean-up module names all of them)', () => {
    const code = stripComments(readFileSync(join(SRC, 'services/cleanup-ol81-tams.ts'), 'utf8'));
    for (const [label, re] of PATTERNS) {
      if (label === 'getTamsConnectionsDb' || label === 'TamsConnectionDoc') continue;
      expect(re.test(code), label).toBe(true);
    }
    // And would catch the removed OL-81 code.
    expect(PATTERNS[4]![1].test('...(a.capture === true ? { capture: true } : {}),')).toBe(true);
    expect(PATTERNS[4]![1].test('  capture?: true;')).toBe(true);
    expect(PATTERNS[4]![1].test('    this.capture = undefined;')).toBe(false);
  });
});
