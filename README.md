# walk.moop.earth: live walk tracker

Your iPhone sends its location to a small server while you walk. The server
stores each walk and its path. walk.moop.earth shows the walks as a list and
draws each one on a map, updating as you go.

Open source (AGPL-3.0-or-later), and built only on open-source parts.

```
phone (Traccar Client / OwnTracks / Overland) ──► server: src/index.js ◄── pages: site/ (MapLibre + OpenStreetMap)
                       runs on Cloudflare Workers + D1
                       or on any computer with Node.js + SQLite
```

| Folder | What it is |
|---|---|
| `server/` | The server: receives points, stores walks, moments and walkers |
| `site/` | The pages: list of walks, one walk on a map, and your control panel |
| `tools/` | A script that fakes a walk, for testing |

## Open-source parts

| Part | Project | License |
|---|---|---|
| Phone app | Traccar Client (contains Google Firebase analytics) | Apache-2.0 |
| Phone app | OwnTracks (no Google services) | MIT (iOS), EPL-1.0 (Android) |
| Phone app | Overland, iPhone only | Apache-2.0 |
| Map drawing | MapLibre GL JS | BSD-3-Clause |
| Map tiles | OpenFreeMap; data from OpenStreetMap | MIT; ODbL |
| Server runtime | Node.js with built-in SQLite, or Cloudflare's workerd | MIT; Apache-2.0 |
| Fonts | Cormorant Infant, Ysabeau Infant | OFL |
| This code | – | AGPL-3.0-or-later |

The default home is Cloudflare's free plan, which is a proprietary host.
The code only uses standard web APIs, so `node-server.js` runs the exact same
server on any machine with Node.js. Moving off Cloudflare means copying the
data over and changing one address in `site/config.js`.

## Pages

- **walk.moop.earth/**: one map of every public walk, then the list: walking now, coming up, and past walks, with miles and totals.
- **walk.moop.earth/walk.html?id=…**: one walk. Shows the path on a map, start and finish, moments, who joined and left where, and stats. It updates every 15 seconds while you walk.
- **walk.moop.earth/admin.html**: your control panel, built for your phone. From here you start and end walks, add moments, mark people joining and leaving, edit details and add your own numbers.

## How tracking on and off works

Points are only stored **while a walk is active**. Press *Start walking now* in
the control panel, then turn on tracking in your phone app. When you press *End this
walk*, anything the phone sends afterwards is thrown away. Turn tracking off in the app as
well to save battery.

## What is stored

- **Walks**: title, notes, status (planned / active / ended), who can see it (everyone / link only / only you), start and end time and place, miles, moving time, loop or not, and your own numbers (e.g. `people met: 14`).
- **Points**: every GPS fix: time, position, accuracy, altitude, speed.
- **Moments**: things that happened: time, place, title, notes.
- **Walkers**: who joined, when and where, and when and where they left. Someone who leaves and rejoins gets a second row. Each walker's miles come from their own phone if they carry one, otherwise from your track while they were with you.

---

## Try it on this computer (needs only Node.js 22.5 or newer)

```powershell
cd server
$env:ADMIN_TOKEN = "dev-token"
node node-server.js
```
Open http://localhost:8787. The control panel is at http://localhost:8787/admin.html (token `dev-token`).
In another window, fake a one-hour walk:
```powershell
.\tools\simulate-walk.ps1 -AdminToken dev-token
```

## Putting it online (one time)

### 1. Server on Cloudflare (free plan)
Make a free account at cloudflare.com, then run these in `server/`:
```powershell
npm install
npx wrangler login
npx wrangler d1 create moop-walk
```
Copy the `database_id` it prints into `server/wrangler.toml`. Then:
```powershell
npm run cf:db
npx wrangler secret put ADMIN_TOKEN
npm run cf:deploy
```
For `ADMIN_TOKEN`, type a long random password. You'll use it to sign in to the control panel.
`deploy` prints your server address, something like `https://moop-walk.yourname.workers.dev`.
Put that address in `site/config.js`.

### 2. Pages on GitHub
1. Create a repo called `walk` and push this whole folder to it.
2. In the repo, go to Settings → Pages → Source and choose **GitHub Actions**. `.github/workflows/pages.yml` then publishes `site/` on every push.
3. In Settings → Pages → Custom domain, enter `walk.moop.earth`.
4. In Namecheap → Advanced DNS, add a **CNAME Record** with Host `walk` and Value `stephenjameskranz.github.io.`
5. Once the certificate is ready, tick **Enforce HTTPS**.
6. Add the license: in the repo, choose Add file → Create new file, name it `LICENSE`, and pick **GNU AGPLv3** from the template picker that appears.

### 3. Set up the phone
The server accepts three open-source apps, all on iPhone; Traccar Client and OwnTracks are also on Android. Use whichever behaves best on your phone.

1. Open walk.moop.earth/admin.html and sign in with your `ADMIN_TOKEN`. Under *First: set up your phone*, enter your name.
2. Under *Phones* the control panel shows your phone's token and private address (`…/api/ingest?token=…`).

**Traccar Client** (App Store / Google Play). Not *Traccar Manager*, which is for viewing a Traccar server.
1. Settings → **Server URL**: `https://<your worker>/api/ingest`. Set **Device identifier** to your token.
2. Location accuracy **High**; for a smooth line, distance about 10 m and interval about 15 s.
3. Allow location access **Always**. Turn the tracking switch on while you walk and off afterwards.

**OwnTracks** (App Store / Google Play):
1. Settings → Connection → **Mode: HTTP**. Paste the address into **URL**. Leave Authentication off; the token in the address is enough. If you prefer, put the token in the Password field instead, with any UserID.
2. Allow location access **Always**, so tracking continues with the screen off.
3. While walking, set the location mode to **Move** (the arrows button on the map screen). That mode records continuously. Switch back to *Significant* or *Quiet* afterwards to save battery.
4. Optional: in Settings, lower the Move-mode interval and distance (e.g. 15 s / 10 m) for a smoother line.

**Overland GPS Tracker** (iPhone only):
1. Settings → paste the address into **Receiver Endpoint**.
2. Use the highest accuracy, send a batch every 30–60 seconds, and turn off "pause automatically".
3. Allow location access **Always**.

### 4. One-tap buttons (iPhone, optional)
The control panel has steps for two iPhone Shortcuts, under *One-tap walk buttons for iPhone*: one starts a walk and Traccar Client together, the other ends both. They use the leader's phone token (`/api/phone/status`, `start` and `end`), so no browser or password is needed. While a walk is running, the ready-made shortcut shows its time and distance. Walks started this way are visible only to you while they run and become public when they end, unless you change who can see them in the control panel first. A walk with no distance stays private.

### 5. Reminder when you stop moving (optional)
The control panel can turn on a phone notification after half an hour without movement during a walk. It uses [ntfy](https://ntfy.sh) (open source). The server checks every 5 minutes, and sends only a generic message, never a name or place. `ntfy.sh` limits messages per sending address, and Cloudflare's are shared, so a refused message is tried again 5 minutes later.

## Privacy settings
Set these in `server/wrangler.toml` `[vars]`, then redeploy. On Node, set them as environment variables instead.
- `HIDE_ZONES`: places where points are never stored, e.g. home:
  `[{"lat": 21.30, "lon": -157.85, "r": 300}]` (r is a radius in metres).
- `PUBLIC_DELAY_MIN`: how many minutes the public view lags behind you. Your control panel always sees everything immediately.
- Each walk can be *Everyone*, *Anyone with the link* or *Only me*.

City and state names come from [Photon](https://github.com/komoot/photon) (open source, OpenStreetMap data). A few minutes after a walk ends, the server sends it a few positions from the walk. Walks set to *Only me* are never sent; walks started from the phone become public when they end, so they are.

## Later: group walks
The database already records walkers per stint, and each walker can have a phone. On a walk, add a friend's phone under *Phones → Add another walker's phone*, then mark them as joined. Their own path then shows in their colour while they're with you.

Ideas for later versions:
- Self check-in: a link or QR code people scan to join.
- A live viewer count, and messages from people watching.
- Live updates pushed to viewers instead of checked every 15 seconds.
- Photos attached to moments.
- Fonts stored on the site instead of loaded from Google Fonts.
