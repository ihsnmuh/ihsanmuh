import { execFileSync } from 'child_process';
import path from 'path';
import { describe, expect, it } from 'vitest';

import { toDotenv } from '../../../scripts/bitwarden-env.mjs';

const SCRIPT = path.resolve(__dirname, '../../../scripts/bitwarden-env.mjs');

const secret = (key: unknown, value: unknown) => ({ id: 'id', key, value });

describe('toDotenv', () => {
  it('writes one KEY=value line per secret', () => {
    expect(
      toDotenv([
        secret(
          'DATABASE_URL',
          'postgres://u:p@localhost:5432/db?schema=public',
        ),
        secret('NEXT_PUBLIC_URL', 'https://example.com'),
      ]),
    ).toBe(
      'DATABASE_URL=postgres://u:p@localhost:5432/db?schema=public\nNEXT_PUBLIC_URL=https://example.com\n',
    );
  });

  it('keeps empty values', () => {
    expect(toDotenv([secret('OPTIONAL', '')])).toBe('OPTIONAL=\n');
  });

  it.each(['line1\nline2', 'line1\r\nline2', 'trailing\n'])(
    'rejects a value with a line break (%j)',
    (value) => {
      expect(() => toDotenv([secret('PRIVATE_KEY', value)])).toThrow(
        'PRIVATE_KEY contains a line break',
      );
    },
  );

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

describe('bitwarden-env CLI', () => {
  const run = (input: string) =>
    execFileSync(process.execPath, [SCRIPT], { input, encoding: 'utf8' });

  it('prints dotenv content for valid input', () => {
    expect(run(JSON.stringify([secret('A', '1')]))).toBe('A=1\n');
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
    expect(error.stderr).toContain('KEY contains a line break');
    expect(error.stderr).not.toContain('hunter2');
  });
});
