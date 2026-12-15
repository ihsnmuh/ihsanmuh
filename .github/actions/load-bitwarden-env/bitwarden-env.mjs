import { realpathSync } from 'fs';
import { pathToFileURL } from 'url';

const KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * Characters that Next.js (`@next/env`) and Docker Compose `env_file` cannot
 * both read literally inside a single-quoted value: quotes end the value,
 * `$` is still expanded by Next.js, backslashes are escape characters for
 * Compose and line breaks end the entry.
 */
const UNSUPPORTED_VALUE = /['$\\\r\n]/;

/**
 * Converts the JSON output of `bws secret list -o json` into dotenv lines.
 * Every value is single-quoted so `#`, `"`, `=` and surrounding spaces are
 * preserved. Throws instead of writing a file that would be silently misread.
 *
 * @param {unknown} secrets Parsed `bws secret list` output.
 * @returns {string} Dotenv content, one `KEY='value'` line per secret.
 */
export function toDotenv(secrets) {
  if (!Array.isArray(secrets) || secrets.length === 0) {
    throw new Error('Bitwarden returned no secrets');
  }

  const seen = new Set();

  const lines = secrets.map((secret) => {
    const key = secret?.key;
    const value = secret?.value;

    if (typeof key !== 'string' || !KEY_PATTERN.test(key)) {
      throw new Error(`Invalid env variable name: ${JSON.stringify(key)}`);
    }
    if (typeof value !== 'string') {
      throw new Error(`Secret ${key} has no string value`);
    }
    if (UNSUPPORTED_VALUE.test(value)) {
      throw new Error(
        `Secret ${key} contains a quote, $, backslash or line break. ` +
          'Change the value; inside a URL such as DATABASE_URL, ' +
          "percent-encode it instead (%24 for $, %27 for ').",
      );
    }
    if (seen.has(key)) {
      throw new Error(`Duplicate secret name: ${key}`);
    }
    seen.add(key);

    return `${key}='${value}'`;
  });

  return `${lines.join('\n')}\n`;
}

/**
 * Reads a whole stream as UTF-8, decoding only after all chunks arrive so a
 * multi-byte character split across chunks stays intact.
 *
 * @param {AsyncIterable<Buffer | string>} stream
 * @returns {Promise<string>}
 */
export async function readStream(stream) {
  const chunks = [];
  for await (const chunk of stream) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function main() {
  try {
    const input = await readStream(process.stdin);
    process.stdout.write(toDotenv(JSON.parse(input)));
  } catch (error) {
    process.stderr.write(
      `bitwarden-env: ${error instanceof Error ? error.message : 'invalid input'}\n`,
    );
    process.exit(1);
  }
}

/**
 * Whether this module is the script Node was started with, also when it was
 * launched through a symlink.
 */
function isEntryPoint() {
  if (!process.argv[1]) return false;
  try {
    return (
      import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href
    );
  } catch {
    return false;
  }
}

if (isEntryPoint()) {
  main();
}
