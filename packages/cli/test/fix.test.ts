import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { Finding, SuggestedEdit } from '@flowpact/lint';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { lintCommand } from '../src/commands/lint';
import { applySuggestedEdits, runFix, safeFixes } from '../src/lib/fix';
import { openSession } from '../src/lib/session';

const WF = '.github/workflows';
const CONFIG = '.github/flowpact/flowpact.config.yml';
const ON = 'rules:\n  FP507: info\n';

function repo(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'flowpact-fix-'));
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), text);
  }
  return root;
}

const read = (root: string, file: string) => readFileSync(join(root, file), 'utf8');
const fix = (root: string, options: Parameters<typeof runFix>[1] = {}) =>
  runFix(openSession({ root }), options);

/** A workflow with a step output, and a step for each condition. */
const workflow = (...conditions: string[]) =>
  [
    'on: push',
    'permissions: {}',
    'jobs:',
    '  j:',
    '    runs-on: ubuntu-latest',
    '    steps:',
    '      - id: a',
    '        run: echo "x=1" >> "$GITHUB_OUTPUT"',
    ...conditions.flatMap((c) => [`      - if: ${c}`, '        run: echo hi']),
    '',
  ].join('\n');

const X = 'steps.a.outputs.x';

/** FP105 counts `!= ''` as handling the omitted input. */
const FP105_NEEDS =
  "on:\n  workflow_call:\n    inputs:\n      f: { type: string }\npermissions: {}\njobs:\n  j:\n    if: ${{ inputs.f != '' }}\n    runs-on: ubuntu-latest\n    steps: [{ run: echo hi }]\n";

describe('lint --fix', () => {
  it('removes redundant comparisons and leaves those that make a value', async () => {
    const before = (cond: string[]) =>
      `${workflow(...cond)}        env:\n          SET: \${{ ${X} != '' }}\n`;
    const root = repo({
      [CONFIG]: ON,
      [`${WF}/a.yml`]: before([`\${{ ${X} != '' && ${X} != '0' }}`, `${X} != '' || !(${X} == '')`]),
      [`${WF}/b.yml`]: workflow(`\${{ ${X} == '' }}`),
      [`${WF}/c.yml`]: workflow(`\${{ ${X} }}`),
    });
    expect(await fix(root)).toMatchObject({ fixed: 4, files: [`${WF}/a.yml`, `${WF}/b.yml`] });
    expect(read(root, `${WF}/a.yml`)).toBe(before([`\${{ ${X} && ${X} != '0' }}`, `${X} || ${X}`]));
    expect(read(root, `${WF}/b.yml`)).toBe(workflow(`\${{ !${X} }}`));
    expect(await fix(root)).toMatchObject({ fixed: 0, files: [] });
  });

  it('fixes only within the paths, by the rules --only names, and nothing accepted or off', async () => {
    const text = workflow(`\${{ ${X} != '' }}`);
    const ignored = text.replace(
      '      - if:',
      '      # flowpact: ignore[FP507] written out on purpose\n      - if:',
    );
    const files = { [`${WF}/a.yml`]: text, [`${WF}/b.yml`]: text, [`${WF}/c.yml`]: ignored };
    const root = repo({ [CONFIG]: ON, ...files });
    expect((await fix(root, { only: ['FP101'] })).fixed).toBe(0);
    expect((await fix(root, { paths: [`${WF}/a.yml`] })).files).toEqual([`${WF}/a.yml`]);
    expect((await fix(root, { only: ['Redundant-Empty-Comparison'] })).files).toEqual([`${WF}/b.yml`]);
    expect(read(root, `${WF}/c.yml`)).toBe(ignored);
    await expect(fix(root, { paths: ['nope.yml'] })).rejects.toThrow('Path not found');

    const off = repo(files);
    expect((await fix(off, { only: ['FP507'] })).fixed).toBe(0);
  });

  it('keeps a comparison FP105 counts on, also with --only FP507', async () => {
    const root = repo({ [CONFIG]: ON, [`${WF}/a.yml`]: FP105_NEEDS });
    expect((await fix(root, { only: ['fp507'] })).fixed).toBe(0);
    expect(read(root, `${WF}/a.yml`)).toBe(FP105_NEEDS);
  });

  it('keeps a byte order mark and text outside ASCII', async () => {
    const make = (cond: string) => `\uFEFF# é 🚀\n${workflow(cond)}`;
    const root = repo({ [CONFIG]: ON, [`${WF}/a.yml`]: make(`\${{ '🚀' == ${X} || ${X} != '' }}`) });
    expect((await fix(root)).fixed).toBe(1);
    expect(read(root, `${WF}/a.yml`)).toBe(make(`\${{ '🚀' == ${X} || ${X} }}`));
  });

  it('with dryRun writes nothing, and its patch is what a run writes', async () => {
    const text = `\uFEFF${workflow(`\${{ ${X} != '' }}`, `\${{ !(${X} == '') }}`)}`;
    const root = repo({ [CONFIG]: ON, [`${WF}/a.yml`]: text });
    const dry = await fix(root, { dryRun: true });
    expect(dry).toMatchObject({ fixed: 2, files: [`${WF}/a.yml`], dryRun: true });
    expect(read(root, `${WF}/a.yml`)).toBe(text);
    execFileSync('git', ['apply', '-'], { cwd: root, input: dry.patch() });
    const patched = read(root, `${WF}/a.yml`);
    writeFileSync(join(root, `${WF}/a.yml`), text);
    expect((await fix(root)).patch()).toBe(dry.patch());
    expect(read(root, `${WF}/a.yml`)).toBe(patched);
    expect((await fix(root, { dryRun: true })).patch()).toBe('');
  });

  it('writes nothing when a file is a symlink', async () => {
    const text = workflow(`\${{ ${X} != '' }}`);
    const root = repo({ [CONFIG]: ON, [`${WF}/a.yml`]: text, 'real.yml': text });
    symlinkSync('../../real.yml', join(root, `${WF}/b.yml`));
    await expect(fix(root)).rejects.toMatchObject({ kind: 'unsafe-path' });
    expect([read(root, `${WF}/a.yml`), read(root, 'real.yml')]).toEqual([text, text]);
  });
});

describe('the fixes chosen', () => {
  const edit = (column: number, endColumn: number, newText = ''): SuggestedEdit => ({
    loc: { file: 'a.yml', line: 1, column, endLine: 1, endColumn },
    newText,
  });
  const finding = (edits: SuggestedEdit[], safe?: boolean) =>
    ({ suggestions: [{ title: 't', edits, ...(safe === undefined ? {} : { safe }) }] }) as Finding;

  it('are only safe ones, and of two that overlap the first', () => {
    const [a, b, c] = [[edit(1, 4)], [edit(3, 6)], [edit(4, 5), edit(8, 8, 'x')]];
    expect(safeFixes([finding([edit(20, 21)]), finding([edit(20, 21)], false)])).toEqual([]);
    expect(safeFixes([finding(a, true), finding(b, true), finding(c, true)])).toEqual([a, c]);
    expect(safeFixes([finding([edit(2, 2, 'x')], true), finding([edit(2, 2, 'y')], true)])).toHaveLength(1);
  });

  it('are made at their places, in any order', () => {
    expect(applySuggestedEdits('abcdef', [edit(1, 2, 'X'), edit(6, 7), edit(3, 3, '-')])).toBe('Xb-cde');
  });
});

describe('the command', () => {
  let err = '';
  let out = '';
  beforeEach(() => {
    err = out = '';
    vi.spyOn(process.stderr, 'write').mockImplementation((s) => {
      err += s;
      return true;
    });
    vi.spyOn(process.stdout, 'write').mockImplementation((s) => {
      out += s;
      return true;
    });
  });
  afterEach(() => {
    vi.restoreAllMocks();
    process.exitCode = undefined;
  });
  const run = async (rawArgs: string[]) => {
    const { runCommand } = await import('citty');
    await runCommand(lintCommand, { rawArgs });
  };

  it('fixes, says so on stderr and reports what is left', async () => {
    const root = repo({ [CONFIG]: ON, [`${WF}/a.yml`]: workflow(`\${{ ${X} != '' }}`) });
    await run(['--root', root, '--fix', '--format', 'json']);
    expect(err).toContain(`fix: 1 finding fixed in 1 file: ${WF}/a.yml`);
    expect(JSON.parse(out).findings).toEqual([]);
    await run(['--root', root, '--fix']);
    expect(err).toContain('fix: nothing to fix');
  });

  it('--dry-run prints the diff and no report', async () => {
    const text = workflow(`\${{ ${X} != '' }}`);
    const root = repo({ [CONFIG]: ON, [`${WF}/a.yml`]: text });
    await run(['--root', root, '--fix', '--dry-run', '--no-color', '--fail-on', 'warning']);
    expect([process.exitCode, read(root, `${WF}/a.yml`)]).toEqual([0, text]);
    expect(err).toContain('fix: 1 finding would be fixed in 1 file');
    expect(out).toContain(`-      - if: \${{ ${X} != '' }}\n+      - if: \${{ ${X} }}`);
    expect(out).not.toContain('Summary');
    for (const [args, message] of [
      [['--dry-run'], '--dry-run is for `flowpact lint --fix`'],
      [['--fix', '--dry-run', '-o', 'x.json'], 'prints the diff and no report'],
    ] as const) {
      await run(['--root', root, ...args]);
      expect(process.exitCode).toBe(2);
      expect(err).toContain(message);
    }
  });

  it('the report counts what --fix would fix, also with --only', async () => {
    const root = repo({ [CONFIG]: ON, [`${WF}/a.yml`]: workflow(`\${{ ${X} != '' }}`) });
    await run(['--root', root, '--no-color']);
    expect(out).toContain('Fix 1 of them: flowpact lint --fix');
    out = '';
    // FP105 counts on this comparison: neither reported by FP507 nor fixed, with --only FP507 either.
    writeFileSync(join(root, `${WF}/a.yml`), FP105_NEEDS);
    await run(['--root', root, '--no-color', '--only', 'FP507']);
    expect(out).toContain('No problems found');
    expect(out).not.toContain('--fix');
  });

  it('refuses --impact', async () => {
    const text = workflow(`\${{ ${X} != '' }}`);
    const root = repo({ [CONFIG]: ON, [`${WF}/a.yml`]: text });
    await run(['--root', root, '--fix', '--impact']);
    expect([process.exitCode, read(root, `${WF}/a.yml`)]).toEqual([2, text]);
    expect(err).toContain('--fix changes files and --impact grades them');
  });
});
