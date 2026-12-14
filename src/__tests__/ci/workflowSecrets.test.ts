import fs from 'fs';
import path from 'path';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

type TJob = {
  if?: string;
  environment?: string | { name: string };
};

type TWorkflow = {
  on: Record<string, unknown> | string | string[];
  jobs: Record<string, TJob>;
};

const WORKFLOWS_DIR = path.resolve(__dirname, '../../../.github/workflows');
const SECRET_PATTERN = /secrets\.BW_[A-Z_]+/;
const PRODUCTION_ENVIRONMENT = 'production';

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
});
