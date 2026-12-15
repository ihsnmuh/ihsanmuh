import { spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { parse } from 'yaml';

const ROOT = path.resolve(__dirname, '../../..');
const ACTION_DIR = path.join(ROOT, '.github/actions/load-bitwarden-env');

type TStep = { name?: string; run?: string; with?: { script?: string } };

const readYaml = <T>(file: string): T =>
  parse(fs.readFileSync(path.join(ROOT, file), 'utf8')) as T;

/**
 * Returns the shell script of a named step, failing loudly if the step was
 * renamed or lost its script.
 */
const stepScript = (
  steps: TStep[],
  name: string,
  pick: (step: TStep) => string | undefined,
): string => {
  const step = steps.find((s) => s.name === name);
  if (!step) throw new Error(`Step "${name}" not found`);
  const script = pick(step);
  if (!script) throw new Error(`Step "${name}" has no script`);
  return script;
};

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

describe('stepScript', () => {
  it('fails loudly when a step is missing', () => {
    expect(() => stepScript([], 'Missing', (s) => s.run)).toThrow(
      'Step "Missing" not found',
    );
  });

  it('fails loudly when a step has no script', () => {
    expect(() =>
      stepScript([{ name: 'Empty' }], 'Empty', (s) => s.run),
    ).toThrow('Step "Empty" has no script');
  });
});

describe('load-bitwarden-env action', () => {
  const { steps } = readYaml<{ runs: { steps: TStep[] } }>(
    '.github/actions/load-bitwarden-env/action.yml',
  ).runs;

  describe('"Install bws CLI" step', () => {
    const script = stepScript(steps, 'Install bws CLI', (s) => s.run);

    it.each([
      ['macOS', 'ARM64'],
      ['Windows', 'X64'],
      ['Linux', 'ARM64'],
    ])('refuses %s %s runners before downloading', (os_, arch) => {
      writeExecutable(path.join(bin, 'curl'), `touch "${tmp}/curl-called"`);

      const result = runBash(script, {
        RUNNER_OS: os_,
        RUNNER_ARCH: arch,
        RUNNER_TEMP: tmp,
      });

      expect(result.status).not.toBe(0);
      expect(result.stdout).toContain('supports Linux X64 runners only');
      expect(fs.existsSync(path.join(tmp, 'curl-called'))).toBe(false);
    });
  });

  describe('"Write dotenv file" step', () => {
    const script = stepScript(steps, 'Write dotenv file', (s) => s.run);

    const run = (bwsScript: string) => {
      writeExecutable(path.join(bin, 'bws'), bwsScript);
      const output = path.join(tmp, '.env');
      const emptyWorkspace = path.join(tmp, 'workspace');
      fs.mkdirSync(emptyWorkspace);
      const result = runBash(script, {
        OUTPUT: output,
        GITHUB_ACTION_PATH: ACTION_DIR,
        GITHUB_WORKSPACE: emptyWorkspace,
        BW_PROJECT_ID: 'project',
        BWS_ACCESS_TOKEN: 'token',
      });
      return { result, output };
    };

    it('writes the quoted dotenv file without relying on the workspace', () => {
      const { result, output } = run(
        `echo '[{"key":"A","value":"x #y"},{"key":"B","value":"2"}]'`,
      );

      expect(result.status, result.stderr).toBe(0);
      expect(fs.readFileSync(output, 'utf8')).toBe("A='x #y'\nB='2'\n");
      expect(fs.existsSync(`${output}.tmp`)).toBe(false);
    });

    it.each([
      [
        'bws fails',
        'echo "bws: unauthorized" >&2; exit 1',
        'bws: unauthorized',
      ],
      [
        'a value is rejected',
        `echo '[{"key":"A","value":"p$w"}]'`,
        'bitwarden-env: Secret A contains',
      ],
    ])('leaves no dotenv or temp file when %s', (_, bwsScript, reason) => {
      const { result, output } = run(bwsScript);

      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain(reason);
      expect(fs.existsSync(output)).toBe(false);
      expect(fs.existsSync(`${output}.tmp`)).toBe(false);
    });
  });
});

describe('deploy script', () => {
  const { steps } = readYaml<{ jobs: { deploy: { steps: TStep[] } } }>(
    '.github/workflows/prod-cd.yml',
  ).jobs.deploy;
  const script = stepScript(steps, 'Deploy using SSH', (s) => s.with?.script);

  const OLD_ENV = "A='old'\n";
  const NEW_ENV = "A='new'\n";
  const DEPLOY_SHA = 'abcdef0123456789abcdef0123456789abcdef01';
  const PREVIOUS_IMAGE = 'sha256:previous';

  const deploy = ({
    failOn = '',
    health = 'healthy',
    deploySha = DEPLOY_SHA,
    previousEnv = true,
    previousImage = PREVIOUS_IMAGE,
    services = ['app'],
  }: {
    failOn?: string;
    health?: string;
    deploySha?: string;
    previousEnv?: boolean;
    previousImage?: string;
    services?: string[];
  } = {}) => {
    const appDir = path.join(tmp, 'apps/fe/ihsanmuh');
    fs.mkdirSync(appDir, { recursive: true });
    if (previousEnv) fs.writeFileSync(path.join(appDir, '.env'), OLD_ENV);

    const log = path.join(tmp, 'docker.log');
    const failed = path.join(tmp, 'docker-failed');
    writeExecutable(
      path.join(bin, 'docker'),
      [
        `echo "$*" >> "${log}"`,
        `if [ "$*" = "${failOn}" ] && [ ! -e "${failed}" ]; then touch "${failed}"; exit 1; fi`,
        'case "$*" in',
        '  "compose ps -q app") echo container ;;',
        `  "image inspect"*) ${previousImage ? `echo ${previousImage}` : 'exit 1'} ;;`,
        `  "compose config --services") printf '%s\\n' ${services.join(' ')} ;;`,
        `  inspect*) echo ${health} ;;`,
        'esac',
        'exit 0',
      ].join('\n'),
    );

    const result = runBash(script, {
      HOME: tmp,
      ENV_B64: Buffer.from(NEW_ENV).toString('base64'),
      DOCKERHUB_USERNAME: 'user',
      DOCKERHUB_TOKEN: 'token',
      DEPLOY_SHA: deploySha,
    });

    const read = (name: string) => {
      const file = path.join(appDir, name);
      return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
    };

    const calls = fs.existsSync(log)
      ? fs.readFileSync(log, 'utf8').trim().split('\n')
      : [];

    return { result, env: read('.env'), backup: read('.env.bak'), calls };
  };

  it('applies the new .env and removes the backup on success', () => {
    const { result, env, backup } = deploy();

    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(env).toBe(NEW_ENV);
    expect(backup).toBeNull();
  });

  it('deploys the image built from the checked-out commit, not whatever latest points to', () => {
    const { result, calls } = deploy();

    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(calls).toContain('pull user/ihsanmuh-web:abcdef0');
    expect(calls).toContain(
      'tag user/ihsanmuh-web:abcdef0 user/ihsanmuh-web:latest',
    );
    expect(calls).not.toContain('compose pull');
    expect(calls.indexOf('pull user/ihsanmuh-web:abcdef0')).toBeLessThan(
      calls.indexOf('compose up -d --remove-orphans'),
    );
  });

  it('refuses to deploy without a commit and keeps the previous .env', () => {
    const { result, env, backup, calls } = deploy({ deploySha: '' });

    expect(result.status).not.toBe(0);
    expect(result.stdout).toContain('No commit to deploy!');
    expect(env).toBe(OLD_ENV);
    expect(backup).toBeNull();
    expect(calls).toEqual([]);
  });

  it.each([
    'pull user/ihsanmuh-web:abcdef0',
    'compose run --rm app node node_modules/prisma/build/index.js migrate deploy',
    'compose run --rm app node node_modules/prisma/build/index.js db seed',
  ])(
    'restores the previous .env and image tag when "docker %s" fails',
    (failOn) => {
      const { result, env, backup, calls } = deploy({ failOn });

      expect(result.status).not.toBe(0);
      expect(env).toBe(OLD_ENV);
      expect(backup).toBeNull();
      expect(result.stdout).toContain('restored previous .env');
      expect(calls.at(-1)).toBe(
        `tag ${PREVIOUS_IMAGE} user/ihsanmuh-web:latest`,
      );
    },
  );

  it.each([
    ['"docker compose up" fails', { failOn: 'compose up -d --remove-orphans' }],
    ['the health check fails', { health: 'unhealthy' }],
  ])('rolls back to the previous .env and image when %s', (_, options) => {
    const { result, env, backup, calls } = deploy(options);

    expect(result.status).not.toBe(0);
    expect(env).toBe(OLD_ENV);
    expect(backup).toBeNull();
    expect(result.stdout).toContain('restored previous .env');
    expect(calls.slice(-2)).toEqual([
      `tag ${PREVIOUS_IMAGE} user/ihsanmuh-web:latest`,
      'compose up -d --remove-orphans',
    ]);
    expect(result.stdout).toContain(
      'Restarted the previous deployment with the previous .env',
    );
    expect(result.stdout).not.toContain(
      'Failed to restart the previous deployment!',
    );
  });

  it('restores the previous image tag when no .env existed before', () => {
    const { result, env, backup, calls } = deploy({
      previousEnv: false,
      failOn:
        'compose run --rm app node node_modules/prisma/build/index.js migrate deploy',
    });

    expect(result.status).not.toBe(0);
    expect(env).toBeNull();
    expect(backup).toBeNull();
    expect(result.stdout).toContain('removed the new .env');
    expect(calls.at(-1)).toBe(`tag ${PREVIOUS_IMAGE} user/ihsanmuh-web:latest`);
  });

  it('restarts with the restored .env when there is no previous image', () => {
    const { result, env, calls } = deploy({
      previousImage: '',
      health: 'unhealthy',
    });

    expect(result.status).not.toBe(0);
    expect(env).toBe(OLD_ENV);
    expect(calls.filter((call) => call.startsWith('tag '))).toEqual([
      'tag user/ihsanmuh-web:abcdef0 user/ihsanmuh-web:latest',
    ]);
    expect(calls.at(-1)).toBe('compose up -d --remove-orphans');
    expect(result.stdout).toContain(
      'Restarted the previous deployment with the previous .env',
    );
  });

  it('stops the new containers and removes the new .env when none existed before', () => {
    const { result, env, calls } = deploy({
      previousEnv: false,
      health: 'unhealthy',
    });

    expect(result.status).not.toBe(0);
    expect(env).toBeNull();
    expect(calls).toContain('compose stop');
    expect(calls.lastIndexOf('compose up -d --remove-orphans')).toBeLessThan(
      calls.indexOf('compose stop'),
    );
  });

  it('pulls the images of the other compose services, but not the app', () => {
    const { result, calls } = deploy({ services: ['postgres', 'app'] });

    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(calls).toContain('compose pull postgres');
    expect(calls).not.toContain('compose pull');
    expect(calls).not.toContain('compose pull app');
    expect(calls.indexOf('compose pull postgres')).toBeLessThan(
      calls.indexOf('logout'),
    );
  });

  it('skips compose pull when the app is the only service', () => {
    const { result, calls } = deploy();

    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(calls.some((call) => call.startsWith('compose pull'))).toBe(false);
  });

  it('does not fail or roll back when pruning old images fails', () => {
    const { result, env, backup } = deploy({ failOn: 'image prune -f' });

    expect(result.status, result.stdout + result.stderr).toBe(0);
    expect(env).toBe(NEW_ENV);
    expect(backup).toBeNull();
    expect(result.stdout).toContain('Warning: failed to prune old images');
  });
});
