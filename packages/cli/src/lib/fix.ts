/** `lint --fix`: the fixes that change nothing at run time, written to the analyzed files. */
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { silentLogger } from '@ciatlas/core';
import {
  type AnalysisResult,
  assertSafeWritePath,
  type Finding,
  type SuggestedEdit,
  sourceOf,
} from '@flowpact/lint';
import { attempt, usage } from './errors';
import type { ReportOptions } from './report';
import { analyzeSession, type Session } from './session';
import { checkTargets, protectedTrees } from './targets';

/** What to fix, as the report's options say: the paths, the rules, the schema validation and the clock. */
export type FixOptions = Pick<ReportOptions, 'paths' | 'only' | 'schema' | 'now' | 'impact'>;

export interface FixResult {
  /** How many findings were fixed. */
  fixed: number;
  /** The files changed, relative to the root, sorted. */
  files: string[];
}

/** A fix can make another one possible, or have to wait for one it overlaps; this many rounds end any cycle. */
const MAX_PASSES = 10;

const before = (aLine: number, aColumn: number, bLine: number, bColumn: number) =>
  aLine < bLine || (aLine === bLine && aColumn < bColumn);

const startsAt = (a: SuggestedEdit, b: SuggestedEdit) =>
  a.loc.line === b.loc.line && a.loc.column === b.loc.column;

/** Whether two edits touch the same text; two at the same place do too, since their order would matter. */
function overlap(a: SuggestedEdit, b: SuggestedEdit): boolean {
  if (a.loc.file !== b.loc.file) return false;
  return (
    startsAt(a, b) ||
    (before(a.loc.line, a.loc.column, b.loc.endLine, b.loc.endColumn) &&
      before(b.loc.line, b.loc.column, a.loc.endLine, a.loc.endColumn))
  );
}

/** A text with edits made that do not overlap. */
export function applySuggestedEdits(text: string, edits: SuggestedEdit[]): string {
  const starts = [0];
  for (let i = text.indexOf('\n'); i >= 0; i = text.indexOf('\n', i + 1)) starts.push(i + 1);
  const offset = (line: number, column: number) => starts[line - 1]! + column - 1;
  return edits
    .map(({ loc, newText }) => ({
      start: offset(loc.line, loc.column),
      end: offset(loc.endLine, loc.endColumn),
      newText,
    }))
    .sort((a, b) => b.start - a.start)
    .reduce((t, e) => t.slice(0, e.start) + e.newText + t.slice(e.end), text);
}

/** The edits of each finding's safe fix, without those that overlap an earlier one (the next pass has them). */
export function safeFixes(findings: Finding[]): SuggestedEdit[][] {
  const taken: SuggestedEdit[][] = [];
  for (const f of findings) {
    const fix = f.suggestions?.find((s) => s.safe);
    if (fix && !fix.edits.some((e) => taken.flat().some((t) => overlap(e, t)))) taken.push(fix.edits);
  }
  return taken;
}

/** Makes the fixes in the files on disk. Every file is checked before any is written. */
function writeFixes(root: string, index: AnalysisResult['index'], fixes: SuggestedEdit[][]): string[] {
  const edits = fixes.flat();
  const files = [...new Set(edits.map((e) => e.loc.file))];
  const contents = files.map((file) => {
    const path = join(root, file);
    assertSafeWritePath(path, protectedTrees(root));
    const text = readFileSync(path, 'utf8');
    // The locations count in the text that was analyzed. A byte order mark, which it may lack, stays.
    const analyzed = sourceOf(index, file)?.text;
    const at = analyzed === undefined || !text.endsWith(analyzed) ? -1 : text.length - analyzed.length;
    if (at < 0 || !/^\uFEFF?$/.test(text.slice(0, at)))
      throw usage(`${file} changed while flowpact was fixing it: run it again`);
    const own = edits.filter((e) => e.loc.file === file);
    return { path, content: text.slice(0, at) + applySuggestedEdits(text.slice(at), own) };
  });
  for (const { path, content } of contents) writeFileSync(path, content);
  return files;
}

/**
 * Applies the fixes marked `safe` to the files under the session's root, until none is left. Findings that an override
 * or an ignore comment accepts are not fixed.
 *
 * Every rule the config turns on runs, whatever `only` says: a rule may leave a finding to another one (FP507 to
 * FP105), and would offer a fix the next full run reports if that one did not run.
 */
export async function runFix(session: Session, options: FixOptions = {}): Promise<FixResult> {
  if (options.impact)
    throw usage('--fix changes files and --impact grades them: run `flowpact lint --fix` first.');
  const { root } = session;
  // The report that follows logs and warns about the same files.
  const quiet: Session = { ...session, logger: silentLogger };
  const { paths = [], schema = true, now } = options;
  const only = options.only?.map((o) => o.toLowerCase());
  const files = new Set<string>();
  let fixed = 0;
  for (let pass = 0; pass < MAX_PASSES; pass++) {
    const result = await analyzeSession(quiet, {
      paths,
      validateSchema: schema,
      ...(now ? { now } : {}),
    });
    checkTargets(result.project, paths, root);
    const chosen = result.findings.filter(
      (f) => !only || only.includes(f.code.toLowerCase()) || only.includes(f.name),
    );
    const fixes = safeFixes(chosen);
    if (!fixes.length) break;
    for (const f of attempt(() => writeFixes(root, result.index, fixes))) files.add(f);
    fixed += fixes.length;
  }
  return { fixed, files: [...files].sort() };
}

const count = (n: number, what: string) => `${n} ${what}${n === 1 ? '' : 's'}`;

/** What the CLI says about the fixes on stderr. */
export const fixText = ({ fixed, files }: FixResult): string =>
  fixed
    ? `fix: ${count(fixed, 'finding')} fixed in ${count(files.length, 'file')}: ${files.join(', ')}`
    : 'fix: nothing to fix (only fixes that change nothing at run time are applied)';
