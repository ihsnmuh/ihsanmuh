import fs from 'fs';
import path from 'path';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

type TStep = {
  name?: string;
  uses?: string;
  run?: string;
  env?: Record<string, string>;
  with?: Record<string, string>;
};

type TJob = {
  if?: string;
  environment?: string | { name: string };
  secrets?: unknown;
  steps?: TStep[];
};

type TWorkflow = {
  on: Record<string, unknown> | string | string[];
  env?: Record<string, string>;
  jobs: Record<string, TJob>;
};

const WORKFLOWS_DIR = path.resolve(__dirname, '../../../.github/workflows');
const SECRET_PATTERN = /secrets\s*(?:\.\s*BW_|\[\s*\\?['"]BW_)/;
const PRODUCTION_ENVIRONMENT = 'production';
const LOAD_ENV_ACTION = './.github/actions/load-bitwarden-env';
const PUSH_ONLY = /github\.event_name == 'push'/;
const NEGATION = /!(?!=)/;
const GITHUB_ENV_WRITE = /(?:>>\s*|\btee\b[^|;&<>]*?)"?\$\{?GITHUB_ENV\b\}?"?/;
const EXPORTED_NAME = /(?:^|[\s'"])([A-Za-z_][A-Za-z0-9_]*)(?:=|<<)/g;
const HEREDOC = /(?:^|\s)<<-?\s*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\1/;
const HEREDOC_LINE = /^\s*([A-Za-z_][A-Za-z0-9_]*)(?:=|<<)/;
const GROUP_WRITE = /\{(.*)\}\s*(?:>>|\|\s*tee\b)/;
const COMMAND_SEPARATOR = /&&|\|\||;/;
const OTHER_REDIRECT = /(?<!\d)>/;
const DISPATCH_FROM_MASTER =
  "github.event_name == 'workflow_dispatch' && github.ref == 'refs/heads/master'";
const WORKFLOW_RUN_FROM_PUSH =
  "github.event.workflow_run.conclusion == 'success' && github.event.workflow_run.event == 'push'";

const workflowFiles = fs
  .readdirSync(WORKFLOWS_DIR)
  .filter((file) => /\.ya?ml$/.test(file));

const triggers = (workflow: TWorkflow): string[] => {
  if (typeof workflow.on === 'string') return [workflow.on];
  if (Array.isArray(workflow.on)) return workflow.on;
  return Object.keys(workflow.on);
};

const environmentName = (job: TJob): string | undefined =>
  typeof job.environment === 'string' ? job.environment : job.environment?.name;

/**
 * Whether a job can read Bitwarden secrets, through `secrets.BW_*`,
 * `secrets['BW_*']`, `secrets["BW_*"]` or `secrets: inherit` into a
 * reusable workflow.
 */
const usesBitwarden = (job: TJob): boolean =>
  job.secrets === 'inherit' || SECRET_PATTERN.test(JSON.stringify(job));

/**
 * Whether a job condition limits the job to push events, with no `||`
 * branch or `!` negation that could let a pull_request event through.
 */
const isPushOnly = (condition: string | undefined): boolean =>
  !!condition &&
  PUSH_ONLY.test(condition) &&
  !NEGATION.test(condition) &&
  !condition.includes('||') &&
  !condition.includes('pull_request');

const namesIn = (text: string): string[] =>
  [...text.matchAll(EXPORTED_NAME)].map((match) => match[1] ?? '');

/**
 * Names a step's `run` script writes to `$GITHUB_ENV` through `>>`, `tee`,
 * a `{ ...; }` group or a heredoc. Only commands whose output reaches
 * `$GITHUB_ENV` count. Throws on a write whose variable name cannot be
 * read, so it is never silently skipped.
 */
const githubEnvExports = (run: string): string[] => {
  const lines = run.split('\n');
  const names: string[] = [];

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? '';
    if (!GITHUB_ENV_WRITE.test(line)) continue;

    let found: string[];
    const heredoc = line.match(HEREDOC);
    const group = line.match(GROUP_WRITE);
    if (heredoc) {
      found = [];
      for (
        i += 1;
        i < lines.length && lines[i]?.trim() !== heredoc[2];
        i += 1
      ) {
        const name = lines[i]?.match(HEREDOC_LINE)?.[1];
        if (name) found.push(name);
      }
    } else if (group) {
      found = (group[1] ?? '')
        .split(COMMAND_SEPARATOR)
        .filter((command) => !OTHER_REDIRECT.test(command))
        .flatMap(namesIn);
    } else {
      found = line
        .split(COMMAND_SEPARATOR)
        .filter((command) => GITHUB_ENV_WRITE.test(command))
        .flatMap((command) =>
          namesIn(command.slice(0, command.search(GITHUB_ENV_WRITE))),
        );
    }

    if (found.length === 0) {
      throw new Error(
        `Cannot read the variable written to $GITHUB_ENV: ${line.trim()}`,
      );
    }
    names.push(...found);
  }

  return names;
};

/**
 * Splits a job condition into its top-level `||` clauses, without the
 * `${{ }}` wrapper and surrounding parentheses.
 */
const orClauses = (condition: string): string[] =>
  condition
    .replace(/^\s*\$\{\{\s*|\s*\}\}\s*$/g, '')
    .split('||')
    .map((clause) =>
      clause
        .trim()
        .replace(/^\((.*)\)$/, '$1')
        .trim(),
    );

/**
 * Whether a manually dispatchable job can only run from master: the
 * condition must allow dispatch from master and every other `||` clause
 * must be the successful workflow_run push clause.
 */
const dispatchOnlyFromMaster = (condition: string | undefined): boolean => {
  if (!condition) return false;
  const clauses = orClauses(condition);
  return (
    clauses.includes(DISPATCH_FROM_MASTER) &&
    clauses.every(
      (clause) =>
        clause === DISPATCH_FROM_MASTER || clause === WORKFLOW_RUN_FROM_PUSH,
    )
  );
};

const jobsUsingBitwarden = (workflow: TWorkflow) =>
  Object.entries(workflow.jobs).filter(([, job]) => usesBitwarden(job));

describe('workflow rule helpers', () => {
  it.each([
    ['dot access', { steps: [{ with: { t: '${{ secrets.BW_TOKEN }}' } }] }],
    [
      'bracket access',
      { steps: [{ with: { t: "${{ secrets['BW_TOKEN'] }}" } }] },
    ],
    [
      'double-quoted bracket access',
      { steps: [{ with: { t: '${{ secrets["BW_TOKEN"] }}' } }] },
    ],
    ['secrets: inherit', { secrets: 'inherit' }],
  ])('detects Bitwarden secrets read through %s', (_, job) => {
    expect(usesBitwarden(job as TJob)).toBe(true);
  });

  it('ignores jobs without Bitwarden secrets', () => {
    expect(
      usesBitwarden({ steps: [{ with: { t: '${{ secrets.OTHER }}' } }] }),
    ).toBe(false);
  });

  it.each([
    [undefined, false],
    ["github.event_name == 'pull_request'", false],
    [
      "github.event_name == 'push' || github.event_name == 'pull_request'",
      false,
    ],
    ["github.event_name == 'push' || always()", false],
    ["!(github.event_name == 'push')", false],
    ["${{ !(github.event_name == 'push') }}", false],
    ["github.ref != 'refs/heads/dev' && github.event_name == 'push'", true],
    ["github.ref == 'refs/heads/master' && github.event_name == 'push'", true],
  ])('isPushOnly(%j) is %s', (condition, expected) => {
    expect(isPushOnly(condition)).toBe(expected);
  });

  it.each([
    [undefined, false],
    [`\${{ ${DISPATCH_FROM_MASTER} }}`, true],
    [`\${{ (${DISPATCH_FROM_MASTER}) || (${WORKFLOW_RUN_FROM_PUSH}) }}`, true],
    [`\${{ ${DISPATCH_FROM_MASTER} || always() }}`, false],
    [
      `\${{ (${DISPATCH_FROM_MASTER}) || github.event_name == 'workflow_dispatch' }}`,
      false,
    ],
    ["github.event_name == 'workflow_dispatch'", false],
  ])('dispatchOnlyFromMaster(%j) is %s', (condition, expected) => {
    expect(dispatchOnlyFromMaster(condition)).toBe(expected);
  });

  it.each([
    ['echo "FOO=bar" >> "$GITHUB_ENV"', ['FOO']],
    ['echo FOO=bar >> $GITHUB_ENV', ['FOO']],
    ['echo "FOO=bar" >>"${GITHUB_ENV}"', ['FOO']],
    ['printf \'FOO=%s\\n\' "$x" >> "$GITHUB_ENV"', ['FOO']],
    ['echo "FOO<<EOF" >> "$GITHUB_ENV"', ['FOO']],
    ['echo "A=1" && echo "B=2" >> "$GITHUB_ENV"', ['B']],
    ['echo "X=1" > /tmp/a && echo "Y=2" >> "$GITHUB_ENV"', ['Y']],
    ['{ echo "A=1"; echo "X=1" > /tmp/a; } >> "$GITHUB_ENV"', ['A']],
    ['echo FOO=bar | tee -a $GITHUB_ENV', ['FOO']],
    ['echo "FOO=bar" | tee -a "$GITHUB_ENV" > /dev/null', ['FOO']],
    ['cat >> "$GITHUB_ENV" <<EOF\nFOO=bar\nBAR=baz\nEOF', ['FOO', 'BAR']],
    ['tee -a "$GITHUB_ENV" <<\'EOF\'\nFOO=bar\nEOF\necho X=1', ['FOO']],
    ['{ echo "A=1"; echo "B=2"; } >> "$GITHUB_ENV"', ['A', 'B']],
    ['echo "FOO=bar" >> "$GITHUB_OUTPUT"', []],
  ])('githubEnvExports(%j) is %j', (run, expected) => {
    expect(githubEnvExports(run)).toEqual(expected);
  });

  it('fails on a $GITHUB_ENV write whose variable name cannot be read', () => {
    expect(() =>
      githubEnvExports(`printf '%s=%s\\n' "$NAME" "$VALUE" >> "$GITHUB_ENV"`),
    ).toThrow('Cannot read the variable written to $GITHUB_ENV');
    expect(() =>
      githubEnvExports('cat >> "$GITHUB_ENV" <<EOF\n$LINE\nEOF'),
    ).toThrow('Cannot read the variable written to $GITHUB_ENV');
  });
});

describe.each(workflowFiles)('workflow %s', (file: string) => {
  const raw = fs.readFileSync(path.join(WORKFLOWS_DIR, file), 'utf8');
  const workflow = parse(raw) as TWorkflow;
  const jobs = jobsUsingBitwarden(workflow);

  it('has at least one job (sanity check for the parser)', () => {
    expect(Object.keys(workflow.jobs).length).toBeGreaterThan(0);
  });

  it('does not expose Bitwarden secrets in workflow-level env', () => {
    expect(JSON.stringify(workflow.env ?? {})).not.toMatch(SECRET_PATTERN);
  });

  it('only reads Bitwarden secrets from jobs bound to the production environment', () => {
    for (const [name, job] of jobs) {
      expect(
        environmentName(job),
        `job "${name}" reads a Bitwarden secret`,
      ).toBe(PRODUCTION_ENVIRONMENT);
    }
  });

  it('never gives Bitwarden secrets to a job that pull requests can run', () => {
    if (!triggers(workflow).some((t) => t.startsWith('pull_request'))) return;

    for (const [name, job] of jobs) {
      expect(
        isPushOnly(job.if),
        `job "${name}" reads a Bitwarden secret and can run on pull_request: ${job.if}`,
      ).toBe(true);
    }
  });

  it('only lets manual runs read Bitwarden secrets from master', () => {
    if (!triggers(workflow).includes('workflow_dispatch')) return;

    for (const [name, job] of jobs) {
      expect(
        dispatchOnlyFromMaster(job.if),
        `job "${name}" reads a Bitwarden secret and can be dispatched from any branch: ${job.if}`,
      ).toBe(true);
    }
  });

  it('loads Bitwarden secrets only through the shared action', () => {
    for (const [name, job] of jobs) {
      const steps = job.steps ?? [];
      const viaAction = steps.filter((step) => step.uses === LOAD_ENV_ACTION);
      const inline = steps.filter((step) => /\bbws\b/.test(step.run ?? ''));

      expect(viaAction.length, `job "${name}" uses ${LOAD_ENV_ACTION}`).toBe(1);
      expect(inline, `job "${name}" calls bws directly`).toEqual([]);
    }
  });

  it('checks out the built commit when triggered by workflow_run', () => {
    if (!triggers(workflow).includes('workflow_run')) return;

    for (const [name, job] of jobs) {
      const checkouts = (job.steps ?? []).filter((step) =>
        step.uses?.startsWith('actions/checkout@'),
      );
      expect(
        checkouts.length,
        `job "${name}" checks out the repo`,
      ).toBeGreaterThan(0);
      for (const checkout of checkouts) {
        expect(
          checkout.with?.ref ?? '',
          `job "${name}" checks out the commit from workflow_run`,
        ).toContain('github.event.workflow_run.head_sha');
      }
    }
  });

  it('passes values from $GITHUB_ENV to later steps without an env-context override', () => {
    for (const [name, job] of Object.entries(workflow.jobs)) {
      const exported = new Set<string>();
      for (const step of job.steps ?? []) {
        for (const key of Object.keys(step.env ?? {})) {
          expect(
            exported.has(key) ? key : null,
            `job "${name}" step "${step.name}" overrides ${key} from $GITHUB_ENV`,
          ).toBeNull();
        }
        for (const exportedName of githubEnvExports(step.run ?? '')) {
          exported.add(exportedName);
        }
      }
    }
  });
});

describe('load-bitwarden-env action', () => {
  const action = fs.readFileSync(
    path.resolve(__dirname, '../../..', LOAD_ENV_ACTION, 'action.yml'),
    'utf8',
  );

  it('verifies bws against a pinned SHA-256 instead of a downloaded checksum file', () => {
    expect(action).toMatch(/BWS_SHA256: [0-9a-f]{64}\n/);
    expect(action).toMatch(/echo "\$BWS_SHA256 {2}.*" \| sha256sum -c -/);
    expect(action).not.toMatch(/checksums/);
  });

  it('writes the dotenv file through the validating script', () => {
    expect(action).toContain('node "$GITHUB_ACTION_PATH/bitwarden-env.mjs"');
    expect(action).not.toContain('GITHUB_WORKSPACE');
    expect(action).not.toMatch(/\bjq\b/);
  });
});
