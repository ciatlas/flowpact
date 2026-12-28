import { jsonSafe } from '@ciatlas/core';
import type { ImpactLevel } from '@flowpact/lint';
import { type MarkdownOptions, renderPatch } from '@flowpact/reporters';
import { type ArgsDef, defineCommand } from 'citty';
import { fixText, runFix } from '../lib/fix';
import type { GuideRow } from '../lib/github-access';
import { type FailOn, runReport as runAnalysis } from '../lib/report';
import { fetchHintsText, versionChangesText } from '../lib/text';
import { fetchDisplay } from '../progress';
import {
  commonArgs,
  createContext,
  cwdPath,
  displayPath,
  EXIT,
  guard,
  pathArgs,
  pluginArgs,
  printBanner,
  repeatedFlag,
  UsageError,
  workspacePrefix,
  writeOutput,
  writeWorkflowCommands,
} from '../shared';

/** Flags shared by `lint` and `check`. */
export const reportArgs = {
  paths: {
    type: 'positional',
    description: 'Workflow/action files or directories to report on (default: all)',
    required: false,
  },
  ...commonArgs,
  ...pluginArgs,
  format: {
    type: 'enum',
    options: ['pretty', 'json', 'markdown', 'sarif', 'github'],
    default: 'pretty',
    description:
      'Output format on stdout: pretty, json, markdown (job summaries, PR comments), sarif (code scanning) or github (annotations in GitHub Actions)',
  },
  output: {
    type: 'string',
    alias: 'o',
    description:
      'Also write the report to a file (repeatable), format by extension: .sarif/.sarif.json → SARIF, .json → JSON, .md → Markdown, otherwise plain text; or name it: markdown:<file>',
    valueHint: 'file',
  },
  'fail-on': {
    type: 'enum',
    options: ['error', 'warning', 'never'],
    default: 'error',
    description:
      'Exit 1 when findings at this level exist, or (unless never) when a version change that lint or check graded with --fetch-remotes breaks a call',
  },
  'hide-info': { type: 'boolean', description: 'Do not list info-level findings (still counted)' },
  only: {
    type: 'string',
    description: 'Comma-separated rule codes or names to run',
    valueHint: 'FP401,...',
  },
  'include-graph': {
    type: 'boolean',
    description: 'Include the data-flow graph in JSON output and the call graph (Mermaid) in Markdown output',
  },
  'dump-graph': {
    type: 'string',
    description: 'Write the data-flow graph as JSON (debugging)',
    valueHint: 'file',
  },
  schema: {
    type: 'boolean',
    default: true,
    description: 'Validate against GitHub’s workflow schema (--no-schema to skip)',
  },
  'fetch-remotes': {
    type: 'boolean',
    description:
      'Fetch the interfaces of remote workflows and actions the remote interfaces lockfile lacks, for this run only; in lint and check, on a pull request (or with --base), also grade the remote references it moves to another version. Token: GH_TOKEN, GITHUB_TOKEN or `gh auth token`; private repositories need read access to their contents',
  },
  'github-com': {
    type: 'boolean',
    description:
      'With --fetch-remotes: ' +
      'On GitHub Enterprise Server or GHE.com (GITHUB_API_URL), also look on github.com for the remote references the enterprise server lacks, as GitHub Connect does; token: GITHUB_COM_TOKEN or none, never the enterprise token. Sends their names to github.com',
  },
  impact: {
    type: 'boolean',
    description:
      'Also check the release impact of changes to published workflows and actions (with paths, those within them) against the declared impact',
  },
  ...impactArgs(),
  base: {
    ...impactArgs().base,
    description:
      'Baseline ref for impact mode (default: the pull request base in GitHub Actions, else origin/HEAD), and for the version changes lint and check grade with --fetch-remotes (default: the pull request base in GitHub Actions)',
  },
} satisfies ArgsDef;

/** Flags of impact mode (`--impact` on lint/check, and `flowpact impact`). */
function impactArgs() {
  return {
    base: {
      type: 'string',
      description:
        'Baseline ref to compare with (default: the pull request base in GitHub Actions, else origin/HEAD)',
      valueHint: 'ref',
    },
    expect: {
      type: 'enum',
      options: ['none', 'patch', 'minor', 'major'],
      description: 'The declared impact (default: read from --title, --labels or the pull request)',
    },
    title: {
      type: 'string',
      description: 'Pull request title to read the declared impact from (Conventional Commits)',
      valueHint: 'text',
    },
    labels: {
      type: 'string',
      description: 'Comma-separated pull request labels (semver:major, semver:minor, …)',
      valueHint: 'a,b',
    },
  } satisfies ArgsDef;
}

type ReportFlags = {
  _: string[];
  format: string;
  output?: string | undefined;
  'fail-on': string;
  'hide-info'?: boolean | undefined;
  only?: string | undefined;
  'include-graph'?: boolean | undefined;
  'dump-graph'?: string | undefined;
  schema?: boolean | undefined;
  patch?: string | undefined;
  impact?: boolean | undefined;
  'fetch-remotes'?: boolean | undefined;
  'github-com'?: boolean | undefined;
  base?: string | undefined;
  expect?: string | undefined;
  title?: string | undefined;
  labels?: string | undefined;
  fix?: boolean | undefined;
  'dry-run'?: boolean | undefined;
};

export type ReportArgs = ReportFlags & Parameters<typeof createContext>[0];

type Format = 'pretty' | 'json' | 'markdown' | 'sarif' | 'github';

/** The format `-o` writes, chosen by the file extension. */
function formatForFile(file: string): Format {
  const f = file.toLowerCase();
  if (f.endsWith('.sarif') || f.endsWith('.sarif.json')) return 'sarif';
  if (f.endsWith('.json')) return 'json';
  if (f.endsWith('.md')) return 'markdown';
  return 'pretty';
}

/**
 * A `-o` value: `<file>`, format by extension, or `<format>:<file>` for files without a telling name, such as
 * `markdown:$GITHUB_STEP_SUMMARY`. A one-letter prefix is a Windows drive, not a format.
 */
function parseOutput(spec: string): { format: Format; file: string } {
  const named = /^(pretty|json|markdown|sarif|github):(.+)$/.exec(spec);
  if (!named) return { format: formatForFile(spec), file: spec };
  if (named[1] === 'github')
    throw new UsageError(
      'The github format is for the job log: use --format github instead of -o github:<file>.',
    );
  return { format: named[1] as Format, file: named[2]! };
}

/** In GitHub Actions, link Markdown locations to the files at the commit being checked. */
function markdownOptionsFromEnv(pathPrefix: string, env: NodeJS.ProcessEnv = process.env): MarkdownOptions {
  const { GITHUB_ACTIONS, GITHUB_SERVER_URL, GITHUB_REPOSITORY, GITHUB_SHA } = env;
  if (GITHUB_ACTIONS !== 'true' || !GITHUB_SERVER_URL || !GITHUB_REPOSITORY || !GITHUB_SHA) return {};
  // Links are `<repo>/blob/<sha>/<file>` with root-relative files, so a root in a subdirectory joins the sha.
  return {
    repoUrl: `${GITHUB_SERVER_URL}/${GITHUB_REPOSITORY}`,
    sha: pathPrefix ? `${GITHUB_SHA}/${pathPrefix}` : GITHUB_SHA,
  };
}

type AnalysisOptions = Parameters<typeof runAnalysis>[2];
type Analysis = NonNullable<Awaited<ReturnType<typeof runAnalysis>>>;
type Context = ReturnType<typeof createContext>;

/** A comma-separated flag value as a list, without blanks. */
function splitList(value: string): string[] {
  return value
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

/** The API options the report flags ask for. */
function analysisOptions(args: ReportArgs, paths: string[]): AnalysisOptions {
  return {
    paths,
    ...(args.only ? { only: splitList(args.only) } : {}),
    schema: args.schema !== false,
    impact: Boolean(args.impact),
    ...(args['fetch-remotes'] ? { fetchRemotes: true } : {}),
    ...(args['github-com'] ? { githubCom: true } : {}),
    ...(args.base !== undefined ? { base: args.base } : {}),
    ...(args.expect ? { expect: args.expect as ImpactLevel } : {}),
    ...(args.title !== undefined ? { title: args.title } : {}),
    ...(args.labels !== undefined ? { labels: splitList(args.labels) } : {}),
    ...(process.env.FLOWPACT_NOW ? { now: new Date(process.env.FLOWPACT_NOW) } : {}),
  };
}

/** Renders the analysis in a format, for the terminal or, without colours and with every finding, for a file. */
function renderer(analysis: Analysis, ctx: Context, args: ReportArgs) {
  const includeGraph = Boolean(args['include-graph']);
  const pathPrefix = workspacePrefix(ctx.root);
  return (format: Format, toFile: boolean): string => {
    switch (format) {
      case 'json':
        return analysis.json({ includeGraph });
      case 'sarif':
        return analysis.sarif({ pathPrefix });
      case 'github':
        return analysis.github({ pathPrefix });
      case 'markdown':
        return analysis.markdown({ ...markdownOptionsFromEnv(pathPrefix), includeGraph });
      default:
        return toFile
          ? analysis.pretty({ ...ctx.plain, hideInfo: false })
          : analysis.pretty({ ...ctx.render, hideInfo: Boolean(args['hide-info']) });
    }
  };
}

/** Prints the report in `--format` and writes the files the flags ask for: `-o`, `--dump-graph` and `--patch`. */
function writeReports(
  analysis: Analysis,
  ctx: Context,
  args: ReportArgs,
  files: { format: Format; file: string }[],
): void {
  const render = renderer(analysis, ctx, args);
  if (args.format === 'github') writeWorkflowCommands(render('github', false));
  else ctx.stdout(render(args.format as Format, false));
  for (const { format, file } of files)
    writeOutput(file, render(format, true), ctx, format === 'json' || format === 'sarif' ? 'data' : 'text');
  if (args['dump-graph']) {
    // The data-flow graph, as the JSON report includes it.
    const { graph } = JSON.parse(analysis.json({ includeGraph: true }));
    writeOutput(args['dump-graph'], jsonSafe(`${JSON.stringify(graph, null, 2)}\n`), ctx, 'data');
  }
  const patch = args.patch ? analysis.contracts?.patch() : undefined;
  if (args.patch && patch !== undefined) writeOutput(args.patch, patch, ctx, 'data');
}

/** The version changes on stderr when the report on stdout is data (json, sarif, github): pretty and Markdown list them. */
function printVersionChanges(analysis: Analysis, ctx: Context, format: string): void {
  if (format === 'pretty' || format === 'markdown') return;
  const text = versionChangesText(analysis.versionChanges, ctx.render);
  if (text) ctx.stderr(text);
}

/** With `--fetch-remotes`: the display of the fetching, and what to check when references could not be fetched. */
function fetchHooks(ctx: Context) {
  const display = fetchDisplay(ctx, 'fetching remote interfaces');
  return {
    ...(display ? { display } : {}),
    fetchHints: (hints: string[], guide: GuideRow[] | undefined) => {
      if (ctx.level !== 'error') ctx.stderr(fetchHintsText(hints, guide, ctx.render));
    },
  };
}

/**
 * `lint --fix`: makes the safe fixes before the analysis that is reported, and says on stderr what changed. With
 * `--dry-run`, prints the diff instead, and the run ends there (true).
 */
async function fixFirst(ctx: Context, options: AnalysisOptions, dryRun: boolean): Promise<boolean> {
  const result = await runFix(ctx.session, { ...options, dryRun });
  if (ctx.level !== 'error') ctx.stderr(fixText(result));
  if (dryRun && result.fixed) ctx.stdout(renderPatch(result.patch(), ctx.render));
  return dryRun;
}

/** Refuses `--dry-run` where it would do nothing, or leave out a report that was asked for. */
function checkDryRun(args: ReportArgs, outputs: string[]): void {
  if (!args['dry-run']) return;
  if (!args.fix) throw new UsageError('--dry-run is for `flowpact lint --fix`: lint alone changes nothing.');
  if (outputs.length || args['dump-graph'] || args.format !== 'pretty')
    throw new UsageError(
      '--fix --dry-run prints the diff and no report: leave out --format, --output and --dump-graph.',
    );
}

/**
 * Shared implementation of `flowpact lint`, `flowpact check` and `flowpact impact`: the API's `lint`, `check` and
 * `impact`, with the banner, the `impact:` notes and the reports printed and written as the flags ask.
 */
export async function runReportCommand(
  args: ReportArgs,
  rawArgs: string[],
  command: 'lint' | 'check' | 'impact',
  def: ArgsDef,
): Promise<number> {
  const ctx = createContext(args, rawArgs, def);
  printBanner(
    ctx,
    `root ${displayPath(ctx.root)}${ctx.loaded.file ? ` · config ${ctx.loaded.file}` : ''}${ctx.loaded.base ? ` · base ${ctx.loaded.base.file}` : ''}`,
  );
  const paths = pathArgs(args._, command, ctx.root);
  // Before the analysis, so a bad -o fails fast.
  const outputs = repeatedFlag(rawArgs, def, 'output').filter(Boolean);
  if (!outputs.length && args.output) outputs.push(args.output);
  const files = outputs.map(parseOutput);
  if (command === 'lint') checkDryRun(args, outputs);
  const options = analysisOptions(args, paths);
  if (command === 'lint' && args.fix && (await fixFirst(ctx, options, Boolean(args['dry-run']))))
    return EXIT.ok;
  const analysis = await runAnalysis(ctx.session, command, options, {
    // `flowpact impact` has nothing to report when impact mode is skipped; `lint --impact` lints without it.
    impactSkipped: (reason) => {
      ctx.stderr(`impact: skipped (${reason})`);
      return command === 'impact';
    },
    analyzed: (notes) => {
      for (const note of notes) ctx.stderr(note);
    },
    elsewhere: (path) => cwdPath(path, ctx.root),
    versionsNotGraded: (note) => ctx.stderr(note),
    ...(args['fetch-remotes'] ? fetchHooks(ctx) : {}),
  });
  if (!analysis) return 0;
  writeReports(analysis, ctx, args, files);
  printVersionChanges(analysis, ctx, args.format);
  return analysis.exitCode(args['fail-on'] as FailOn);
}

export const lintCommand = defineCommand({
  meta: {
    name: 'lint',
    description: 'Analyze workflows and local actions: inputs, secrets, outputs, matrices and call structure',
  },
  args: {
    ...reportArgs,
    fix: {
      type: 'boolean',
      description:
        'Apply the fixes that change nothing at run time to the files, then report what is left (not with --impact)',
    },
    'dry-run': {
      type: 'boolean',
      description: 'With --fix: show the changes as a diff, without writing anything or reporting',
    },
  },
  run: ({ args, rawArgs, cmd }) =>
    guard(() => runReportCommand(args as unknown as ReportArgs, rawArgs, 'lint', cmd.args as ArgsDef)),
});
