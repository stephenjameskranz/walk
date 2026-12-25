// Shared helpers for the walk pages.
const API = (window.WALK_API || '').replace(/\/$/, '');
const TOKEN_KEY = 'moopWalkAdminToken';

async function api(path, { method = 'GET', body, admin = false } = {}) {
  const headers = {};
  if (body !== undefined) headers['content-type'] = 'application/json';
  if (admin) headers.authorization = 'Bearer ' + (localStorage.getItem(TOKEN_KEY) || '');
  const r = await fetch(API + path, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) {
    const e = new Error(data.error || `request failed (${r.status})`);
    e.status = r.status;
    throw e;
  }
  return data;
}

const $ = (sel, el = document) => el.querySelector(sel);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// ---------- formatting ----------
const M_PER_MI = 1609.344;
function miles(m) {
  const mi = (m || 0) / M_PER_MI;
  return mi < 10 ? mi.toFixed(2) : mi.toFixed(1);
}
function duration(s) {
  s = Math.max(0, Math.round(s || 0));
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60);
  if (h >= 48) return `${Math.floor(h / 24)} d ${h % 24} h`;
  return h ? `${h} h ${m} min` : `${m} min`;
}
const fmt = (ms, o) => new Intl.DateTimeFormat(undefined, o).format(new Date(ms));
const dayStr = (ms) => fmt(ms, { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' });
const timeStr = (ms) => fmt(ms, { hour: 'numeric', minute: '2-digit' });
const whenStr = (ms) => `${dayStr(ms)}, ${timeStr(ms)}`;
function rangeStr(a, b) {
  if (!a) return 'Not started yet';
  if (!b) return `Started ${whenStr(a)}`;
  if (dayStr(a) === dayStr(b)) return `${dayStr(a)} · ${timeStr(a)} – ${timeStr(b)}`;
  return `${whenStr(a)} – ${whenStr(b)}`;
}

// ---------- geometry ----------
function hav(aLat, aLon, bLat, bLon) {
  const R = 6371000, r = Math.PI / 180;
  const dLat = (bLat - aLat) * r, dLon = (bLon - aLon) * r;
  const s = Math.sin(dLat / 2) ** 2 + Math.cos(aLat * r) * Math.cos(bLat * r) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(s)));
}
// Distance along a track ([lon, lat, ts] points) between two times, with the same jitter filter as the server.
function trackDistance(track, t0, t1) {
  let d = 0, prev = null;
  for (const [lon, lat, ts] of track) {
    if (ts < t0 || ts > t1) continue;
    if (!prev) { prev = [lon, lat, ts]; continue; }
    const s = hav(prev[1], prev[0], lat, lon), dt = (ts - prev[2]) / 1000;
    if (s < 10 || dt <= 0 || s / dt > 12) continue;
    d += s; prev = [lon, lat, ts];
  }
  return d;
}

// ---------- map ----------
const MAP_STYLE = 'https://tiles.openfreemap.org/styles/positron';
const PERSON_COLORS = ['#2f6fdf', '#2a8f5a', '#b07020', '#8a3fbf', '#c03c78', '#1f8f9f', '#7a7a20'];

function makeMap(el, options = {}) {
  const map = new maplibregl.Map({ container: el, style: MAP_STYLE, center: [-40, 30], zoom: 1.3, attributionControl: { compact: true }, ...options });
  map.addControl(new maplibregl.NavigationControl({ showCompass: false }), 'top-right');
  // The map credits open by themselves once; close them so only the (i) button shows.
  const credits = map.getContainer().querySelector('.maplibregl-ctrl-attrib');
  if (credits) {
    const close = () => { if (!credits.classList.contains('maplibregl-compact-show')) return;
      credits.classList.remove('maplibregl-compact-show'); seen.disconnect(); };
    const seen = new MutationObserver(close);
    seen.observe(credits, { attributes: true, attributeFilter: ['class'] });
    close();
  }
  map.ready = new Promise((res) => map.on('load', res));
  return map;
}

// Which steps of a track look like a car or bus. Returns one flag per step (point i to i + 1).
// Speed is the straight-line distance covered over about 45 s, so a single GPS jump doesn't count.
const RIDE = { window: 45000, fast: 4.5, edge: 3, join: 120000, minTime: 45000, minDist: 250 }; // m/s, ms, m
function rideFlags(raw) {
  const n = raw.length - 1;
  if (n < 1) return [];
  const between = (p, q) => hav(p[1], p[0], q[1], q[0]) / Math.max(1, (q[2] - p[2]) / 1000);
  // A lone point that leaps away and straight back is a GPS error: judge it as if it hadn't moved.
  const track = raw.map((p, i) => (i && i < n && between(raw[i - 1], p) > RIDE.fast && between(p, raw[i + 1]) > RIDE.fast
    && between(raw[i - 1], raw[i + 1]) < RIDE.edge ? [raw[i - 1][0], raw[i - 1][1], p[2]] : p));
  const speed = (a, b) => between(track[a], track[b]);
  const flags = new Array(n).fill(false);
  let lo = 0, hi = 0;
  for (let i = 0; i < n; i++) {
    const mid = (track[i][2] + track[i + 1][2]) / 2;
    while (lo < i && track[lo + 1][2] <= mid - RIDE.window / 2) lo++;
    while (hi < n && (hi < i + 1 || track[hi][2] < mid + RIDE.window / 2)) hi++;
    flags[i] = speed(lo, hi) > RIDE.fast; // 4.5 m/s is about 10 mph
  }
  // Runs of fast steps, as [first, last].
  const runs = [];
  for (let i = 0; i < n; i++) {
    if (!flags[i]) continue;
    const r = runs[runs.length - 1];
    // Join across short stops, such as a red light or a bus stop.
    if (r && track[i][2] - track[r[1] + 1][2] <= RIDE.join) r[1] = i;
    else runs.push([i, i]);
  }
  flags.fill(false);
  for (const [a0, b0] of runs) {
    let a = a0, b = b0;
    const far = Math.max(...track.slice(a, b + 2).map((p) => hav(track[a][1], track[a][0], p[1], p[0])));
    if (track[b + 1][2] - track[a][2] < RIDE.minTime || far < RIDE.minDist) continue;
    while (a > 0 && speed(a - 1, a) > RIDE.edge) a--;     // pulling away
    while (b < n - 1 && speed(b + 1, b + 2) > RIDE.edge) b++; // slowing down
    for (let i = a; i <= b; i++) flags[i] = true;
  }
  return flags;
}

// Cuts a track into lines to draw: [{ ride, coords }]. Long gaps break the line, so pauses don't
// draw straight jumps; walking and riding stretches meet at a shared point.
function trackLines(track, gapMs = 10 * 60000) {
  const flags = rideFlags(track), lines = [];
  let cur = null;
  for (let i = 0; i < flags.length; i++) {
    if (track[i + 1][2] - track[i][2] > gapMs) { cur = null; continue; }
    if (!cur || cur.ride !== flags[i]) lines.push(cur = { ride: flags[i], coords: [[track[i][0], track[i][1]]] });
    cur.coords.push([track[i + 1][0], track[i + 1][1]]);
  }
  return lines;
}
const RIDE_COLOR = '#8c8c8c';
const RIDE_NOTE = '<span class="ride-key"></span>Dashed grey: moving too fast to be on foot, probably a car or bus.';

function lineFeature({ ride, coords }, props) {
  return { type: 'Feature', properties: { ...props, ride, color: ride ? RIDE_COLOR : props.color }, geometry: { type: 'LineString', coordinates: coords } };
}

// Arrowhead pointing along the line, with a white edge so it shows on top of it.
function arrowImage(color) {
  const s = 40, c = document.createElement('canvas');
  c.width = c.height = s;
  const g = c.getContext('2d');
  g.beginPath(); g.moveTo(33, 20); g.lineTo(9, 32); g.lineTo(15, 20); g.lineTo(9, 8); g.closePath();
  g.lineJoin = 'round'; g.lineWidth = 7; g.strokeStyle = '#fff'; g.stroke();
  g.fillStyle = color; g.fill();
  return g.getImageData(0, 0, s, s);
}

// Track layers shared by the single-walk map and the all-walks map. Features need color, w and ride.
function addTrackLayers(map, source) {
  map.on('styleimagemissing', (e) => {
    if (e.id.startsWith('arrow-') && !map.hasImage(e.id)) map.addImage(e.id, arrowImage(e.id.slice(6)), { pixelRatio: 2 });
  });
  const layout = { 'line-join': 'round', 'line-cap': 'round' };
  const isLine = ['==', ['geometry-type'], 'LineString'], ride = ['==', ['get', 'ride'], true];
  map.addLayer({ id: 'track-casing', type: 'line', source, filter: isLine, layout, paint: { 'line-color': '#fff', 'line-width': ['+', ['get', 'w'], 3] } });
  map.addLayer({ id: 'track-ride', type: 'line', source, filter: ['all', isLine, ride], layout: { 'line-join': 'round' },
    paint: { 'line-color': ['get', 'color'], 'line-width': ['get', 'w'], 'line-dasharray': [2, 1.3] } });
  map.addLayer({ id: 'track-walk', type: 'line', source, filter: ['all', isLine, ['!', ride]], layout, paint: { 'line-color': ['get', 'color'], 'line-width': ['get', 'w'] } });
  map.addLayer({ id: 'track-arrows', type: 'symbol', source, filter: isLine,
    layout: { 'symbol-placement': 'line', 'symbol-spacing': 110, 'icon-image': ['concat', 'arrow-', ['get', 'color']],
      'icon-allow-overlap': true, 'icon-ignore-placement': true } });
}

// "Kaneohe and Kailua, Hawaii"; several states are separated by a dot.
function placeStr(places) {
  const groups = new Map();
  for (const p of places || []) {
    const area = [p.state !== p.city && p.state, p.country !== 'United States' && p.country].filter(Boolean).join(', ');
    if (!groups.has(area)) groups.set(area, []);
    if (p.city) groups.get(area).push(p.city);
  }
  return [...groups].map(([area, c]) => {
    const some = c.length > 4 ? [...c.slice(0, 3), `${c.length - 3} more`] : c;
    const cities = some.length > 1 ? some.slice(0, -1).join(', ') + ' and ' + some[some.length - 1] : some[0];
    return [cities, area].filter(Boolean).join(', ');
  }).join(' · ');
}

function marker(map, cls, lngLat, html) {
  const el = document.createElement('div');
  el.className = 'mk ' + cls;
  const m = new maplibregl.Marker({ element: el }).setLngLat(lngLat);
  if (html) m.setPopup(new maplibregl.Popup({ offset: 12, closeButton: false }).setHTML(html));
  return m.addTo(map);
}

// Draws a walk: tracks per person, start/end, events, joins/leaves, live head.
class WalkMap {
  constructor(el) {
    this.map = makeMap(el);
    this.markers = [];
    this.fitted = false;
  }
  async draw(detail, tracks, leaderIds, colorOf) {
    await this.map.ready;
    const map = this.map;
    const feats = [];
    for (const [pid, tr] of Object.entries(tracks)) {
      const leader = leaderIds.has(+pid);
      for (const line of trackLines(tr)) feats.push(lineFeature(line, { color: leader ? '#101010' : colorOf(+pid), w: leader ? 4 : 3 }));
    }
    // Leader drawn last so it sits on top.
    feats.sort((a, b) => a.properties.w - b.properties.w);
    const data = { type: 'FeatureCollection', features: feats };
    if (map.getSource('tracks')) map.getSource('tracks').setData(data);
    else {
      map.addSource('tracks', { type: 'geojson', data });
      addTrackLayers(map, 'tracks');
    }

    this.markers.forEach((m) => m.remove());
    this.markers = [];
    const w = detail.walk;
    const ll = (p) => [p[1], p[0]];
    if (w.start) this.markers.push(marker(map, 'start', ll(w.start), `<b>Start</b><br>${esc(w.started_at ? whenStr(w.started_at) : '')}`));
    if (w.end && w.status === 'ended') this.markers.push(marker(map, 'end', ll(w.end), `<b>${w.loop ? 'Finish (loop)' : 'Finish'}</b><br>${esc(w.ended_at ? whenStr(w.ended_at) : '')}`));
    for (const p of detail.participants) {
      if (p.leader) continue;
      if (p.joined) this.markers.push(marker(map, 'join', ll(p.joined), `<b>${esc(p.name)} joined</b><br>${esc(timeStr(p.joined_at))}`));
      if (p.left) this.markers.push(marker(map, 'leave', ll(p.left), `<b>${esc(p.name)} left</b><br>${esc(timeStr(p.left_at))}`));
    }
    this.eventMarkers = {};
    for (const e of detail.events) {
      if (!e.loc) continue;
      const m = marker(map, 'event', ll(e.loc), `<b>${esc(e.title)}</b><br>${esc(timeStr(e.ts))}${e.notes ? '<br>' + esc(e.notes) : ''}`);
      this.markers.push(m);
      this.eventMarkers[e.id] = m;
    }
    if (w.status === 'active') {
      for (const [pid, tr] of Object.entries(tracks)) {
        if (!tr.length) continue;
        const last = tr[tr.length - 1];
        const name = (detail.participants.find((p) => p.person_id === +pid) || {}).name || '';
        const m = marker(map, 'head', [last[0], last[1]], `<b>${esc(name)}</b><br>last seen ${esc(timeStr(last[2]))}`);
        if (!leaderIds.has(+pid)) m.getElement().style.background = colorOf(+pid);
        this.markers.push(m);
      }
    }

    if (!this.fitted) {
      const b = new maplibregl.LngLatBounds();
      let any = false;
      for (const tr of Object.values(tracks)) for (const p of tr) { b.extend([p[0], p[1]]); any = true; }
      for (const m of this.markers) { b.extend(m.getLngLat()); any = true; }
      if (any) { map.fitBounds(b, { padding: 50, maxZoom: 16, duration: 0 }); this.fitted = true; }
    }
  }
  flyTo(lngLat) { this.map.flyTo({ center: lngLat, zoom: Math.max(this.map.getZoom(), 15) }); }
}

// Loads all points for a walk (in pages), appending to `tracks` {personId: [[lon, lat, ts], ...]}.
async function loadPoints(walkId, tracks, since, admin = false) {
  let more = true, last = since;
  while (more) {
    const r = await api(`/api/${admin ? 'admin/' : ''}walks/${walkId}/points?since=${last}`, { admin });
    for (const [pid, ts, lat, lon] of r.points) {
      (tracks[pid] ||= []).push([lon, lat, ts]);
      if (ts > last) last = ts;
    }
    more = r.more;
  }
  return last;
}
