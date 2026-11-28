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
