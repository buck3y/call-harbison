// The settings file (.env): how it is read, and who may read it. Only the local preview and scripts that are handed
// one with --settings; never the server, the build or a test, so a developer's own .env cannot change what those do.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadEnvFile, parseEnvFile } from '../lib/env-file.js';

test('the format of .env.example: KEY=value lines, comments, quotes around a value, nothing expanded', () => {
  const parsed = parseEnvFile([
    '# a comment',
    '',
    'SITE_URL=https://www.callharbison.com',
    'ASSISTANT_MODEL=@cf/meta/llama-3.3-70b-instruct-fp8-fast',
    'ASSISTANT_API_URL=https://api.example.test/v1/chat/completions#not-a-comment',
    'LEAD_FROM_EMAIL="Harbison Leads <leads@callharbison.com>"',
    "QUOTED='single quotes too'",
    '  SPACED = padded  ',
    'export EXPORTED=yes',
    'EMPTY=',
    'NOT_EXPANDED=$HOME/${USER}',
    'TWICE=first',
    'TWICE=second',
    '#COMMENTED=out',
    'not a setting',
    '9BAD=name',
  ].join('\r\n'));
  assert.deepEqual(Object.fromEntries(parsed), {
    SITE_URL: 'https://www.callharbison.com',
    ASSISTANT_MODEL: '@cf/meta/llama-3.3-70b-instruct-fp8-fast',
    ASSISTANT_API_URL: 'https://api.example.test/v1/chat/completions#not-a-comment',
    LEAD_FROM_EMAIL: 'Harbison Leads <leads@callharbison.com>',
    QUOTED: 'single quotes too',
    SPACED: 'padded',
    EXPORTED: 'yes',
    EMPTY: '',
    NOT_EXPANDED: '$HOME/${USER}',
    TWICE: 'second',
  });
  assert.equal(parseEnvFile('').size, 0);
  assert.equal(parseEnvFile(undefined).size, 0);
});

test('loading: what is already set wins, an empty line in the file sets nothing, and only names come back', () => {
  const dir = mkdtempSync(join(tmpdir(), 'env-file-'));
  try {
    const file = join(dir, '.env');
    writeFileSync(file, 'ASSISTANT_API_KEY=sk-FILE-SECRET-1\nASSISTANT_MODEL=from-file\nASSISTANT_PROVIDER_NAME=Anthropic\nHQ_PASSWORD=\nBLANK_IN_ENV=from-file\n');
    const env = { ASSISTANT_MODEL: 'from-terminal', BLANK_IN_ENV: '' };
    const names = loadEnvFile(file, env);
    assert.deepEqual(names, ['ASSISTANT_API_KEY', 'ASSISTANT_PROVIDER_NAME', 'BLANK_IN_ENV']);
    assert.deepEqual(env, { ASSISTANT_MODEL: 'from-terminal', BLANK_IN_ENV: 'from-file', ASSISTANT_API_KEY: 'sk-FILE-SECRET-1', ASSISTANT_PROVIDER_NAME: 'Anthropic' });
    assert.ok(!JSON.stringify(names).includes('SECRET'), 'never a value');
    assert.deepEqual(loadEnvFile(join(dir, 'missing.env'), env), [], 'a file that is not there sets nothing');
    assert.throws(() => loadEnvFile(dir, {}), 'any other read error is not swallowed');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('only the preview reads .env by itself: its first import; the server, the build, the site settings and the API never do', () => {
  const source = (file) => readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
  const dev = source('dev.mjs');
  const firstImport = /^import [^\n]*$/m.exec(dev)[0];
  assert.equal(firstImport, "import { envFileNames } from './dev/dotenv.mjs';", 'first, so the settings are there before any module reads the environment');
  for (const file of ['server.mjs', 'build.mjs', 'site.config.mjs', 'api/assistant.js', 'api/leads.js', 'api/hq.js', 'api/intake.js', 'api/track.js', 'api/mcp.js', 'src/pages.mjs', 'src/templates.mjs']) {
    assert.doesNotMatch(source(file), /env-file|dotenv/, file);
  }
  // The red-team script reads a file only when it is handed one.
  const script = source('scripts/assistant-redteam.mjs');
  assert.match(script, /args\.includes\('--settings'\)/);
  assert.equal(script.match(/loadEnvFile\(/g).length, 1, 'one place reads a file, inside that condition');
  assert.doesNotMatch(script, /dotenv/);
  // ENV_FILE=none skips it, ENV_FILE=<path> reads another file.
  const dotenv = source('dev/dotenv.mjs');
  assert.match(dotenv, /chosen === 'none' \? ''/);
});
