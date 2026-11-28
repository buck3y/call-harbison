// The local preview (dev.mjs) has its own small request handler. A route added to server.mjs and not to dev.mjs works
// on the server and silently fails in the preview: the chat window opened there and never got an answer.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const routes = (file) => {
  const source = readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
  const table = /const API = \{([^}]*)\}/.exec(source);
  assert.ok(table, `${file} keeps its routes in "const API = { … }"`);
  return [...table[1].matchAll(/'(\/api\/[a-z-]+)'/g)].map((m) => m[1]).sort();
};

test('the preview server runs every API route the production server runs', () => {
  const server = routes('server.mjs');
  assert.deepEqual(routes('dev.mjs'), server);
  for (const route of ['/api/leads', '/api/hq', '/api/track', '/api/intake', '/api/mcp', '/api/assistant']) assert.ok(server.includes(route), route);
});

// The chat window shows in the preview even with no AI provider set, saying that none is connected
// (docs/ASSISTANT.md). Only dev.mjs may switch that on, and before it builds; the server and the deploy never do.
test('only the preview sets ASSISTANT_PREVIEW, and before it runs the build', () => {
  const dev = readFileSync(new URL('../dev.mjs', import.meta.url), 'utf8');
  const set = dev.indexOf("if (!process.env.ASSISTANT_PREVIEW) process.env.ASSISTANT_PREVIEW = '1';");
  assert.ok(set > 0, 'dev.mjs sets it when it is not already set');
  assert.ok(set < dev.indexOf("execSync('node build.mjs'"), 'before the build, which inherits it');
  for (const file of ['server.mjs', 'deploy/deploy.sh', 'build.mjs', 'api/assistant.js', 'deploy/call-harbison.service']) {
    let source = '';
    try { source = readFileSync(new URL(`../${file}`, import.meta.url), 'utf8'); } catch { continue; }
    assert.doesNotMatch(source, /ASSISTANT_PREVIEW/, file);
  }
  assert.doesNotMatch(readFileSync(new URL('../deploy/deploy.sh', import.meta.url), 'utf8'), /ASSISTANT_MODE/, 'no mode setting any more');
});
