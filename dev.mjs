// Local preview: builds the site, serves ./dist with clean URLs, and runs the same API routes as server.mjs. Run: npm run dev
// The chat window ("Ask a question") is always there in the preview (ASSISTANT_PREVIEW=1, set below; ASSISTANT=off
// still removes it). With no AI provider set it says so and cannot answer; with one, a model writes the replies
// (docs/ASSISTANT.md, "Plugging in a model"). MCP_TOKEN=… switches /api/mcp on.
// Leads and HQ use the site's own database in ./.data/db, the same kind the server keeps: HQ shows what was really
// recorded there and nothing else. To sign in to /hq, set HQ_PASSWORD (12 characters or more) in .env.
// Settings: a file named .env in this folder (see .env.example) is read first; what the terminal sets wins over it.
// dev/dotenv.mjs must stay the FIRST import: modules imported after it read the environment as they load.
import { envFileNames } from './dev/dotenv.mjs';
import { createServer } from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { extname, join, resolve, sep } from 'node:path';
import { execSync } from 'node:child_process';
import handler from './api/leads.js';
import hqHandler, { noteHqSetup } from './api/hq.js';
import intakeHandler from './api/intake.js';
import trackHandler from './api/track.js';
import mcpHandler from './api/mcp.js';
import assistantHandler, { assistantStatus } from './api/assistant.js';
import { dropIgnoredSettings, startupNotes } from './server.mjs';
import { family } from './src/family.mjs';
import { flushAnalytics } from './lib/analytics-store.js';
import { closeLocalDatabase, databaseMode, openLocalDatabase, useDatabase } from './lib/local-database.js';

// The preview always shows the chat window, so the owner can find it: with no provider set it says that no model is
// connected. Only this file sets ASSISTANT_PREVIEW; the build below inherits it. Never server.mjs, never deploy.sh.
if (!process.env.ASSISTANT_PREVIEW) process.env.ASSISTANT_PREVIEW = '1';
// Which settings came from .env: their names, never their values.
if (envFileNames.length) console.log(`Settings from .env: ${envFileNames.join(', ')}`);

const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || '127.0.0.1';

// There was a `--mock` mode that filled HQ with sample leads behind the password "demo". It is gone: HQ has one
// source, the database.
if (process.argv.includes('--mock')) console.log('The sample-data mode was removed: HQ shows the real database in ./.data/db. Set HQ_PASSWORD (12 characters or more) in .env to sign in.');
// Settings the site ignores (a hosted database, the tests' switches) go first, before the database is chosen.
dropIgnoredSettings(process.env, console.warn);
if (databaseMode(process.env) === 'local') {
  // The same database the server uses, in ./.data/db unless STATE_DIRECTORY or DATABASE_DIR says otherwise.
  const db = await openLocalDatabase({ env: process.env });
  useDatabase(process.env);
  console.log(`Database: ${db.dir}`);
  const stop = async () => { flushAnalytics(); await closeLocalDatabase().catch(() => {}); process.exit(0); };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}

// The same notes the server prints at start: what is switched off, and which setting would switch it on.
if (/HQ_PASSWORD/.test(noteHqSetup(process.env, console.warn) || '')) console.warn('[hq] In this preview the settings file is .env in the project folder (copy .env.example): add HQ_PASSWORD=<12 characters or more>, then start the preview again.');
for (const note of startupNotes(process.env)) console.warn(`[setup] ${note}`);

execSync('node build.mjs', { stdio: 'inherit' });

const DIST_ROOT = resolve('dist');
// The routes server.mjs runs. Keep the two lists the same: a route missing here works on the server and not in the preview.
const API = { '/api/leads': handler, '/api/hq': hqHandler, '/api/intake': intakeHandler, '/api/track': trackHandler, '/api/mcp': mcpHandler, '/api/assistant': assistantHandler };
// Whether "Ask a question" is on, and whether a model can answer.
const assistantLine = assistantStatus({ env: process.env, dist: DIST_ROOT });
if (assistantLine) console.log(assistantLine);
const types = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.xml': 'application/xml', '.txt': 'text/plain; charset=utf-8',
  '.woff2': 'font/woff2', '.jpg': 'image/jpeg', '.ico': 'image/x-icon', '.webmanifest': 'application/manifest+json',
};

async function findFile(pathname) {
  let decoded;
  try { decoded = decodeURIComponent(pathname); } catch { return null; }
  const base = resolve(DIST_ROOT, `.${decoded}`).replace(/[\\/]+$/, '');
  if (base !== DIST_ROOT && !base.startsWith(`${DIST_ROOT}${sep}`)) return null;
  for (const candidate of [base, `${base}.html`, join(base, 'index.html')]) {
    try {
      if ((await stat(candidate)).isFile()) return candidate;
    } catch {}
  }
  return null;
}

createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);

  if (url.pathname === '/csp-report') {
    req.url = '/api/track?csp=1';
    res.status = (c) => ((res.statusCode = c), res);
    res.json = (b) => (res.setHeader('Content-Type', 'application/json'), res.end(JSON.stringify(b)));
    return trackHandler(req, res);
  }

  if (Object.hasOwn(API, url.pathname)) {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    req.body = raw;
    res.status = (c) => ((res.statusCode = c), res);
    res.json = (b) => (res.setHeader('Content-Type', 'application/json'), res.end(JSON.stringify(b)));
    return API[url.pathname](req, res);
  }
  // Like server.mjs: nothing under a name that starts with a dot is served (the assistant's answers live in dist/.assistant).
  if (url.pathname.split('/').some((part) => part.startsWith('.') && part !== '.well-known')) {
    res.statusCode = 404;
    return res.end('Not found');
  }

  // Mirror vercel.json redirects locally.
  if (url.pathname === '/family' || url.pathname === family.oldPath) {
    res.writeHead(url.pathname === '/family' ? 307 : 308, { Location: `${family.path}${url.search}` });
    return res.end();
  }
  if (url.pathname === '/contact-us' || url.pathname === '/get-in-touch') {
    res.writeHead(308, { Location: `/contact${url.search}` });
    return res.end();
  }

  const file = (await findFile(url.pathname)) || 'dist/404.html';
  res.statusCode = file === 'dist/404.html' && url.pathname !== '/404' ? 404 : 200;
  res.setHeader('Content-Type', types[extname(file)] || 'application/octet-stream');
  let body;
  try { body = await readFile(file); } catch { res.statusCode = 503; return res.end('Rebuilding. Reload in a moment.'); } // ./dist is being swapped
  res.end(body);
}).listen(PORT, HOST, () => console.log(`Preview: http://localhost:${PORT}`));
