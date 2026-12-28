/** `lint --fix`: the fixes that change nothing at run time, written to the analyzed files. */
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { nodeFileSystem, overlayFileSystem, silentLogger } from '@ciatlas/core';
import {
  type AnalysisResult,
  assertSafeWritePath,
  type Finding,
  filePatch,
  type SuggestedEdit,
  sourceOf,
} from '@flowpact/lint';
import { attempt, usage } from './errors';
import type { ReportOptions } from './report';
import { analyzeSession, type Session } from './session';
import { checkTargets, protectedTrees } from './targets';

/** What to fix, as the report's options say: the paths, the rules, the schema validation and the clock. */
export type FixOptions = Pick<ReportOptions, 'paths' | 'only' | 'schema' | 'now' | 'impact'> & {
  /** Compute the fixes without writing them. */
  dryRun?: boolean;
};

export interface FixResult {
  /** How many findings were fixed. */
  fixed: number;
  /** The files changed, relative to the root, sorted. */
  files: string[];
  /** Nothing was written: the `dryRun` option. */
  dryRun: boolean;
  /** The changes as a patch for `git apply`; empty when there are none. */
  patch(): string;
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

/** A file's text on disk and with the fixes made so far. */
interface FileChange {
  before: string;
  after: string;
}

/** The text of a file with edits made, whose locations count in the text that was analyzed. */
function fixedText(file: string, text: string, analyzed: string | undefined, edits: SuggestedEdit[]): string {
  // The analyzed text may lack the byte order mark, which stays.
  const mark = text.startsWith('\uFEFF') && !analyzed?.startsWith('\uFEFF') ? '\uFEFF' : '';
  if (analyzed === undefined || text !== mark + analyzed)
    throw usage(`${file} changed while flowpact was fixing it: run it again`);
  return mark + applySuggestedEdits(analyzed, edits);
}

/** Makes the fixes of one pass in `changes`; `read` gives the text of a file no pass changed yet. */
function makeFixes(
  changes: Map<string, FileChange>,
  index: AnalysisResult['index'],
  fixes: SuggestedEdit[][],
  read: (file: string) => string | undefined,
): void {
  const edits = fixes.flat();
  for (const file of new Set(edits.map((e) => e.loc.file))) {
    const before = changes.get(file)?.before ?? read(file) ?? '';
    const text = changes.get(file)?.after ?? before;
    const own = edits.filter((e) => e.loc.file === file);
    changes.set(file, { before, after: fixedText(file, text, sourceOf(index, file)?.text, own) });
  }
}

/** Writes the changed files. Every file is checked before any is written. */
function writeChanges(root: string, changes: Map<string, FileChange>): void {
  for (const [file, { before }] of changes) {
    assertSafeWritePath(join(root, file), protectedTrees(root));
    if (readFileSync(join(root, file), 'utf8') !== before)
      throw usage(`${file} changed while flowpact was fixing it: run it again`);
  }
  for (const [file, { after }] of changes) writeFileSync(join(root, file), after);
}

/**
 * Applies the fixes marked `safe` to the files under the session's root, until none is left; with `dryRun`, writes
 * nothing. Findings that an override or an ignore comment accepts are not fixed.
 *
 * The passes work on the texts in memory, and the files are written once at the end, so a dry run shows what a run
 * writes. Every rule the config turns on runs, whatever `only` says: a rule may leave a finding to another one, and
 * would offer a fix the next full run reports if that one did not run.
 */
export async function runFix(session: Session, options: FixOptions = {}): Promise<FixResult> {
  if (options.impact)
    throw usage('--fix changes files and --impact grades them: run `flowpact lint --fix` first.');
  const { root } = session;
  // The report that follows logs and warns about the same files.
  const quiet: Session = { ...session, logger: silentLogger };
  const { paths = [], schema = true, now } = options;
  const only = options.only?.map((o) => o.toLowerCase());
  const disk = nodeFileSystem(root);
  const changes = new Map<string, FileChange>();
  let fixed = 0;
  for (let pass = 0; pass < MAX_PASSES; pass++) {
    const result = await analyzeSession(quiet, {
      paths,
      fs: overlayFileSystem(disk, new Map([...changes].map(([file, { after }]) => [file, after]))),
      validateSchema: schema,
      ...(now ? { now } : {}),
    });
    checkTargets(result.project, paths, root);
    const chosen = result.findings.filter(
      (f) => !only || only.includes(f.code.toLowerCase()) || only.includes(f.name),
    );
    const fixes = safeFixes(chosen);
    if (!fixes.length) break;
    makeFixes(changes, result.index, fixes, disk.read);
    fixed += fixes.length;
  }
  const dryRun = Boolean(options.dryRun);
  if (!dryRun) attempt(() => writeChanges(root, changes));
  const files = [...changes.keys()].sort();
  return {
    fixed,
    files,
    dryRun,
    patch: () =>
      files.map((file) => filePatch(file, changes.get(file)!.before, changes.get(file)!.after)).join(''),
  };
}

const count = (n: number, what: string) => `${n} ${what}${n === 1 ? '' : 's'}`;

/** What the CLI says about the fixes on stderr. */
export const fixText = ({ fixed, files, dryRun }: FixResult): string =>
  fixed
    ? `fix: ${count(fixed, 'finding')} ${dryRun ? 'would be fixed' : 'fixed'} in ${count(files.length, 'file')}: ${files.join(', ')}`
    : 'fix: nothing to fix (only fixes that change nothing at run time are applied)';
