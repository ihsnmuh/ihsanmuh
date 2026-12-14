import fs from 'fs';
import path from 'path';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

type TStep = {
  uses?: string;
  run?: string;
};

type TJob = {
  if?: string;
  environment?: string | { name: string };
  steps?: TStep[];
};

type TWorkflow = {
  on: Record<string, unknown> | string | string[];
  jobs: Record<string, TJob>;
};

const WORKFLOWS_DIR = path.resolve(__dirname, '../../../.github/workflows');
const SECRET_PATTERN = /secrets\.BW_[A-Z_]+/;
const PRODUCTION_ENVIRONMENT = 'production';
const LOAD_ENV_ACTION = './.github/actions/load-bitwarden-env';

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
 * Returns the jobs of a workflow whose definition reads a Bitwarden secret.
 */
const jobsUsingBitwarden = (workflow: TWorkflow) =>
  Object.entries(workflow.jobs).filter(([, job]) =>
    SECRET_PATTERN.test(JSON.stringify(job)),
  );

describe.each(workflowFiles)('workflow %s', (file: string) => {
  const raw = fs.readFileSync(path.join(WORKFLOWS_DIR, file), 'utf8');
  const workflow = parse(raw) as TWorkflow;
  const jobs = jobsUsingBitwarden(workflow);

  it('has at least one job (sanity check for the parser)', () => {
    expect(Object.keys(workflow.jobs).length).toBeGreaterThan(0);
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
        job.if ?? '',
        `job "${name}" reads a Bitwarden secret and can run on pull_request`,
      ).toMatch(/github\.event_name == 'push'/);
    }
  });

  it('only lets manual runs read Bitwarden secrets from master', () => {
    if (!triggers(workflow).includes('workflow_dispatch')) return;

    for (const [name, job] of jobs) {
      expect(
        job.if ?? '',
        `job "${name}" reads a Bitwarden secret and can be dispatched from any branch`,
      ).toMatch(
        /github\.event_name == 'workflow_dispatch' && github\.ref == 'refs\/heads\/master'/,
      );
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
    expect(action).toContain('scripts/bitwarden-env.mjs');
    expect(action).not.toMatch(/\bjq\b/);
  });
});
