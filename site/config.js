// SPDX-License-Identifier: AGPL-3.0-or-later
// Where the walk API lives.
// - On this computer (node-server.js serves pages and API together): same address.
// - On walk.moop.earth: your Cloudflare Worker. Replace the address below with
//   the one `npx wrangler deploy` prints (or your own server's address).
window.WALK_API = ['localhost', '127.0.0.1'].includes(location.hostname)
  ? location.origin
  : 'https://moop-walk.moop-walk.workers.dev';
