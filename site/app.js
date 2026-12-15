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
  map.ready = new Promise((res) => map.on('load', res));
  return map;
}

// Split a track wherever there is a long gap, so pauses don't draw straight jumps.
function splitTrack(track, gapMs = 10 * 60000) {
  const lines = [];
  let cur = [];
  for (let i = 0; i < track.length; i++) {
    if (i && track[i][2] - track[i - 1][2] > gapMs) { if (cur.length > 1) lines.push(cur); cur = []; }
    cur.push([track[i][0], track[i][1]]);
  }
  if (cur.length > 1) lines.push(cur);
  return lines;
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
      for (const line of splitTrack(tr)) {
        feats.push({ type: 'Feature', properties: { color: leader ? '#101010' : colorOf(+pid), w: leader ? 4 : 3 }, geometry: { type: 'LineString', coordinates: line } });
      }
    }
    // Leader drawn last so it sits on top.
    feats.sort((a, b) => a.properties.w - b.properties.w);
    const data = { type: 'FeatureCollection', features: feats };
    if (map.getSource('tracks')) map.getSource('tracks').setData(data);
    else {
      map.addSource('tracks', { type: 'geojson', data });
      map.addLayer({ id: 'tracks-casing', type: 'line', source: 'tracks', layout: { 'line-join': 'round', 'line-cap': 'round' },
        paint: { 'line-color': '#fff', 'line-width': ['+', ['get', 'w'], 3] } });
      map.addLayer({ id: 'tracks', type: 'line', source: 'tracks', layout: { 'line-join': 'round', 'line-cap': 'round' },
        paint: { 'line-color': ['get', 'color'], 'line-width': ['get', 'w'] } });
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
