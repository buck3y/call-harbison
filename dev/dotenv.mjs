// The local preview reads ./.env (the file .env.example describes) before anything else is loaded: dev.mjs imports
// this module first, so the settings reach every module that reads the environment as it is imported.
//   ENV_FILE=<path>  read that file instead
//   ENV_FILE=none    read none
// A variable already set in the terminal wins over the file. Only dev.mjs imports this: the server, the build and the
// tests never read a .env file (lib/env-file.js says why).
import { fileURLToPath } from 'node:url';
import { loadEnvFile } from '../lib/env-file.js';

const chosen = String(process.env.ENV_FILE || '').trim();
/** The file that was read ('' when none was asked for). */
export const envFile = chosen === 'none' ? '' : chosen || fileURLToPath(new URL('../.env', import.meta.url));
/** The names of the settings taken from it (never their values). */
export const envFileNames = envFile ? loadEnvFile(envFile) : [];
