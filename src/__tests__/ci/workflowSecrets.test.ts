import fs from 'fs';
import path from 'path';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

type TStep = {
  uses?: string;
  run?: string;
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
const SECRET_PATTERN = /secrets\s*(?:\.\s*BW_|\[\s*['"]BW_)/;
const PRODUCTION_ENVIRONMENT = 'production';
const LOAD_ENV_ACTION = './.github/actions/load-bitwarden-env';
const PUSH_ONLY = /github\.event_name == 'push'/;
const DISPATCH_FROM_MASTER =
  /github\.event_name == 'workflow_dispatch' && github\.ref == 'refs\/heads\/master'/;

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
 * `secrets['BW_*']` or `secrets: inherit` into a reusable workflow.
 */
const usesBitwarden = (job: TJob): boolean =>
  job.secrets === 'inherit' || SECRET_PATTERN.test(JSON.stringify(job));

/**
 * Whether a job condition limits the job to push events, with no `||`
 * branch that could let a pull_request event through.
 */
const isPushOnly = (condition: string | undefined): boolean =>
  !!condition &&
  PUSH_ONLY.test(condition) &&
  !condition.includes('||') &&
  !condition.includes('pull_request');

const jobsUsingBitwarden = (workflow: TWorkflow) =>
  Object.entries(workflow.jobs).filter(([, job]) => usesBitwarden(job));

describe('workflow rule helpers', () => {
  it.each([
    ['dot access', { steps: [{ with: { t: '${{ secrets.BW_TOKEN }}' } }] }],
    [
      'bracket access',
      { steps: [{ with: { t: "${{ secrets['BW_TOKEN'] }}" } }] },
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
    ["github.ref == 'refs/heads/master' && github.event_name == 'push'", true],
  ])('isPushOnly(%j) is %s', (condition, expected) => {
    expect(isPushOnly(condition)).toBe(expected);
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
        job.if ?? '',
        `job "${name}" reads a Bitwarden secret and can be dispatched from any branch`,
      ).toMatch(DISPATCH_FROM_MASTER);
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
      const checkout = (job.steps ?? []).find((step) =>
        step.uses?.startsWith('actions/checkout@'),
      );
      expect(
        checkout?.with?.ref ?? '',
        `job "${name}" checks out the commit from workflow_run`,
      ).toContain('github.event.workflow_run.head_sha');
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
