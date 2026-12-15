import { loadEnvConfig } from '@next/env';
import { execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { Readable } from 'stream';
import { afterEach, describe, expect, it } from 'vitest';

import {
  readStream,
  toDotenv,
} from '../../../.github/actions/load-bitwarden-env/bitwarden-env.mjs';

const SCRIPT = path.resolve(
  __dirname,
  '../../../.github/actions/load-bitwarden-env/bitwarden-env.mjs',
);

const secret = (key: unknown, value: unknown) => ({ id: 'id', key, value });

describe('toDotenv', () => {
  it('writes one single-quoted KEY=value line per secret', () => {
    expect(
      toDotenv([
        secret('DATABASE_URL', 'postgres://u:p%24w@localhost:5432/db'),
        secret('NEXT_PUBLIC_URL', 'https://example.com'),
      ]),
    ).toBe(
      "DATABASE_URL='postgres://u:p%24w@localhost:5432/db'\nNEXT_PUBLIC_URL='https://example.com'\n",
    );
  });

  it('keeps empty values', () => {
    expect(toDotenv([secret('OPTIONAL', '')])).toBe("OPTIONAL=''\n");
  });

  it.each([
    'line1\nline2',
    'line1\r\nline2',
    "it's",
    'pa$word',
    '${HOME}',
    'back\\slash',
  ])('rejects a value the env parsers would change (%j)', (value) => {
    expect(() => toDotenv([secret('VALUE', value)])).toThrow(
      'Secret VALUE contains a quote, $, backslash or line break',
    );
  });

  it('tells the user to change the value or percent-encode it in a URL', () => {
    expect(() => toDotenv([secret('VALUE', 'a$b')])).toThrow(
      /Change the value; inside a URL such as DATABASE_URL, percent-encode it instead/,
    );
  });

  it.each(['', '1ABC', 'WITH-DASH', 'WITH SPACE', undefined])(
    'rejects an invalid variable name (%j)',
    (key) => {
      expect(() => toDotenv([secret(key, 'x')])).toThrow(
        'Invalid env variable name',
      );
    },
  );

  it('rejects duplicate names', () => {
    expect(() => toDotenv([secret('A', '1'), secret('A', '2')])).toThrow(
      'Duplicate secret name: A',
    );
  });

  it.each([[[]], [null], [{}]])(
    'rejects empty or non-list input (%j)',
    (input) => {
      expect(() => toDotenv(input)).toThrow('Bitwarden returned no secrets');
    },
  );
});

describe('toDotenv output read by Next.js', () => {
  const values: Record<string, string> = {
    BWENV_TEST_HASH: 'pa #ss',
    BWENV_TEST_HASH_NO_SPACE: 'a#b',
    BWENV_TEST_DOUBLE_QUOTES: '"quoted"',
    BWENV_TEST_SPACES: '  spaced  ',
    BWENV_TEST_EQUALS: 'a=b=c',
    BWENV_TEST_UNICODE: 'café ✓',
    BWENV_TEST_URL: 'postgres://u:p%24w@host:5432/db?schema=public',
  };
  let dir = '';

  afterEach(() => {
    for (const key of Object.keys(values)) delete process.env[key];
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  });

  it('round-trips values with #, quotes, spaces, = and unicode unchanged', () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bwenv-'));
    fs.writeFileSync(
      path.join(dir, '.env'),
      toDotenv(
        Object.entries(values).map(([key, value]) => secret(key, value)),
      ),
    );

    loadEnvConfig(dir, false, { info: () => {}, error: () => {} }, true);

    for (const [key, value] of Object.entries(values)) {
      expect(process.env[key], key).toBe(value);
    }
  });
});

describe('readStream', () => {
  it('keeps a multi-byte character split across chunks intact', async () => {
    const bytes = Buffer.from('["é✓"]', 'utf8');
    const splitInsideCheckMark = bytes.indexOf(0x9c);
    const stream = Readable.from([
      bytes.subarray(0, splitInsideCheckMark),
      bytes.subarray(splitInsideCheckMark),
    ]);

    expect(await readStream(stream)).toBe('["é✓"]');
  });
});

describe('bitwarden-env CLI', () => {
  const run = (input: string) =>
    execFileSync(process.execPath, [SCRIPT], { input, encoding: 'utf8' });

  it('prints dotenv content for valid input', () => {
    expect(run(JSON.stringify([secret('A', '1')]))).toBe("A='1'\n");
  });

  it('runs when launched through a symlink', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bwenv-link-'));
    const link = path.join(dir, 'bitwarden-env.mjs');
    try {
      fs.symlinkSync(SCRIPT, link);
      const output = execFileSync(process.execPath, [link], {
        input: JSON.stringify([secret('A', '1')]),
        encoding: 'utf8',
      });
      expect(output).toBe("A='1'\n");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('exits non-zero without printing secrets for invalid input', () => {
    let error: { status?: number; stdout?: string; stderr?: string } = {};
    try {
      run(JSON.stringify([secret('KEY', 'hunter2\nline2')]));
    } catch (e) {
      error = e as typeof error;
    }
    expect(error.status).toBe(1);
    expect(error.stdout).toBe('');
    expect(error.stderr).toContain('Secret KEY contains');
    expect(error.stderr).not.toContain('hunter2');
  });
});
