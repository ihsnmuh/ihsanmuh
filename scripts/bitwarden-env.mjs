import { pathToFileURL } from 'url';

const KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * Converts the JSON output of `bws secret list -o json` into dotenv lines.
 * Throws instead of writing a file that would be silently misread.
 *
 * @param {unknown} secrets Parsed `bws secret list` output.
 * @returns {string} Dotenv content, one `KEY=value` line per secret.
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
    if (/[\r\n]/.test(value)) {
      throw new Error(`Secret ${key} contains a line break`);
    }
    if (seen.has(key)) {
      throw new Error(`Duplicate secret name: ${key}`);
    }
    seen.add(key);

    return `${key}=${value}`;
  });

  return `${lines.join('\n')}\n`;
}

async function main() {
  let input = '';
  for await (const chunk of process.stdin) input += chunk;

  try {
    process.stdout.write(toDotenv(JSON.parse(input)));
  } catch (error) {
    process.stderr.write(
      `bitwarden-env: ${error instanceof Error ? error.message : 'invalid input'}\n`,
    );
    process.exit(1);
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  main();
}
