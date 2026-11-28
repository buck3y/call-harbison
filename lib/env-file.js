// A settings file in the format .env.example describes (the same one systemd reads as an EnvironmentFile): one
// KEY=value per line, "#" comment lines, optional double or single quotes around a value. No variable expansion and
// no values over several lines.
//
// Who reads one: only the local preview (dev.mjs, through dev/dotenv.mjs) and scripts run by hand that are given
// --env-file. Never the server (systemd hands it its settings), never the build, never a test: a developer's own
// .env must not change what those do. Values are never printed or logged; the names may be.
import { readFileSync } from 'node:fs';

/** The settings in the text: a Map of name to value, the last one winning. Lines that are not KEY=value are skipped. */
export function parseEnvFile(text) {
  const out = new Map();
  for (const raw of String(text ?? '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const m = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (!m) continue;
    let value = m[2].trim();
    const quoted = /^(["'])([\s\S]*)\1$/.exec(value);
    if (quoted) value = quoted[2];
    out.set(m[1], value);
  }
  return out;
}

/**
 * Reads the file into `env`. A variable that already has a value there is left alone (what the terminal says wins),
 * and an empty value in the file sets nothing. Returns the names it set, never a value. A file that does not exist
 * sets nothing; any other read error is thrown.
 */
export function loadEnvFile(file, env = process.env) {
  let text;
  try { text = readFileSync(file, 'utf8'); } catch (err) {
    if (err && err.code === 'ENOENT') return [];
    throw err;
  }
  const names = [];
  for (const [name, value] of parseEnvFile(text)) {
    if (value === '' || (env[name] !== undefined && env[name] !== '')) continue;
    env[name] = value;
    names.push(name);
  }
  return names;
}
