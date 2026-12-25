// SPDX-License-Identifier: AGPL-3.0-or-later
// Moop walk tracker API. Runs on Cloudflare Workers + D1, or on plain
// Node.js + SQLite via node-server.js. Only standard web APIs are used here.
//
// Public:
//   GET  /api/live                      -> { walk: <id> | null }
//   GET  /api/walks                     -> list of public walks
//   GET  /api/walks/:id                 -> one walk with people and events
//   GET  /api/walks/:id/points?since=t  -> GPS points after time t
// Phone (OwnTracks or Overland app):
//   POST /api/ingest?token=...          -> stores points for the active walk
// Phone (one-tap iPhone Shortcut; the leader's phone token only; answers in plain text):
//   GET  /api/phone/status?token=...    -> READY, or WALKING with the time and distance so far
//   POST /api/phone/start?token=...     -> starts a walk named after today's date, visible only to you until it ends
//   POST /api/phone/end?token=...       -> ends the current walk; one started by this phone becomes public
// Admin (Authorization: Bearer ADMIN_TOKEN):
//   GET    /api/admin/walks, /api/admin/walks/:id, /api/admin/walks/:id/points
//   POST   /api/admin/walks                    {title, notes, visibility, status}
//   PATCH  /api/admin/walks/:id                {title, notes, visibility, started_at, ended_at, metrics}
//   DELETE /api/admin/walks/:id
//   POST   /api/admin/walks/:id/start | end | resume | recompute
//   GET/POST /api/admin/reminder  {on, shortcut}   POST /api/admin/reminder/test
//   POST   /api/admin/walks/:id/events         {title, notes, kind, ts, lat, lon}
//   DELETE /api/admin/events/:eventId
//   POST   /api/admin/walks/:id/participants   {name | person_id, ts, lat, lon, notes}
//   POST   /api/admin/participants/:pid/leave  {ts, lat, lon}
//   DELETE /api/admin/participants/:pid
//   GET    /api/admin/people
//   POST   /api/admin/people                   {name, owner, tracker}

const MAX_ACC = 50;     // ignore GPS fixes worse than this many metres
const MIN_STEP = 10;    // ignore movement smaller than this (GPS jitter)
const MAX_SPEED = 12;   // m/s; faster jumps are treated as GPS glitches
const MAX_GAP = 300;    // s; longer gaps count as a pause, not moving time
const LOOP_RADIUS = 150;

const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, POST, PATCH, DELETE, OPTIONS',
  'access-control-allow-headers': 'authorization, content-type',
  'access-control-max-age': '86400',
};

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

const json = (data, status = 200, extra = {}) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', ...CORS, ...extra },
  });

export default {
  // Cloudflare runs this on the schedule in wrangler.toml; node-server.js uses a timer.
  async scheduled(event, env) {
    for (const job of [checkStill, findPlaces]) {
      try { await job(env); } catch (e) { console.error(job.name, e); }
    }
  },
  async fetch(req, env) {
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
    try {
      return await route(req, env);
    } catch (e) {
      if (e instanceof HttpError) return json({ error: e.message }, e.status);
      console.error(e);
      return json({ error: 'server error' }, 500);
    }
  },
};

async function route(req, env) {
  const url = new URL(req.url);
  const p = url.pathname.split('/').filter(Boolean);
  const m = req.method;
  if (p[0] !== 'api') throw new HttpError(404, 'not found');
  const [, a, b, c] = p;

  if (a === 'ingest' && (m === 'POST' || (m === 'GET' && url.searchParams.has('lat')))) return ingest(req, env, url);
  if (a === 'live' && m === 'GET') return live(env);
  if (a === 'phone' && b && !c) return phone(req, env, url, b, m);
  if (a === 'walks' && m === 'GET') {
    if (!b) return json(await listWalks(env, false), 200, { 'cache-control': 'public, max-age=10' });
    if (!c) return json(await walkDetail(env, b, false));
    if (c === 'points') return json(await walkPoints(env, b, url, false));
  }
  if (a === 'admin') {
    requireAdmin(req, env);
    return admin(req, env, url, p.slice(2), m);
  }
  throw new HttpError(404, 'not found');
}

// ---------- helpers ----------

const now = () => Date.now();

function hav(aLat, aLon, bLat, bLon) {
  const R = 6371000, r = Math.PI / 180;
  const dLat = (bLat - aLat) * r, dLon = (bLon - aLon) * r;
  const s = Math.sin(dLat / 2) ** 2 + Math.cos(aLat * r) * Math.cos(bLat * r) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(s)));
}

function randomSlug() {
  const abc = 'abcdefghijkmnpqrstuvwxyz23456789'; // 32 chars: no bias from % on a byte
  return [...crypto.getRandomValues(new Uint8Array(8))].map((x) => abc[x % 32]).join('');
}

function randomToken() {
  return [...crypto.getRandomValues(new Uint8Array(24))].map((x) => x.toString(16).padStart(2, '0')).join('');
}

function bearer(req) {
  const h = req.headers.get('authorization') || '';
  return h.toLowerCase().startsWith('bearer ') ? h.slice(7).trim() : null;
}

function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}

function requireAdmin(req, env) {
  if (!env.ADMIN_TOKEN) throw new HttpError(500, 'ADMIN_TOKEN is not set on the server');
  if (!safeEqual(bearer(req) || '', env.ADMIN_TOKEN)) throw new HttpError(401, 'wrong admin token');
}

const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);

// Overland sends e.g. "2026-12-12T08:00:00-1000"; add the colon some parsers need.
function parseTime(t) {
  if (typeof t === 'number') return t > 1e12 ? t : t * 1000;
  if (typeof t !== 'string') return null;
  const ms = Date.parse(t.replace(/([+-]\d\d)(\d\d)$/, '$1:$2'));
  return Number.isFinite(ms) ? ms : null;
}

function parseZones(s) {
  try {
    const z = JSON.parse(s || '[]');
    return Array.isArray(z) ? z.filter((x) => num(x.lat) != null && num(x.lon) != null && num(x.r) != null) : [];
  } catch { return []; }
}

async function body(req) {
  try { return (await req.json()) || {}; } catch { throw new HttpError(400, 'body must be JSON'); }
}

const str = (v, max = 5000) => (typeof v === 'string' ? v.trim().slice(0, max) : null);

// Distance/moving-time accumulator shared by live ingest and recompute.
function step(st, q) {
  if (q.acc != null && q.acc > MAX_ACC) return;
  if (st.ts == null) { Object.assign(st, { lat: q.lat, lon: q.lon, ts: q.ts }); st.first = st.first || q; return; }
  const dt = (q.ts - st.ts) / 1000;
  if (dt <= 0) return;
  const d = hav(st.lat, st.lon, q.lat, q.lon);
  if (d < MIN_STEP) return;
  if (d / dt > MAX_SPEED) return;
  st.dist += d;
  if (dt <= MAX_GAP) st.moving += dt;
  Object.assign(st, { lat: q.lat, lon: q.lon, ts: q.ts });
}

async function ownerIds(env) {
  const { results } = await env.DB.prepare('SELECT id FROM people WHERE is_owner = 1').all();
  return results.map((r) => r.id);
}

async function activeWalk(env) {
  return env.DB.prepare("SELECT * FROM walks WHERE status = 'active' ORDER BY started_at DESC LIMIT 1").first();
}

async function walkBySlug(env, slug, isAdmin) {
  const w = await env.DB.prepare('SELECT * FROM walks WHERE slug = ?').bind(slug).first();
  if (!w || (!isAdmin && w.visibility === 'private')) throw new HttpError(404, 'walk not found');
  return w;
}

// What the public may see of an active walk: everything up to now minus the delay.
function cutoff(env, w, isAdmin) {
  if (isAdmin || w.status !== 'active') return Number.MAX_SAFE_INTEGER;
  return now() - (Number(env.PUBLIC_DELAY_MIN) || 0) * 60000;
}

function shapeWalk(w) {
  const start = w.start_lat != null ? [w.start_lat, w.start_lon] : null;
  const end = w.end_lat != null ? [w.end_lat, w.end_lon] : null;
  let metrics = {}, places = [];
  try { metrics = JSON.parse(w.metrics || '{}'); } catch {}
  try { places = JSON.parse(w.places || '[]'); } catch {}
  return {
    id: w.slug,
    title: w.title,
    notes: w.notes,
    status: w.status,
    visibility: w.visibility,
    started_at: w.started_at,
    ended_at: w.ended_at,
    start,
    end,
    loop: !!(start && end && w.status === 'ended' && hav(start[0], start[1], end[0], end[1]) < LOOP_RADIUS),
    distance_m: Math.round(w.distance_m),
    moving_s: Math.round(w.moving_s),
    metrics,
    places,
    people: w.people_count ?? undefined,
    events: w.event_count ?? undefined,
  };
}

// Location to use when an event or join has none: the leader's latest position.
function fallbackLoc(w, b) {
  const lat = num(b.lat), lon = num(b.lon);
  if (lat != null && lon != null) return [lat, lon];
  if (w.last_lat != null) return [w.last_lat, w.last_lon];
  return [null, null];
}

// ---------- public ----------

async function live(env) {
  const w = await env.DB.prepare(
    "SELECT slug, title FROM walks WHERE status = 'active' AND visibility = 'public' ORDER BY started_at DESC LIMIT 1"
  ).first();
  return json({ walk: w ? w.slug : null, title: w ? w.title : null }, 200, { 'cache-control': 'public, max-age=10' });
}

async function listWalks(env, isAdmin) {
  const where = isAdmin ? '' : "WHERE w.visibility = 'public'";
  const { results } = await env.DB.prepare(`
    SELECT w.*,
      (SELECT COUNT(DISTINCT person_id) FROM participants WHERE walk_id = w.id) AS people_count,
      (SELECT COUNT(*) FROM events WHERE walk_id = w.id) AS event_count
    FROM walks w ${where}
    ORDER BY CASE w.status WHEN 'active' THEN 0 WHEN 'planned' THEN 1 ELSE 2 END,
             COALESCE(w.started_at, w.created_at) DESC`).all();
  return { walks: results.map(shapeWalk) };
}

async function walkDetail(env, slug, isAdmin) {
  const w = await walkBySlug(env, slug, isAdmin);
  const cut = cutoff(env, w, isAdmin);
  const [ev, pa] = await env.DB.batch([
    env.DB.prepare('SELECT * FROM events WHERE walk_id = ? AND ts <= ? ORDER BY ts').bind(w.id, cut),
    env.DB.prepare(`SELECT pa.*, pe.name, pe.is_owner, pe.token IS NOT NULL AS tracks
      FROM participants pa JOIN people pe ON pe.id = pa.person_id
      WHERE pa.walk_id = ? AND pa.joined_at <= ? ORDER BY pe.is_owner DESC, pa.joined_at`).bind(w.id, cut),
  ]);
  return {
    walk: shapeWalk(w),
    delay_min: isAdmin ? 0 : Number(env.PUBLIC_DELAY_MIN) || 0,
    events: ev.results.map((e) => ({
      id: e.id, ts: e.ts, loc: e.lat != null ? [e.lat, e.lon] : null, kind: e.kind, title: e.title, notes: e.notes,
    })),
    participants: pa.results.map((x) => ({
      id: x.id,
      person_id: x.person_id,
      name: x.name,
      leader: !!x.is_owner,
      tracks: !!x.tracks,
      joined_at: x.joined_at,
      joined: x.joined_lat != null ? [x.joined_lat, x.joined_lon] : null,
      left_at: x.left_at != null && x.left_at <= cut ? x.left_at : null,
      left: x.left_at != null && x.left_at <= cut && x.left_lat != null ? [x.left_lat, x.left_lon] : null,
      notes: x.notes,
    })),
  };
}

async function walkPoints(env, slug, url, isAdmin) {
  const w = await walkBySlug(env, slug, isAdmin);
  const since = Number(url.searchParams.get('since')) || 0;
  const LIMIT = 5000;
  const { results } = await env.DB.prepare(
    `SELECT person_id, ts, lat, lon FROM points
     WHERE walk_id = ? AND ts > ? AND ts <= ? AND (acc IS NULL OR acc <= ?)
     ORDER BY ts LIMIT ?`
  ).bind(w.id, since, cutoff(env, w, isAdmin), MAX_ACC, LIMIT + 1).all();
  const more = results.length > LIMIT;
  const pts = results.slice(0, LIMIT).map((r) => [r.person_id, r.ts, +r.lat.toFixed(6), +r.lon.toFixed(6)]);
  return { points: pts, more };
}

// ---------- ingest (Traccar Client, OwnTracks and Overland phone apps) ----------
//
// Traccar Client posts one form per location (OsmAnd protocol):
//   id=<device identifier>&lat=..&lon=..&timestamp=<unix seconds>&accuracy=..&altitude=..&speed=<knots>&batt=..
//   Any 2xx answer counts as delivered. The device identifier can hold the token.
//   Older clients send the same fields as a GET query string.
// OwnTracks (HTTP mode) posts one object per request:
//   {"_type":"location","lat":..,"lon":..,"tst":<unix seconds>,"acc":..,"alt":..,"vel":<km/h>}
//   It wants a JSON array back ([]); other _type values (waypoints, status...) are acknowledged and ignored.
// Overland posts batches: {"locations":[<GeoJSON Point Feature>, ...]} and wants {"result":"ok"}.
// The token can be in the URL (?token=), a Bearer header, or HTTP Basic auth (as the password).

function ingestToken(req, url) {
  const h = req.headers.get('authorization') || '';
  if (h.toLowerCase().startsWith('basic ')) {
    try {
      const [user, ...rest] = atob(h.slice(6).trim()).split(':');
      const pass = rest.join(':');
      return pass || user || null;
    } catch { return null; }
  }
  return bearer(req) || url.searchParams.get('token');
}

// Each phone format -> plain points { lat, lon, ts, alt, acc, speed (m/s) }, or null if not a location.
function fromOverland(f) {
  const g = f && f.geometry, pr = (f && f.properties) || {};
  if (!g || g.type !== 'Point' || !Array.isArray(g.coordinates)) return null;
  return { lon: num(g.coordinates[0]), lat: num(g.coordinates[1]), ts: parseTime(pr.timestamp),
    alt: num(pr.altitude), acc: num(pr.horizontal_accuracy), speed: num(pr.speed) };
}
const numStr = (v) => (v == null || v === '' ? null : num(Number(v)));
function fromTraccar(p) {
  const t = p.get('timestamp');
  const knots = numStr(p.get('speed'));
  return { lat: numStr(p.get('lat')), lon: numStr(p.get('lon')),
    ts: t && /^\d+(\.\d+)?$/.test(t) ? parseTime(Number(t)) : parseTime(t),
    alt: numStr(p.get('altitude')), acc: numStr(p.get('accuracy')),
    speed: knots != null && knots >= 0 ? knots / 1.94384 : null };
}
function fromOwnTracks(o) {
  if (!o || o._type !== 'location') return null;
  const vel = num(o.vel);
  return { lat: num(o.lat), lon: num(o.lon), ts: parseTime(o.tst), alt: num(o.alt), acc: num(o.acc),
    speed: vel != null && vel >= 0 ? vel / 3.6 : null };
}

async function ingest(req, env, url) {
  // Traccar sends a form (or a query string); the others send JSON.
  const ct = (req.headers.get('content-type') || '').toLowerCase();
  let form = null;
  if (ct.includes('application/x-www-form-urlencoded')) form = new URLSearchParams(await req.text());
  else if (req.method === 'GET') form = url.searchParams;

  const tok = ingestToken(req, url) || (form && form.get('id'));
  if (!tok) throw new HttpError(401, 'missing token');
  const person = await env.DB.prepare('SELECT * FROM people WHERE token = ?').bind(tok).first();
  if (!person) throw new HttpError(401, 'unknown token');

  const b = form ? null : await body(req);
  let format = 'overland', feats = [];
  if (form) { format = 'traccar'; feats = [fromTraccar(form)]; }
  else if (b && Array.isArray(b.locations)) feats = b.locations.map(fromOverland);
  else if (Array.isArray(b)) { format = 'owntracks'; feats = b.filter((o) => o && o._type === 'location').map(fromOwnTracks); }
  else if (b && typeof b._type === 'string') { format = 'owntracks'; feats = b._type === 'location' ? [fromOwnTracks(b)] : []; }

  // Each app only drops points from its queue when it gets the answer it expects.
  // The extra Overland fields are ignored by the app and are there for troubleshooting.
  const skipped = {};
  const skip = (why) => { skipped[why] = (skipped[why] || 0) + 1; };
  const ok = (stored, note) => format === 'owntracks'
    ? json([], 200, { 'x-walk-stored': String(stored), ...(note ? { 'x-walk-note': note } : {}) })
    : json({ result: 'ok', received: feats.length, stored, skipped, ...(note ? { note } : {}) });
  const walk = await activeWalk(env);
  if (!feats.length) return ok(0);
  if (!walk) return ok(0, 'no active walk'); // tracking "off": nothing is stored

  if (!person.is_owner) {
    const open = await env.DB.prepare(
      'SELECT id FROM participants WHERE walk_id = ? AND person_id = ? AND left_at IS NULL'
    ).bind(walk.id, person.id).first();
    if (!open) return ok(0, 'this walker is not on the active walk');
  }

  const zones = parseZones(env.HIDE_ZONES);
  const pts = [];
  for (const f of feats) {
    if (!f) { skip('not a point'); continue; }
    const { lat, lon, ts } = f;
    if (lat == null || lon == null || Math.abs(lat) > 90 || Math.abs(lon) > 180) { skip('bad position'); continue; }
    if (!ts) { skip('bad timestamp'); continue; }
    if (ts < walk.started_at) { skip('before walk start'); continue; }
    if (ts > now() + 120000) { skip('in the future'); continue; }
    if (zones.some((z) => hav(lat, lon, z.lat, z.lon) < z.r)) { skip('hidden zone'); continue; }
    pts.push({ ts, lat, lon, alt: f.alt, acc: f.acc, speed: f.speed });
  }
  if (!pts.length) return ok(0);
  pts.sort((x, y) => x.ts - y.ts);

  const stmts = pts.map((q) =>
    env.DB.prepare(
      'INSERT OR IGNORE INTO points (walk_id, person_id, ts, lat, lon, alt, acc, speed) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
    ).bind(walk.id, person.id, q.ts, q.lat, q.lon, q.alt, q.acc, q.speed)
  );

  if (person.is_owner) {
    const st = { lat: walk.last_lat, lon: walk.last_lon, ts: walk.last_ts, dist: walk.distance_m, moving: walk.moving_s };
    for (const q of pts) if (st.ts == null || q.ts > st.ts) step(st, q);
    const first = st.first || null;
    stmts.push(env.DB.prepare(
      `UPDATE walks SET last_lat = ?, last_lon = ?, last_ts = ?, distance_m = ?, moving_s = ?,
         start_lat = COALESCE(start_lat, ?), start_lon = COALESCE(start_lon, ?), updated_at = ?
       WHERE id = ?`
    ).bind(st.lat, st.lon, st.ts, st.dist, Math.round(st.moving), first && first.lat, first && first.lon, now(), walk.id));
    // The leader's own join point is wherever the first fix lands.
    if (first) stmts.push(env.DB.prepare(
      'UPDATE participants SET joined_lat = ?, joined_lon = ? WHERE walk_id = ? AND person_id = ? AND joined_lat IS NULL'
    ).bind(first.lat, first.lon, walk.id, person.id));
  }
  await env.DB.batch(stmts);
  return ok(pts.length);
}

// ---------- one-tap start and end from the leader's phone ----------

const text = (s, status = 200) =>
  new Response(s, { status, headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store', ...CORS } });

// "Walk, Dec 24" in the phone's own time zone (Cloudflare estimates it from the connection).
function dateTitle(req) {
  const opts = { month: 'short', day: 'numeric' };
  const zone = req.cf && req.cf.timezone;
  try { return 'Walk, ' + new Intl.DateTimeFormat('en-US', zone ? { ...opts, timeZone: zone } : opts).format(new Date()); }
  catch { return 'Walk, ' + new Intl.DateTimeFormat('en-US', opts).format(new Date()); }
}

// "52 min, 2.31 miles"
function progress(ms, metres) {
  const min = Math.max(0, Math.floor(ms / 60000));
  const time = min < 60 ? `${min} min` : `${Math.floor(min / 60)} hr ${min % 60} min`;
  return `${time}, ${(metres / 1609.344).toFixed(2)} miles`;
}

// Shows whether the phone's positions are arriving.
function gpsNote(w) {
  if (w.last_ts == null) return 'No GPS received yet';
  const min = Math.floor((now() - w.last_ts) / 60000);
  return min < 1 ? 'Last movement: just now' : `Last movement: ${min} min ago`;
}

async function phone(req, env, url, action, m) {
  const tok = bearer(req) || url.searchParams.get('token');
  const person = tok && (await env.DB.prepare('SELECT * FROM people WHERE token = ? AND is_owner = 1').bind(tok).first());
  if (!person) return text('This phone is not allowed to start walks. Check the address in the shortcut.', 401);

  const w = await activeWalk(env);
  if (action === 'status' && m === 'GET') {
    // The shortcut looks for the word WALKING and shows the whole answer.
    return text(w ? `WALKING\n${progress(now() - w.started_at, w.distance_m)}\n${gpsNote(w)}` : 'READY');
  }
  // Changes need POST, so a link preview or a stray visit can't start or end a walk.
  if (action !== 'start' && action !== 'end') throw new HttpError(404, 'not found');
  if (m !== 'POST') return text('In the shortcut, set Method to POST for this address.', 405);

  if (action === 'start') {
    if (w) return text(`Already recording: ${w.title}`);
    const made = await createWalk(env, { title: dateTitle(req), visibility: 'private' });
    await putSetting(env, 'publish', { walk: made.id });
    return text(`Walk started: ${made.title}`);
  }
  if (!w) return text('No walk was running');
  const done = await endWalk(env, w.slug);
  const who = { public: 'Published on the walks page', unlisted: 'Visible to anyone with the link', private: 'Visible only to you' };
  return text(`Walk ended: ${progress(done.ended_at - done.started_at, done.distance_m)}\n${who[done.visibility]}`);
}

// ---------- "still walking?" reminder ----------
// Sent through ntfy (open source, ntfy.sh). The message never contains a name, place or token.

const STILL = { after: 30 * 60000, radius: 100, repeat: 60 * 60000, max: 3 };

async function getSetting(env, key) {
  const row = await env.DB.prepare('SELECT value FROM settings WHERE key = ?').bind(key).first();
  return row ? JSON.parse(row.value) : null;
}
const putSetting = (env, key, value) => (value == null
  ? env.DB.prepare('DELETE FROM settings WHERE key = ?').bind(key)
  : env.DB.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value').bind(key, JSON.stringify(value))).run();

const shapeReminder = (r) => ({ on: !!r, topic: r ? r.topic : null, shortcut: r ? r.shortcut : 'Walk' });

async function setReminder(env, b) {
  const old = await getSetting(env, 'reminder');
  if (b.on === false) { await putSetting(env, 'reminder', null); return shapeReminder(null); }
  const random = [...crypto.getRandomValues(new Uint8Array(12))].map((x) => x.toString(16).padStart(2, '0')).join('');
  const r = { topic: old ? old.topic : 'walk-' + random, shortcut: String(b.shortcut || (old && old.shortcut) || 'Walk').slice(0, 60) };
  await putSetting(env, 'reminder', r);
  return shapeReminder(r);
}

async function sendReminder(env, r, title, message) {
  try {
    const res = await fetch(env.NTFY_URL || 'https://ntfy.sh/', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ topic: r.topic, title, message, priority: 4, click: 'shortcuts://run-shortcut?name=' + encodeURIComponent(r.shortcut) }),
    });
    if (!res.ok) console.error('reminder not sent', res.status, await res.text());
    return res.ok;
  } catch (e) { console.error('reminder not sent', e); return false; }
}

// True if the leader has stayed within STILL.radius for STILL.after.
async function isStill(env, w) {
  const since = now() - STILL.after;
  if (w.started_at > since) return false;
  const leader = '(SELECT id FROM people WHERE is_owner = 1)';
  const good = 'walk_id = ? AND person_id IN ' + leader + ' AND (acc IS NULL OR acc <= 65)';
  const before = await env.DB.prepare(`SELECT lat, lon FROM points WHERE ${good} AND ts <= ? ORDER BY ts DESC LIMIT 1`).bind(w.id, since).first();
  const { results } = await env.DB.prepare(`SELECT lat, lon FROM points WHERE ${good} AND ts > ? ORDER BY ts`).bind(w.id, since).all();
  if (!results.length) return true;  // phones send little or nothing while they stay put
  if (!before) return false;         // the first position came less than half an hour ago
  // One stray point is GPS noise; two are movement.
  return results.filter((p) => hav(before.lat, before.lon, p.lat, p.lon) > STILL.radius).length < 2;
}

async function checkStill(env) {
  const r = await getSetting(env, 'reminder');
  if (!r) return;
  const w = await activeWalk(env);
  let s = await getSetting(env, 'still');
  if (s && (!w || s.walk !== w.id)) { await putSetting(env, 'still', null); s = null; }
  if (!w) return;
  if (!(await isStill(env, w))) { if (s) await putSetting(env, 'still', null); return; }
  if (s && (s.count >= STILL.max || now() - s.ts < STILL.repeat)) return;
  // If sending fails nothing is saved, so the next run in 5 minutes tries again.
  if (await sendReminder(env, r, 'Still walking?', "You haven't moved for half an hour. Tap to end the walk.")) {
    await putSetting(env, 'still', { walk: w.id, ts: now(), count: (s ? s.count : 0) + 1 });
  }
}

// ---------- cities and states ----------
// Finished walks are looked up once with Photon (open source, OpenStreetMap data). It gets a few
// positions and nothing else. "Only me" walks are never looked up.

async function findPlaces(env) {
  let budget = 30; // lookups per run; Cloudflare's free plan allows 50 requests
  const { results: walks } = await env.DB.prepare(
    "SELECT id FROM walks WHERE status = 'ended' AND visibility != 'private' AND places IS NULL ORDER BY ended_at DESC LIMIT 5").all();
  for (const w of walks) {
    // One averaged position for each square of about 1 km the walk passed through.
    const { results } = await env.DB.prepare(
      `SELECT AVG(lat) AS lat, AVG(lon) AS lon FROM points
       WHERE walk_id = ? AND person_id IN (SELECT id FROM people WHERE is_owner = 1) AND (acc IS NULL OR acc <= 65)
       GROUP BY ROUND(lat, 2), ROUND(lon, 2) ORDER BY MIN(ts)`).bind(w.id).all();
    const max = 15, n = results.length;
    const spots = n <= max ? results : Array.from({ length: max }, (_, i) => results[Math.round(i * (n - 1) / (max - 1))]);
    if (spots.length > budget) return;
    budget -= spots.length;
    const places = [];
    for (const s of spots) {
      const p = await placeAt(env, s.lat, s.lon);
      if (p && !places.some((q) => q.city === p.city && q.state === p.state && q.country === p.country)) places.push(p);
    }
    await env.DB.prepare('UPDATE walks SET places = ? WHERE id = ? AND status = ?').bind(JSON.stringify(places), w.id, 'ended').run();
  }
}

// Throws if the service fails, so the walk stays unmarked and is tried again on the next run.
async function placeAt(env, lat, lon) {
  const res = await fetch(`${env.PHOTON_URL || 'https://photon.komoot.io/reverse'}?lat=${lat.toFixed(3)}&lon=${lon.toFixed(3)}&lang=en&radius=5`,
    { headers: { 'user-agent': 'walk-tracker/1.0' } });
  if (!res.ok) throw new Error('place lookup answered ' + res.status);
  const f = ((await res.json()).features || [])[0];
  if (!f) return null;
  const p = f.properties;
  // Some places aren't in a city: use the community's name. The county comes last and is labelled,
  // since all of Oahu is "Honolulu" county.
  const city = p.city || (p.type === 'city' ? p.name : null) || p.district || p.locality || (p.county ? p.county + ' County' : null);
  return city || p.state ? { city, state: p.state || null, country: p.country || null } : null;
}

// ---------- admin ----------

async function admin(req, env, url, p, m) {
  const [a, b, c] = p;

  if (a === 'walks') {
    if (!b && m === 'GET') return json(await listWalks(env, true));
    if (!b && m === 'POST') return json(await createWalk(env, await body(req)), 201);
    if (b && !c && m === 'GET') return json(await walkDetail(env, b, true));
    if (b && c === 'points' && m === 'GET') return json(await walkPoints(env, b, url, true));
    if (b && !c && m === 'PATCH') return json(await updateWalk(env, b, await body(req)));
    if (b && !c && m === 'DELETE') return json(await deleteWalk(env, b));
    if (b && m === 'POST') {
      if (c === 'start') return json(await startWalk(env, b));
      if (c === 'end') return json(await endWalk(env, b));
      if (c === 'resume') return json(await resumeWalk(env, b));
      if (c === 'recompute') return json(await recompute(env, await walkBySlug(env, b, true)));
      if (c === 'events') return json(await addEvent(env, b, await body(req)), 201);
      if (c === 'participants') return json(await joinWalk(env, b, await body(req)), 201);
    }
  }
  if (a === 'events' && b && m === 'DELETE') {
    await env.DB.prepare('DELETE FROM events WHERE id = ?').bind(Number(b)).run();
    return json({ ok: true });
  }
  if (a === 'participants' && b) {
    if (c === 'leave' && m === 'POST') return json(await leaveWalk(env, Number(b), await body(req)));
    if (!c && m === 'DELETE') {
      await env.DB.prepare('DELETE FROM participants WHERE id = ?').bind(Number(b)).run();
      return json({ ok: true });
    }
  }
  if (a === 'reminder') {
    if (!b && m === 'GET') return json(shapeReminder(await getSetting(env, 'reminder')));
    if (!b && m === 'POST') return json(await setReminder(env, await body(req)));
    if (b === 'test' && m === 'POST') {
      const r = await getSetting(env, 'reminder');
      if (!r) throw new HttpError(409, 'turn reminders on first');
      if (!(await sendReminder(env, r, 'Test: reminders work', 'Tap to open your shortcut.'))) throw new HttpError(502, 'the notification service is busy, try again in a minute');
      return json({ ok: true });
    }
  }
  if (a === 'people') {
    if (!b && m === 'GET') {
      const { results } = await env.DB.prepare('SELECT * FROM people ORDER BY is_owner DESC, name').all();
      return json({ people: results.map((x) => ({ id: x.id, name: x.name, owner: !!x.is_owner, token: x.token })) });
    }
    if (!b && m === 'POST') return json(await createPerson(env, await body(req)), 201);
  }
  throw new HttpError(404, 'not found');
}

async function createPerson(env, b) {
  const name = str(b.name, 100);
  if (!name) throw new HttpError(400, 'name is required');
  const token = b.tracker || b.owner ? randomToken() : null;
  const r = await env.DB.prepare('INSERT INTO people (name, token, is_owner, created_at) VALUES (?, ?, ?, ?) RETURNING *')
    .bind(name, token, b.owner ? 1 : 0, now()).first();
  return { id: r.id, name: r.name, owner: !!r.is_owner, token: r.token };
}

async function addOwnerToWalk(env, w, t) {
  for (const id of await ownerIds(env)) {
    await env.DB.prepare(
      'INSERT INTO participants (walk_id, person_id, joined_at, joined_lat, joined_lon) VALUES (?, ?, ?, ?, ?)'
    ).bind(w.id, id, t, w.last_lat, w.last_lon).run();
  }
}

async function createWalk(env, b) {
  const title = str(b.title, 200);
  if (!title) throw new HttpError(400, 'title is required');
  const status = b.status === 'planned' ? 'planned' : 'active';
  const visibility = ['public', 'unlisted', 'private'].includes(b.visibility) ? b.visibility : 'public';
  if (status === 'active' && (await activeWalk(env))) throw new HttpError(409, 'end the current walk first');
  const t = now();
  const w = await env.DB.prepare(
    `INSERT INTO walks (slug, title, notes, status, visibility, started_at, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?) RETURNING *`
  ).bind(randomSlug(), title, str(b.notes) || '', status, visibility, status === 'active' ? t : null, t, t).first();
  if (status === 'active') await addOwnerToWalk(env, w, t);
  return shapeWalk(w);
}

async function startWalk(env, slug) {
  const w = await walkBySlug(env, slug, true);
  if (w.status !== 'planned') throw new HttpError(409, 'only a planned walk can be started');
  if (await activeWalk(env)) throw new HttpError(409, 'end the current walk first');
  const t = now();
  await env.DB.prepare("UPDATE walks SET status = 'active', started_at = ?, updated_at = ? WHERE id = ?").bind(t, t, w.id).run();
  await addOwnerToWalk(env, w, t);
  return shapeWalk(await walkBySlug(env, slug, true));
}

async function endWalk(env, slug) {
  const w = await walkBySlug(env, slug, true);
  if (w.status !== 'active') throw new HttpError(409, 'walk is not active');
  const t = now();
  await env.DB.batch([
    env.DB.prepare(
      "UPDATE walks SET status = 'ended', ended_at = ?, end_lat = last_lat, end_lon = last_lon, updated_at = ? WHERE id = ?"
    ).bind(t, t, w.id),
    env.DB.prepare(
      'UPDATE participants SET left_at = ?, left_lat = ?, left_lon = ? WHERE walk_id = ? AND left_at IS NULL'
    ).bind(t, w.last_lat, w.last_lon, w.id),
  ]);
  const done = await recompute(env, await walkBySlug(env, slug, true));
  return (await publishEnded(env, done)) ? shapeWalk(await walkBySlug(env, slug, true)) : done;
}

// A walk started from the phone is private while it runs and public once it ends, unless its
// visibility was chosen in the control panel. One with no distance (a mistaken tap) stays private.
async function publishEnded(env, walk) {
  const p = await getSetting(env, 'publish');
  if (!p || p.walk !== walk.id) return false;
  await putSetting(env, 'publish', null);
  if (walk.visibility !== 'private' || !walk.distance_m) return false;
  await env.DB.prepare("UPDATE walks SET visibility = 'public', updated_at = ? WHERE slug = ?").bind(now(), walk.id).run();
  return true;
}

async function resumeWalk(env, slug) {
  const w = await walkBySlug(env, slug, true);
  if (w.status !== 'ended') throw new HttpError(409, 'walk has not ended');
  if (await activeWalk(env)) throw new HttpError(409, 'another walk is active');
  await env.DB.batch([
    env.DB.prepare(
      "UPDATE walks SET status = 'active', ended_at = NULL, end_lat = NULL, end_lon = NULL, places = NULL, updated_at = ? WHERE id = ?"
    ).bind(now(), w.id),
    // Reopen the stints that were closed by ending the walk.
    env.DB.prepare('UPDATE participants SET left_at = NULL, left_lat = NULL, left_lon = NULL WHERE walk_id = ? AND left_at = ?')
      .bind(w.id, w.ended_at),
  ]);
  // The gap before resuming isn't standing still: hold reminders for an hour or until movement.
  await putSetting(env, 'still', { walk: w.id, ts: now(), count: 0 });
  return shapeWalk(await walkBySlug(env, slug, true));
}

async function updateWalk(env, slug, b) {
  const w = await walkBySlug(env, slug, true);
  const sets = [], vals = [];
  const set = (col, v) => { sets.push(`${col} = ?`); vals.push(v); };
  if (b.title !== undefined) { const t = str(b.title, 200); if (!t) throw new HttpError(400, 'title cannot be empty'); set('title', t); }
  if (b.notes !== undefined) set('notes', str(b.notes) || '');
  if (b.visibility !== undefined) {
    if (!['public', 'unlisted', 'private'].includes(b.visibility)) throw new HttpError(400, 'bad visibility');
    set('visibility', b.visibility);
  }
  if (b.started_at !== undefined) set('started_at', num(b.started_at));
  if (b.ended_at !== undefined) set('ended_at', num(b.ended_at));
  if (b.metrics !== undefined) {
    if (typeof b.metrics !== 'object' || Array.isArray(b.metrics) || b.metrics === null) throw new HttpError(400, 'metrics must be an object');
    const clean = {};
    for (const [k, v] of Object.entries(b.metrics)) if (str(k, 60) && (num(v) != null || str(v, 200))) clean[str(k, 60)] = num(v) ?? str(v, 200);
    set('metrics', JSON.stringify(clean));
  }
  if (!sets.length) return shapeWalk(w);
  set('updated_at', now());
  const stmts = [env.DB.prepare(`UPDATE walks SET ${sets.join(', ')} WHERE id = ?`).bind(...vals, w.id)];
  // Stints that began or ended with the walk itself move with the walk's start and end times.
  if (b.started_at !== undefined && num(b.started_at) != null && w.started_at != null) {
    stmts.push(env.DB.prepare('UPDATE participants SET joined_at = ? WHERE walk_id = ? AND joined_at = ?')
      .bind(num(b.started_at), w.id, w.started_at));
  }
  if (b.ended_at !== undefined && num(b.ended_at) != null && w.ended_at != null) {
    stmts.push(env.DB.prepare('UPDATE participants SET left_at = ? WHERE walk_id = ? AND left_at = ?')
      .bind(num(b.ended_at), w.id, w.ended_at));
  }
  await env.DB.batch(stmts);
  if (b.visibility !== undefined && b.visibility !== w.visibility) {
    const p = await getSetting(env, 'publish');
    if (p && p.walk === slug) await putSetting(env, 'publish', null); // your choice wins
  }
  return shapeWalk(await walkBySlug(env, slug, true));
}

async function deleteWalk(env, slug) {
  const w = await walkBySlug(env, slug, true);
  await env.DB.batch(['points', 'events', 'participants'].map((t) =>
    env.DB.prepare(`DELETE FROM ${t} WHERE walk_id = ?`).bind(w.id)
  ).concat(env.DB.prepare('DELETE FROM walks WHERE id = ?').bind(w.id)));
  return { ok: true };
}

async function recompute(env, w) {
  const owners = await ownerIds(env);
  const st = { lat: null, lon: null, ts: null, dist: 0, moving: 0 };
  if (owners.length) {
    const { results } = await env.DB.prepare(
      `SELECT ts, lat, lon, acc FROM points WHERE walk_id = ? AND person_id IN (${owners.map(() => '?').join(',')}) ORDER BY ts`
    ).bind(w.id, ...owners).all();
    for (const q of results) step(st, q);
  }
  const first = st.first;
  await env.DB.prepare(
    `UPDATE walks SET distance_m = ?, moving_s = ?, last_lat = ?, last_lon = ?, last_ts = ?,
       start_lat = ?, start_lon = ?,
       end_lat = CASE WHEN status = 'ended' THEN ? ELSE end_lat END,
       end_lon = CASE WHEN status = 'ended' THEN ? ELSE end_lon END,
       updated_at = ? WHERE id = ?`
  ).bind(st.dist, Math.round(st.moving), st.lat, st.lon, st.ts,
    first ? first.lat : w.start_lat, first ? first.lon : w.start_lon,
    st.lat ?? w.end_lat, st.lon ?? w.end_lon, now(), w.id).run();
  return shapeWalk(await walkBySlug(env, w.slug, true));
}

async function addEvent(env, slug, b) {
  const w = await walkBySlug(env, slug, true);
  const title = str(b.title, 200);
  if (!title) throw new HttpError(400, 'title is required');
  const [lat, lon] = fallbackLoc(w, b);
  const r = await env.DB.prepare(
    'INSERT INTO events (walk_id, ts, lat, lon, kind, title, notes, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?) RETURNING id'
  ).bind(w.id, num(b.ts) ?? now(), lat, lon, str(b.kind, 40) || 'note', title, str(b.notes) || '', now()).first();
  return { id: r.id };
}

async function joinWalk(env, slug, b) {
  const w = await walkBySlug(env, slug, true);
  let person = null;
  if (num(b.person_id) != null) person = await env.DB.prepare('SELECT * FROM people WHERE id = ?').bind(b.person_id).first();
  else {
    const name = str(b.name, 100);
    if (!name) throw new HttpError(400, 'name or person_id is required');
    person = await env.DB.prepare('SELECT * FROM people WHERE lower(name) = lower(?)').bind(name).first();
    if (!person) person = await env.DB.prepare('INSERT INTO people (name, created_at) VALUES (?, ?) RETURNING *').bind(name, now()).first();
  }
  if (!person) throw new HttpError(404, 'person not found');
  const open = await env.DB.prepare('SELECT id FROM participants WHERE walk_id = ? AND person_id = ? AND left_at IS NULL')
    .bind(w.id, person.id).first();
  if (open) throw new HttpError(409, `${person.name} is already on this walk`);
  const [lat, lon] = fallbackLoc(w, b);
  const r = await env.DB.prepare(
    'INSERT INTO participants (walk_id, person_id, joined_at, joined_lat, joined_lon, notes) VALUES (?, ?, ?, ?, ?, ?) RETURNING id'
  ).bind(w.id, person.id, num(b.ts) ?? now(), lat, lon, str(b.notes) || '').first();
  return { id: r.id, person_id: person.id };
}

async function leaveWalk(env, id, b) {
  const pa = await env.DB.prepare('SELECT * FROM participants WHERE id = ?').bind(id).first();
  if (!pa) throw new HttpError(404, 'not found');
  if (pa.left_at != null) throw new HttpError(409, 'already left');
  const w = await env.DB.prepare('SELECT * FROM walks WHERE id = ?').bind(pa.walk_id).first();
  const [lat, lon] = fallbackLoc(w, b);
  await env.DB.prepare('UPDATE participants SET left_at = ?, left_lat = ?, left_lon = ? WHERE id = ?')
    .bind(num(b.ts) ?? now(), lat, lon, id).run();
  return { ok: true };
}
