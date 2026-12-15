// Container entrypoint for Kingdoms of Avarice.
//
// Written in Node rather than shell because the runtime image (distroless) has
// no shell. It:
//   1. Ensures the DB directory exists, then drops from root to uid/gid 1000.
//   2. Ensures a JWT secret is available.
//   3. Applies the schema (+ first-admin bootstrap on a fresh DB).
//   4. Imports game content ONLY on a brand-new database.
//   5. Starts the server in this process, so it stays PID 1 and receives
//      SIGTERM/SIGINT directly for a graceful shutdown.

import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { accessSync, constants, existsSync, lchownSync, mkdirSync, readdirSync } from 'node:fs';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const APP_DIR = dirname(fileURLToPath(import.meta.url));
const APP_UID = 1000;
const APP_GID = 1000;

const log = (msg) => console.log(`[entrypoint] ${msg}`);
const fail = (msg) => {
  console.error(`[entrypoint] ERROR: ${msg}`);
  process.exit(1);
};

// Same resolution as the server: a relative TURSO_PATH is anchored to the app root.
const configured = process.env.TURSO_PATH || '/data/data.db';
const DB_PATH = isAbsolute(configured) ? configured : join(APP_DIR, configured);
const DB_DIR = dirname(DB_PATH);
mkdirSync(DB_DIR, { recursive: true });

// Root is used only to hand the database to the unprivileged app user: volumes
// from older images, and restored backups, can be owned by root. Everything
// after this block runs as uid 1000. Starting the container with `--user` skips
// it. Only the directory and the DB files are touched (never recursive, in case
// TURSO_PATH points somewhere shared), and lchown never follows symlinks.
if (process.getuid() === 0) {
  const dbName = basename(DB_PATH);
  const targets = [
    DB_DIR,
    ...readdirSync(DB_DIR)
      .filter((f) => f === dbName || f.startsWith(`${dbName}-`))
      .map((f) => join(DB_DIR, f)),
  ];
  for (const target of targets) {
    try {
      lchownSync(target, APP_UID, APP_GID);
    } catch (err) {
      log(`WARNING: could not change ownership of ${target}: ${err.message}`);
    }
  }
  // Order matters: supplementary groups and gid must change while still root.
  process.setgroups([APP_GID]);
  process.setgid(APP_GID);
  process.setuid(APP_UID);
  process.env.HOME = '/tmp';
}

try {
  accessSync(DB_DIR, constants.W_OK);
  if (existsSync(DB_PATH)) accessSync(DB_PATH, constants.W_OK);
} catch {
  fail(`${DB_PATH} is not writable by uid ${process.getuid()}. Fix the ownership of the mounted volume.`);
}

// Zero-config friendliness: if no JWT secret is provided, generate an ephemeral
// one so login works out of the box. Set JWT_SECRET yourself (compose / -e) so
// sessions survive restarts on a persistent deployment.
if (!process.env.JWT_SECRET) {
  process.env.JWT_SECRET = randomBytes(48).toString('hex');
  log('JWT_SECRET not set - generated an ephemeral one (set JWT_SECRET to keep logins across restarts).');
}

// Import content only when the database file did not exist at startup. On a
// persistent volume this means content is loaded once, on first boot, and is
// never re-imported over admin edits on later restarts.
const fresh = !existsSync(DB_PATH);

const run = (script) => {
  const result = spawnSync(process.execPath, [join(APP_DIR, script)], { stdio: 'inherit' });
  if (result.status !== 0) fail(`${script} exited with ${result.status ?? result.signal}`);
};

log('Applying schema + infrastructure (first-admin bootstrap runs on a fresh DB)...');
run('packages/server/dist/db/migrate.js');

if (fresh) {
  log('Fresh database - importing game content...');
  run('packages/server/dist/db/data-import.js');
} else {
  log(`Existing database at ${DB_PATH} - skipping content import (preserving your data).`);
}

log(`Starting Kingdoms of Avarice on port ${process.env.PORT || 3001}...`);
await import('./packages/server/dist/index.js');
