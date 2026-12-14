import { spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { parse } from 'yaml';

const ROOT = path.resolve(__dirname, '../../..');

type TStep = { name?: string; run?: string; with?: { script?: string } };

const readYaml = <T>(file: string): T =>
  parse(fs.readFileSync(path.join(ROOT, file), 'utf8')) as T;

const writeExecutable = (file: string, content: string) => {
  fs.writeFileSync(file, `#!/bin/bash\n${content}\n`, { mode: 0o755 });
};

let tmp = '';
let bin = '';

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-steps-'));
  bin = path.join(tmp, 'bin');
  fs.mkdirSync(bin);
});

afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

const runBash = (script: string, env: Record<string, string>) => {
  const file = path.join(tmp, 'step.sh');
  fs.writeFileSync(file, script);
  return spawnSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', file], {
    cwd: tmp,
    encoding: 'utf8',
    env: {
      NODE_ENV: 'test',
      PATH: [bin, path.dirname(process.execPath), '/usr/bin', '/bin'].join(':'),
      ...env,
    },
  });
};

describe('load-bitwarden-env "Write dotenv file" step', () => {
  const action = readYaml<{ runs: { steps: TStep[] } }>(
    '.github/actions/load-bitwarden-env/action.yml',
  );
  const step = action.runs.steps.find((s) => s.name === 'Write dotenv file');

  const run = (bwsScript: string) => {
    writeExecutable(path.join(bin, 'bws'), bwsScript);
    const output = path.join(tmp, '.env');
    const result = runBash(step?.run ?? '', {
      OUTPUT: output,
      GITHUB_WORKSPACE: ROOT,
      BW_PROJECT_ID: 'project',
      BWS_ACCESS_TOKEN: 'token',
    });
    return { result, output };
  };

  it('writes the quoted dotenv file', () => {
    const { result, output } = run(
      `echo '[{"key":"A","value":"x #y"},{"key":"B","value":"2"}]'`,
    );

    expect(result.status, result.stderr).toBe(0);
    expect(fs.readFileSync(output, 'utf8')).toBe("A='x #y'\nB='2'\n");
    expect(fs.existsSync(`${output}.tmp`)).toBe(false);
  });

  it.each([
    ['bws fails', 'exit 1'],
    ['a value is rejected', `echo '[{"key":"A","value":"p$w"}]'`],
  ])('leaves no dotenv or temp file when %s', (_, bwsScript) => {
    const { result, output } = run(bwsScript);

    expect(result.status).not.toBe(0);
    expect(fs.existsSync(output)).toBe(false);
    expect(fs.existsSync(`${output}.tmp`)).toBe(false);
  });
});

describe('deploy script', () => {
  const workflow = readYaml<{ jobs: { deploy: { steps: TStep[] } } }>(
    '.github/workflows/prod-cd.yml',
  );
  const script =
    workflow.jobs.deploy.steps.find((s) => s.name === 'Deploy using SSH')?.with
      ?.script ?? '';

  const OLD_ENV = "A='old'\n";
  const NEW_ENV = "A='new'\n";

  const deploy = (failOn?: string) => {
    const appDir = path.join(tmp, 'apps/fe/ihsanmuh');
    fs.mkdirSync(appDir, { recursive: true });
    fs.writeFileSync(path.join(appDir, '.env'), OLD_ENV);

    writeExecutable(
      path.join(bin, 'docker'),
      [
        'cat >/dev/null 2>&1 <&0 || true',
        `[ "$*" = "${failOn ?? ''}" ] && exit 1`,
        'case "$*" in',
        '  "compose ps -q app") echo container ;;',
        '  inspect*) echo healthy ;;',
        'esac',
        'exit 0',
      ].join('\n'),
    );

    const result = runBash(script, {
      HOME: tmp,
      ENV_B64: Buffer.from(NEW_ENV).toString('base64'),
      DOCKERHUB_USERNAME: 'user',
      DOCKERHUB_TOKEN: 'token',
    });

    const read = (name: string) => {
      const file = path.join(appDir, name);
      return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
    };

    return { result, env: read('.env'), backup: read('.env.bak') };
  };

  it('keeps the new .env and a backup of the old one on success', () => {
    const { result, env, backup } = deploy();

    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(env).toBe(NEW_ENV);
    expect(backup).toBe(OLD_ENV);
  });

  it.each([
    'compose pull',
    'compose run --rm app node node_modules/prisma/build/index.js migrate deploy',
    'compose up -d --remove-orphans',
  ])('restores the previous .env when "docker %s" fails', (failOn) => {
    const { result, env, backup } = deploy(failOn);

    expect(result.status).not.toBe(0);
    expect(env).toBe(OLD_ENV);
    expect(backup).toBeNull();
    expect(result.stdout).toContain('restored previous .env');
  });
});
