// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Runs the walk tracker on plain Node.js (22.5+) with its built-in SQLite,
// no Cloudflare needed. The same code (src/index.js) runs on Cloudflare
// Workers; here a small adapter gives it the same database interface as D1.
//
// It also serves the pages from ../site, so one process is the whole app:
//   ADMIN_TOKEN=secret node node-server.js    ->  http://localhost:8787
//
// Settings (environment variables):
//   ADMIN_TOKEN       required: password for the control panel
//   PORT              default 8787
//   DB_PATH           default ./walks.sqlite
//   PUBLIC_DELAY_MIN  default 0
//   HIDE_ZONES        default []  e.g. [{"lat":21.3,"lon":-157.85,"r":300}]
//   NTFY_URL          default https://ntfy.sh/  (sends the "still walking?" reminder)
//   PHOTON_URL        default https://photon.komoot.io/reverse  (finds city and state)
//   CHECK_SECONDS     default 300: how often to check for standing still and new places
//   SITE_DIR          default ../site  (set to "" to serve only the API)

import http from 'node:http';
import { readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { dirname, extname, join, normalize, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import worker from './src/index.js';

const here = dirname(fileURLToPath(import.meta.url));

// ---------- D1-compatible wrapper around node:sqlite ----------
class Statement {
  constructor(db, sql, params = []) { this.db = db; this.sql = sql; this.params = params; }
  bind(...params) { return new Statement(this.db, this.sql, params); }
  stmt() { return this.db.prepare(this.sql); }
  async first() { return this.stmt().get(...this.params) ?? null; }
  async all() { return { results: this.stmt().all(...this.params), success: true }; }
  async run() { const r = this.stmt().run(...this.params); return { success: true, meta: { changes: r.changes, last_row_id: Number(r.lastInsertRowid) } }; }
}

class Database {
  constructor(path) {
    this.db = new DatabaseSync(path);
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
  }
  prepare(sql) { return new Statement(this.db, sql); }
  exec(sql) { this.db.exec(sql); }
  // Like D1: all statements in one transaction; any failure rolls back all of them.
  async batch(statements) {
    this.db.exec('BEGIN');
    try {
      const out = statements.map((s) => ({ results: s.stmt().all(...s.params), success: true }));
      this.db.exec('COMMIT');
      return out;
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }
}

// ---------- setup ----------
const env = {
  ADMIN_TOKEN: process.env.ADMIN_TOKEN || '',
  PUBLIC_DELAY_MIN: process.env.PUBLIC_DELAY_MIN || '0',
  HIDE_ZONES: process.env.HIDE_ZONES || '[]',
  NTFY_URL: process.env.NTFY_URL || '',
  PHOTON_URL: process.env.PHOTON_URL || '',
  DB: new Database(resolve(process.env.DB_PATH || join(here, 'walks.sqlite'))),
};
if (!env.ADMIN_TOKEN) {
  console.error('Set ADMIN_TOKEN first, e.g.  $env:ADMIN_TOKEN = "a-long-secret"');
  process.exit(1);
}
env.DB.exec(readFileSync(join(here, 'schema.sql'), 'utf8'));
try { env.DB.exec('ALTER TABLE walks ADD COLUMN places TEXT'); } catch { /* already there */ }

const siteDir = process.env.SITE_DIR === '' ? null : resolve(process.env.SITE_DIR || join(here, '..', 'site'));
const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg',
  '.woff2': 'font/woff2', '.ico': 'image/x-icon', '.txt': 'text/plain; charset=utf-8',
};

async function serveFile(pathname, res) {
  if (!siteDir) return false;
  let rel = decodeURIComponent(pathname);
  if (rel.endsWith('/')) rel += 'index.html';
  const file = normalize(join(siteDir, rel));
  if (file !== siteDir && !file.startsWith(siteDir + sep)) return false; // no ../ escapes
  try {
    const data = await readFile(file);
    res.writeHead(200, { 'content-type': TYPES[extname(file).toLowerCase()] || 'application/octet-stream' });
    res.end(data);
    return true;
  } catch { return false; }
}

setInterval(() => worker.scheduled({}, env).catch(console.error), (Number(process.env.CHECK_SECONDS) || 300) * 1000);

const port = Number(process.env.PORT) || 8787;
http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    if (!url.pathname.startsWith('/api/') && req.method === 'GET') {
      if (await serveFile(url.pathname, res)) return;
      res.writeHead(404, { 'content-type': 'text/plain' });
      return res.end('not found');
    }
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const headers = new Headers();
    for (const [k, v] of Object.entries(req.headers)) if (typeof v === 'string') headers.set(k, v);
    const request = new Request(url, {
      method: req.method,
      headers,
      body: ['GET', 'HEAD'].includes(req.method) || !chunks.length ? undefined : Buffer.concat(chunks),
    });
    const response = await worker.fetch(request, env);
    res.writeHead(response.status, Object.fromEntries(response.headers));
    res.end(Buffer.from(await response.arrayBuffer()));
  } catch (e) {
    console.error(e);
    res.writeHead(500, { 'content-type': 'application/json' });
    res.end('{"error":"server error"}');
  }
}).listen(port, () => {
  console.log(`Walk tracker on http://localhost:${port}  (database: ${process.env.DB_PATH || 'walks.sqlite'})`);
});
