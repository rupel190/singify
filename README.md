# Singify — karaoke inside Spotify

SingStar-style karaoke for the Spotify desktop app, via [Spicetify](https://spicetify.app/).
Play a song, load its UltraStar chart, and sing along with a scrolling lyric and pitch
highway over the player, scored off your mic, solo or 1–4 players head-to-head. The
chart is lined up with Spotify's own synced lyrics, so it's in time by itself.

![Versus: one coloured lane per player, live scores and mics](docs/stage-versus.png)

**Write-up with screenshots:** [rupel.xyz/music/singify](https://rupel.xyz/music/singify/)

## What you need

- The **Spotify desktop app** with **Spicetify** applied.
- A **microphone** (one per player, or share one).
- **Tested on Linux only.** Nothing is deliberately Linux-bound, and Bun and Spicetify
  both run on macOS and Windows, but it has never been run there. Reports welcome.

## Install the extension

- **From the Marketplace:** in Spotify, open **Marketplace → Extensions**, scroll to the
  bottom and click the arrow to load more, then search **Singify** and click **Install**.
  Search only looks through the extensions already loaded, and Singify isn't on the
  first page yet.
- **By hand:** copy [`dist/karaoke.js`](https://github.com/rupel190/singify/blob/main/dist/karaoke.js) into Spicetify's `Extensions`
  folder (`~/.config/spicetify/Extensions` on Linux and macOS,
  `%appdata%\spicetify\Extensions` on Windows), then run:

  ```bash
  spicetify config extensions karaoke.js
  spicetify apply
  ```

A mic button appears in Spotify's player bar. The microphone itself is requested the
first time you sing.

## Charts: two ways to use it

Singify sings UltraStar `.txt` charts. You either load them yourself, or run a small
helper program that finds them for you. The Marketplace installs only the extension.

### Without the helper (works right after install)

- Get a chart: [USDB](https://usdb.animux.de/) has charts for most songs (a free account
  is needed to download), and [UltraStar-Deluxe/songs](https://github.com/UltraStar-Deluxe/songs)
  has free ones without an account.
- Play the song in Spotify, press **`L`** and pick the `.txt`. It starts at once.
- It's **remembered for that track** (your last 30 hand-loaded charts) and **auto-synced**
  to Spotify's lyrics, so next time the song plays it just works.

What you don't get: charts don't download by themselves, `Shift+R` (search USDB for
another chart) needs the helper, and your settings, sync offsets and stats live only in
Spotify's own storage, so resetting Spotify loses them. A song without a chart offers to
load a file instead.

### With the chart helper

The helper is a small local program that runs next to Spotify. It:

- **loads charts from a folder** by itself, matched by artist and title, no account needed;
- with a **USDB account**, **downloads charts automatically** for whatever you play, and
  keeps them on disk;
- **saves your settings, offsets and stats to files**, so they survive a Spotify reset.

**1. Install Bun**, the runtime the helper needs ([bun.sh](https://bun.sh/)):

```bash
curl -fsSL https://bun.sh/install | bash          # Linux, macOS
powershell -c "irm bun.sh/install.ps1 | iex"      # Windows
```

**2. Get the code:** `git clone https://github.com/rupel190/singify`, or on GitHub
**Code → Download ZIP** and unpack it. Nothing else to install: the helper has no
dependencies.

**3. Start it** from inside the `singify` folder:

```bash
bun run helper
```

It prints `listening on http://127.0.0.1:4455`. **Keep it running** while you sing:
Spotify can't read your disk itself, so even charts already on disk come through the
helper. Stop it with `Ctrl+C`.

**4. Add charts, either way or both:**

- **Your own folder:** put `.txt` charts into `~/.local/share/singify/charts` (or a
  `charts` folder inside `singify`). New files are picked up without a restart.
- **Automatic download:** register at [USDB](https://usdb.animux.de/), then create
  `~/.config/singify/config.json`:

  ```json
  { "usdbUser": "your-usdb-name", "usdbPass": "your-usdb-password" }
  ```

  and restart the helper. Without this file it says `no USDB credentials — local charts only`.

**Check it's working:** open [127.0.0.1:4455/health](http://127.0.0.1:4455/health) in a
browser. `{"ok":true,"hasCredentials":true}` means it's running and has your USDB login.

**Start it on login (Linux, optional):** save this as
`~/.config/systemd/user/singify-helper.service`, adjusting the folder to where you put
`singify` and the Bun path to what `which bun` prints:

```ini
[Unit]
Description=Singify chart helper

[Service]
WorkingDirectory=%h/singify
ExecStart=%h/.bun/bin/bun run helper
Restart=on-failure

[Install]
WantedBy=default.target
```

Then `systemctl --user enable --now singify-helper`. To stop it for good:
`systemctl --user disable --now singify-helper`.

**Uninstall the helper:** stop it and delete the `singify` folder. To remove your data
too, delete `~/.cache/singify`, `~/.config/singify` and `~/.local/share/singify`
(see [Where things live](#where-things-live)).

## Playing

Press **`Q`** on any song to sing straight away (player 1, mic on), or **`K`** / the mic
button in the player bar for the menu: sessions of several rounds from a playlist, a
competitive mode where everyone sings the same song in turn, your mics, and stats.

**Mics** are set once in the menu and used everywhere: Quick Sing takes player 1, sessions
take everyone, competitive takes the names on player 1's mic. An unplugged mic stays
listed in red (the default mic stands in) and comes back on its own.

**Layout:** every element (score, title, mic panel, highway, lyrics, menu) has a faint
corner triangle. Drag it to resize, double-click to reset. Sizes are saved per element.

**Sync:** when a chart loads, Singify lines it up with Spotify's synced lyrics and applies
the offset itself (it tells you; `Backspace` undoes it). That needs Spotify to have synced
lyrics for the track, roughly 60–70% of songs. Otherwise tap **`P`** on the first sung
word, or nudge with **`[`** / **`]`**. Once it's right, **`Shift+P`** locks it. Track lists
show the state next to each title: **✓** locked, **⚠** chart doesn't fully match the
recording, **◐** auto-synced, **∅** searched and no chart found.

### Hotkeys

Hotkeys work anywhere in Spotify except while you're typing in a field. **`?`** shows them
all in the app.

| Key | Action | Key | Action |
| --- | --- | --- | --- |
| `Q` | Sing this song (1 player, mic on) | `K` / `S` | Menu: sessions, mics, stats |
| `L` | Load a chart `.txt` for this song | `Esc` | Close the help card, then the overlay |
| `M` | Mic(s) on / off | `R` | Restart the song (scores cleared) |
| `-` / `=` | Mic sensitivity down / up | `V` | See-through: music video behind the stage |
| `A` | Auto-sync now | `Backspace` | Undo an auto-sync (while its notice shows) |
| `P` | Punch-sync: tap on the first sung word | `Enter` | Try a corrected sync on a drifting chart |
| `[` / `]` | Lyrics later / earlier by 10 ms (`Shift` 100 ms, `Ctrl` 1 ms) | `\` | Reset sync |
| `Shift+P` | Lock the sync (✓ in track lists; `P` stops working) | `Shift+R` | Search USDB for another chart (helper) |
| `,` / `.` | Move the hit line (looks only) | `Ctrl+0` | Reset every element's size |
| `?` / `F1` | All shortcuts | `Ctrl+F` | FPS overlay (debug) |

## Troubleshooting

- **The mic list is empty:** Spotify hasn't been given microphone access. Allow it in your
  system's privacy or sound settings, then reopen the Mics screen.
- **"The helper isn't running":** start it with `bun run helper` in the `singify` folder
  and check [127.0.0.1:4455/health](http://127.0.0.1:4455/health). Or press `L` and load
  the chart yourself.
- **Charts don't download:** the helper needs `~/.config/singify/config.json` with your
  USDB login; when it's missing, its startup message says `no USDB credentials`.
- **"… isn't an UltraStar chart":** the file you picked isn't a valid UltraStar `.txt`; the
  message names the line it tripped on.
- **Lyrics run early or late:** press `A`, or `P` on the first word, then fine-tune with
  `[` / `]`. A chart that drifts over the song is usually cut from a different edit: try
  `Enter` when it's offered, or `Shift+R` for another chart.

## Where things live

Only with the helper; without it, everything stays in Spotify's own storage.

```
~/.cache/singify/           ← downloaded charts, safe to delete
  songs/Artist - Title [USDB-12345].txt
  cache.json                ← { [spotifyTrackId]: "./songs/…txt" }
~/.config/singify/          ← config: USDB login + in-game settings
  config.json               ← usdbUser / usdbPass / port / cacheDir / chartsDir
  settings.json             ← mic gear, difficulty, gates, hit-line
~/.local/share/singify/     ← your data, survives a cache wipe
  charts/                   ← your own charts, loaded automatically
  offsets.json              ← per-track sync offsets
  stats.json                ← round history (the 📊 Stats screen)
```

## Screenshots

| | |
| --- | --- |
| ![Solo stage](docs/stage-solo.png)<br>**Solo stage** — pitch highway, live score, per-syllable lyric wipe, golden notes | ![Versus](docs/stage-versus.png)<br>**1–4 players** — one coloured lane each, per-player score + mic |
| ![Session setup](docs/session-setup.png)<br>**Start a session** — roster, playlist, difficulty, round count | ![Results](docs/result.png)<br>**Session results** — winner, star tiers, per-song breakdown |

![See-through stage](docs/see-through.webp)
**See-through (`V`)** — the music video keeps playing behind the highway and lyrics.

## Why this exists

The existing engines are good — USDX, Vocaluxe, Performous, UltraStar Play,
allkaraoke — and USDB is the reason any of this works at all. They solve singing.
None of them solve **getting to the singing**: you need a chart *and* the matching
audio file, at the matching length, for every song anyone might want. Party's on,
somebody names a song, and you're in a file manager.

singify skips that. The audio is whatever Spotify is already playing, so the
library is Spotify's; the chart resolves itself in the background, and
[auto-sync](#auto-sync) times it against the recording that's actually playing.
You name a song, it's on — nobody has to sit at the keyboard fixing sync.

### Why not fork one of them?

They own the audio — they decode the file, so they know the playhead exactly and
can analyse the backing track. Spotify never exposes decoded PCM (DRM), so that
route is closed. singify rides only what Spotify *does* expose — the playback
clock + the mic — overlaying the chart on whatever's already playing. That
constraint is also what makes the library problem go away.

### Auto-sync

![Auto-sync: the offset is knocked off by hand with [ / ], then A snaps it back in time from Spotify's lyrics](docs/autosync.webp)

Same problem as subtitle sync: the chart was timed against one copy of the song,
Spotify plays another. Spotify ships **line-synced lyrics** (Musixmatch) timed to
the exact master that's playing, so they're the reference — no audio needed,
which matters because Spotify's audio is DRM'd.

On chart load, `autosync.ts` aligns the chart's words with Spotify's lyric words
in order (Needleman–Wunsch, so the third chorus pairs with the third chorus).
Every matched line is an anchor — chart time minus Spotify time — and the median
is the offset. A straight-line fit through the anchors tells three cases apart:
**constant** (one offset), **drift** (the chart's tempo is off) and **step** (the
chart has a section the recording doesn't).

- A confident constant offset is **applied by itself**; `Backspace` undoes it
  while the notice shows. `A` reruns it on demand.
- Tracks marked *punched* are never touched; an existing offset within 2 s of the
  estimate is kept as a fine-tune.
- Drift/step charts get a warning; `Enter` tries a corrected sync (an offset
  curve). Usually the better fix is another chart (`Shift+R`).

Measured against hand-tuned offsets: within ±0.5 s on about 4 of 5 songs, and
where it disagreed by seconds it was usually the hand punch that was wrong. It
needs Spotify to have synced lyrics for the track — roughly 60–70% of songs
tested; the rest fall back to `P`. Estimates run ~330 ms ahead of hand punches,
a bias singify subtracts and then learns per user from punched tracks.

### The offset, and why it's worth sharing

The **offset** shifts the whole karaoke timeline against the audio (positive =
lyrics fire earlier), compensating for output latency and slightly-off UltraStar
`GAP` values. It's a property of the *clock*, saved **per track**, so it lives in
the adapters — `karaoke-view.tsx` never changed to add it. By hand, punch-sync
(`P`) sets it in one tap: `offset = firstNoteMs − currentPosition`. A large offset
is often correct — a chart cut against a music video rather than the album version
really can be seconds out.

`Shift+P` marks it *punched in proper*: auto-sync never touches it again, and the
chart file gets a `#SINGIFYPUNCHED:<trackId>=<offset ms>` header (UltraStar ignores
unknown tags) — keyed per Spotify track, because one chart often serves several
releases of a song — so a fresh profile opening that chart starts marked and
pre-synced.

Two things follow from the value being *absolute*:

- It folds **output latency** (yours) together with **chart `GAP` error** (the
  file's). In a cabled setup the latency term barely moves, so this is fine
  today; a single global latency knob is the eventual fix, not a per-track one.
- It makes offsets the one part of a tuned library that's **worth sharing** —
  they're small, additive, and yours. The charts themselves can never be
  redistributed (they're USDB's, hence `charts/` in `.gitignore`). See
  [TODO.md](https://github.com/rupel190/singify/blob/main/TODO.md).

**Mic sensitivity** (0–100%) is the mirror image — a property of the *mic* port
(the detector's RMS gate), so the view is again untouched. Higher = quieter
singing is detected (home alone); lower = rejects room/crowd noise (party). It's
per-player, live-adjustable from the in-game banner.

**Mic capture is raw by default** — `noiseSuppression`, `echoCancellation` and
`autoGainControl` are all off. Browser noise-suppression treats a sustained sung
note as stationary "noise" and ducks it (held notes fade after ~1–2 s); AGC pumps
the level and smears pitch. `getUserMedia` constraints are advisory, so `mic.ts`
reads back `track.getSettings()` and exposes it as `MicPitch.applied` (shown in the
harness Debug overlay).

## Development

**Stack:** Bun · TypeScript · Spicetify (Electron/Chromium renderer) · Linux (NixOS)

```bash
nix develop            # or `direnv allow` once, then it auto-loads (flake.nix)
bun install            # first time only
bun test               # the test suite
bun run dev            # browser harness → http://localhost:3000 (or next free port)
bun run helper         # localhost bridge → http://127.0.0.1:4455 (USDB + cache)
bun run build          # bundle → dist/karaoke.js
```

**`dist/karaoke.js` stays committed:** it's the file `manifest.json` and the Spicetify
Marketplace load. Rebuild and commit it with every change under `src/`.

The harness renders the real components against a fixture chart with a
play/pause/seek transport. Deep-link any surface for dev or screenshots:
`?screen=ingame` (add `&players=4`), `?screen=session`, `?screen=result`,
`?screen=picker`. **Drop a real UltraStar `.txt` onto the stage** (or *Load .txt…*)
to test against real charts — no USDB account needed. Free CC-licensed charts:
[UltraStar-Deluxe/songs](https://github.com/UltraStar-Deluxe/songs).

### Approach: browser-first, Spotify later

The hard, iterative part — the karaoke rendering — is developed in a **plain
browser** with instant reload, no Spotify required. The *same* `KaraokeView`
component then runs unchanged inside Spotify. This works because of a small
ports-and-adapters split:

- **Shared core** — `ultrastar-parser.ts` (pure) and `karaoke-view.tsx`, which
  reads `Spicetify.React` and takes the playback position through a
  `getPositionMs()` prop. It has no idea which world it's in.
- **Two host adapters** fill those holes:
  - `dev/harness.tsx` — browser: fakes the `Spicetify` global with real React,
    drives a synthetic transport clock, feeds a fixture chart.
  - `src/index.ts` — Spotify: uses Spotify's injected React, interpolates the
    clock from `Player` events, resolves real charts.

Add a UI feature once (in the core) and both hosts get it for free. Every
screenshot above was captured straight from the browser harness.

### Status

singify **runs live in a real Spotify client**: mic scoring, lyric scroll, USDB
auto-resolve, sessions and the localhost helper all work end-to-end.

| Module | State |
| --- | --- |
| `src/ultrastar-parser.ts` | ✅ headers, beats→ms, RELATIVE, all note types `:`/`*`/`F`/`R`/`G` · tested |
| `src/usdb.ts` | ✅ USDB client (login, search-scrape, downloadTxt) · tested · runs in the helper |
| `src/cache.ts` | ✅ query sanitisation, fuzzy matching, on-disk song cache · tested |
| `src/resolver.ts` | ✅ cache + USDB flow, session-expiry re-login · tested |
| `src/karaoke-view.tsx` | ✅ pitch highway + per-syllable wipe + coloured versus lanes · browser + **live in Spotify** |
| `src/autosync.ts` | ✅ chart ↔ Spotify-lyrics word alignment, constant / drift / step offsets · tested · **live in Spotify** |
| `src/index.ts` (extension) | ✅ clock, overlay, `songchange`, hotkeys, sessions · **live in Spotify** |
| `server/helper.ts` (localhost bridge) | ✅ Bun HTTP server wrapping resolver/usdb/cache · CORS · lazy login + retry · has a USDB account |
| `src/resolver-client.ts` (thin client) | ✅ browser/Spotify side; same signatures as `resolver.ts`, fetches the helper |
| `src/mic.ts` + live pitch marker | ✅ getUserMedia → detectPitch → smoothed marker · per-player device, gain, gate, monitor-out |
| `src/scoring.ts` + result screen | ✅ beat-weighted 9000 + 1000 line bonus, golden 2×, octave-agnostic · **difficulty ±2/±1/±0** · rap (`R`/`G`) presence-scored · grade tiers |
| Sessions (`src/session.ts`, `session-view.tsx`) | ✅ multi-round, playlist-sourced, per-player scores, aggregate end-screen |
| Config + credentials | ✅ `~/.config/singify/config.json`, loaded by the helper |
| Stats + persistence (`stats.ts`, `persist.ts`, `server/store.ts`) | ✅ per-mic / per-singer aggregates · XDG-backed settings/offsets/stats mirrored via the helper |

**Tests:** `bun test` covers the parser, cache/resolver, pitch, scoring, session, stats,
store and helper. No live USDB calls; everything is fixture/mock/synthetic-tone.

### The localhost helper (`server/helper.ts`)

Two pieces can't run inside Spotify's **Chromium renderer**: USDB auth needs real
`Cookie` / `Set-Cookie` headers (browsers forbid both, and usdb.animux.de sends no
CORS), and the cache needs `node:fs`. So the tested `resolver`/`usdb`/`cache`
modules run in **Bun**, behind a small HTTP server; the extension and harness are
thin `fetch` clients (`src/resolver-client.ts`) with the *same signatures* as
`resolver.ts`. That moved all of USDB + cache out of the extension bundle (zero
`node:fs` ships to the renderer).

```
GET  /health                        → { ok, hasCredentials }
GET  /resolve?trackId&artist&title  → ResolveResult (local charts first, then cache + USDB)
POST /pick { trackId, candidate }   → { song }
POST /punched { trackId, … }        → writes the #SINGIFYPUNCHED header into the chart file
GET  /store/:name                   → the settings / offsets / stats doc
PUT  /store/:name                   → replace it (settings | offsets | stats)
```

The helper owns the one thing the resolver won't: credentials. It logs in lazily
and re-logs-in + retries once on session expiry.

**Config:** `~/.config/singify/config.json`
`{ "usdbUser": "…", "usdbPass": "…", "port": 4455, "cacheDir": "…", "chartsDir": ["…"] }`
(or `SINGIFY_USDB_USER` / `SINGIFY_USDB_PASS` / `SINGIFY_PORT` / `SINGIFY_CACHE_DIR` /
`SINGIFY_CHARTS_DIR`, colon-separated). Without credentials the server still starts,
`/health` works and local charts resolve; USDB lookups come back "not found".

localStorage stays the live store (it works with the helper off); the helper
mirrors the durable parts to files (`/store/:name`) and reseeds localStorage
after a Spotify-profile wipe. Spotify's CSP allows the renderer to `fetch`
`127.0.0.1`, so no CSP patch is needed.

### Deploying into Spotify (NixOS / spicetify-nix)

This repo's owner runs Spicetify declaratively via `spicetify-nix`, where singify
is a custom extension entry (same shape as the `spicetify-visualizer` one). Loop:
`bun run build` → push → relock the `singify` flake input → `nh os switch`. Test an
unpushed build with `nh os switch -- --override-input singify git+file:///path/to/singify`.

### Notable design decisions

- **`saveSong(spotifyTrackId, usdbId, artist, title, txt)`** takes the Spotify
  track id first — `cache.json` is keyed by it.
- **`fuzzyMatch`** returns `max(editSimilarity, tokenOverlap)` — edit-similarity
  absorbs typos, token overlap absorbs word reorders. Auto-select threshold `0.85`.
- **Session expiry** surfaces as a typed `SessionExpiredError` from the resolver so
  the helper (which owns credentials) can re-login and retry. The resolver holds
  no credentials.
- **The pitch highway is DOM + CSS transform**, not canvas — a single
  GPU-composited `translateX` moves the note track. On this project's RDNA4 GPU
  (documented habit of crashing Spotify's GPU process on the wrong path) that's the
  safer *and* cheaper choice. Everything scales via CSS `zoom` off one root
  `UI_SCALE`, so the same layout fills a laptop or a 4K TV.

### Remaining work

See [TODO.md](https://github.com/rupel190/singify/blob/main/TODO.md).

---

Made by [Rupel](https://rupel.xyz).
