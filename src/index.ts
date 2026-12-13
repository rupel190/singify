/**
 * index.ts — Spicetify extension entry point.
 *
 * Waits for Spicetify, tracks playback position (interpolated between
 * onprogress events), resolves an UltraStar chart for the current track, and
 * renders <KaraokeView> into a fullscreen overlay: `K` opens the menu, `Q`
 * sings the current track.
 *
 * NOTE (real-runtime, stage 2): the cache layer (src/cache.ts) uses node:fs to
 * persist songs under ~/singify/. That requires a Node-capable
 * context; in a sandboxed renderer it must be reached via a preload bridge or
 * the Electron main process. For browser-harness development we exercise
 * <KaraokeView> directly with a fixture song and never touch the cache.
 */

import {
  KaraokeView,
  PLAYER_COLORS,
  type PlayerInput,
  type PlayerRoundScore,
} from "./karaoke-view";
import { SongPicker } from "./song-picker";
import { HomeMenu } from "./home-menu";
import {
  SessionSetup,
  MicSetup,
  micConnected,
  CompetitiveSetup,
  SessionHud,
  MicOverlay,
  NowPlaying,
  RoundEnd,
  SessionResultScreen,
  NoChartInSession,

  type PlayerSlot,
} from "./session-view";
import {
  createSession,
  createSessionFromPlaylist,
  recordRound,
  roundFromScores,
  isComplete,
  upNext,
  summarize,
  type Session,
  type RoundResult,
} from "./session";
import {
  fetchPlaylists,
  sortByRecentlySung,
  fetchSpotifyRecents,
  fetchPlaylistTracks,
  playPlaylist,
  currentContextPlaylist,
  type PlaylistRef,
} from "./playlist-source";
import {
  startMicPitch,
  enumerateInputs,
  enumerateOutputs,
  outputRoutingSupported,
  type MicPitch,
  type AudioInput,
  type AudioOutput,
} from "./mic";
import { resolveForTrack, confirmPick, helperHealth, savePunched } from "./resolver-client";
import {
  SENS_KEY,
  SENS_SCALE_KEY,
  DIFFICULTY_KEY,
  NOWLINE_KEY,
  MIC_SLOTS_KEY,
  PLAYER_SENS_KEY,
  AUTOSKIP_KEY,
  FPS_KEY,
  DEFAULT_OFFSET_KEY,
  OFFSET_PREFIX,
  PUNCHED_PREFIX,
  SYNC_CURVE_PREFIX,
  SYNC_BIAS_KEY,
  AUTOSYNCED_PREFIX,
  NOCHART_PREFIX,
  UNRELIABLE_PREFIX,
  PLAYLIST_PLAYED_KEY,
  SEE_THROUGH_KEY,
  MANUAL_CHART_PREFIX,
  MANUAL_CHART_INDEX_KEY,
} from "./storage-keys";
import { startTrackBadges, type BadgeState } from "./track-badges";
import { trackKey } from "./punch-header";
import { HOTKEYS } from "./hotkeys";
import { Resizable, readSize, resetAllSizes } from "./resizable";
import { StatsScreen } from "./stats-view";
import type { StatRound } from "./stats";
import {
  mirrorSettings,
  mirrorOffsets,
  seedFromHelper,
  recordStatRound,
  loadStatRounds,
} from "./persist";
import { sensitivityToThreshold, thresholdToSensitivity } from "./pitch";
import type { Difficulty } from "./scoring";
import { UI_SCALE } from "./ui-scale";
import { parse, findChartProblem, type ParsedSong } from "./ultrastar-parser";
import {
  autoSync,
  isConfident,
  isMismatch,
  offsetAt,
  DEFAULT_SYNC_BIAS_MS,
  type LyricLine,
  type OffsetKnot,
} from "./autosync";
import type { USDBSong } from "./usdb";

// ── Playback clock (interpolated) ────────────────────────────────────────────
//
// getBaseMs() is Spotify's reported position, interpolated between onprogress
// events with performance.now(). getCurrentMs() adds the user's lyric offset on
// top — that's what <KaraokeView> reads. The offset is applied ONLY at this
// outer read, never folded back into the anchor (lastKnownMs), or every
// re-anchor on play/pause would compound it.

let lastKnownMs = 0;
let lastKnownAt = 0;
let paused = false;

function getBaseMs(): number {
  if (paused) return lastKnownMs;
  return lastKnownMs + (performance.now() - lastKnownAt);
}

function getCurrentMs(): number {
  const base = getBaseMs();
  // A drifting or jumping chart carries an auto-sync curve; the per-track
  // offset then rides on top of it as a fine-tune.
  return base + (syncCurve ? offsetAt(syncCurve, base) : 0) + offsetMs;
}

function onProgress(e: SpicetifyPlayerEvent): void {
  lastKnownMs = Number(e.data) || 0;
  lastKnownAt = performance.now();
}

// Seek Spotify AND move our clock with it. The clock otherwise only re-anchors
// on onprogress events, so after a bare seek the lyrics kept running from the
// old position until one arrived.
let seekedAt = 0;
function seekTo(ms: number): void {
  try {
    (Spicetify.Player as { seek?: (ms: number) => void }).seek?.(ms);
  } catch (err) {
    console.error("[singify] seek failed:", err);
  }
  lastKnownMs = ms;
  lastKnownAt = performance.now();
  seekedAt = lastKnownAt;
}

// Safety net: compare against Spotify's own position twice a second and snap
// when we've drifted (a seek from Spotify's UI, a missed event). Skipped for a
// moment after our own seek, while Spotify may still report the old position.
function resyncClock(): void {
  const getProgress = (Spicetify.Player as { getProgress?: () => number }).getProgress;
  if (paused || typeof getProgress !== "function") return;
  if (performance.now() - seekedAt < 1500) return;
  const real = Number(getProgress.call(Spicetify.Player));
  if (!Number.isFinite(real)) return;
  if (Math.abs(real - getBaseMs()) > 300) {
    lastKnownMs = real;
    lastKnownAt = performance.now();
  }
}

function onPlayPause(): void {
  // Re-anchor off the *base* clock (never the offset-adjusted one) so resume
  // doesn't jump.
  lastKnownMs = getBaseMs();
  lastKnownAt = performance.now();
  paused = !!Spicetify.Player.data?.isPaused;
}

// ── Lyric offset (audio-sync knob, per track) ────────────────────────────────
//
// Spotify's reported position and the real audio drift (output latency), and
// UltraStar GAP values are often off against Spotify's specific master — so the
// user nudges the whole karaoke timeline against what they hear. Positive =
// lyrics/notes fire earlier. Adjust live with [ and ] (±20 ms); \ resets.
//
// The offset is PER TRACK: each nudge is saved under the Spotify track's URI, so
// a song you've tuned once loads pre-aligned every time after. A track you've
// never tuned starts from `defaultOffset` (the legacy global value — a device
// latency baseline). This lives in the adapter, not <KaraokeView>: the offset is
// a property of the clock port, so the shared view never has to know about it.

const OFFSET_STEP = 10; // ms per nudge

function readNum(key: string): number | null {
  const raw = localStorage.getItem(key);
  if (raw == null) return null;
  const n = Number(raw);
  return Number.isFinite(n) ? n : null;
}

// Baseline for any track not yet individually tuned. Seeded from the legacy
// global key so existing setups keep their value.
let defaultOffset = readNum(DEFAULT_OFFSET_KEY) ?? 0;

function loadOffsetForTrack(trackId: string | null): number {
  if (!trackId) return defaultOffset;
  return readNum(OFFSET_PREFIX + trackId) ?? defaultOffset;
}

let offsetMs = defaultOffset; // updated per track on songchange

function setOffset(next: number): void {
  offsetMs = Math.round(next);
  // Persist against the current track so its tuning is remembered independently.
  // With no active track (e.g. a chart loaded via L before any songchange), fall
  // back to moving the global baseline instead.
  try {
    if (currentTrackId) {
      localStorage.setItem(OFFSET_PREFIX + currentTrackId, String(offsetMs));
    } else {
      defaultOffset = offsetMs;
      localStorage.setItem(DEFAULT_OFFSET_KEY, String(offsetMs));
    }
  } catch {
    /* storage blocked — keep the in-memory value */
  }
  mirrorOffsets(); // durable copy → ~/.local/share/singify/offsets.json
  if (currentTrackId && isPunched(currentTrackId)) syncPunchedChart(); // keep the file's offset current
  showOffset();
}

// Transient on-screen readout — ONE reused DOM node (outside the React overlay,
// so <KaraokeView> stays untouched) shared by every live-adjust control. It just
// updates its text and resets a fade timer, so it stays instant no matter how
// fast you tap. Spicetify.showNotification queues a fresh toast per call and
// lags behind rapid presses — this doesn't, which is why the knobs use it.
let readoutEl: HTMLDivElement | null = null;
let readoutTimer = 0;

function showReadout(text: string, holdMs = 1200): void {
  if (!readoutEl) {
    readoutEl = document.createElement("div");
    readoutEl.id = "singify-readout";
    Object.assign(readoutEl.style, {
      position: "fixed",
      bottom: "24px",
      left: "24px",
      zIndex: "1000",
      padding: "20px 40px",
      borderRadius: "48px",
      background: "rgba(10, 10, 14, 0.92)",
      color: "#fff",
      font: "600 38px 'Spotify Circular', system-ui, sans-serif",
      pointerEvents: "none",
      opacity: "0",
      transition: "opacity 180ms ease",
    } as CSSStyleDeclaration);
    // Lives on <body>, not inside the overlay, so it needs UI_SCALE applied by
    // hand to shrink along with everything else.
    document.body.appendChild(readoutEl);
  }
  // Follows the HUD's resize handle — it's HUD information too.
  readoutEl.style.setProperty("zoom", String(UI_SCALE * readSize("hud", 1)));
  readoutEl.textContent = text;
  readoutEl.style.opacity = "1";
  clearTimeout(readoutTimer);
  readoutTimer = window.setTimeout(() => {
    if (readoutEl) readoutEl.style.opacity = "0";
  }, holdMs);
}

function showOffset(): void {
  const sign = offsetMs > 0 ? "+" : "";
  // Signal the scope so the user knows the tuning sticks to this song.
  const scope = currentTrackId ? "this track" : "default";
  showReadout(`Lyric offset ${sign}${offsetMs} ms · ${scope}`);
}

// ── Punch-to-sync ────────────────────────────────────────────────────────────
//
// When a chart's #GAP is seconds off Spotify's master, nudging [ / ] 20 ms at a
// time is hopeless. Instead: press Shift+P the instant you hear the first sung word.
// We know the chart's first note time, so we snap it to "now" in one tap —
// offset = firstNoteMs − current position — then you fine-tune from there. Saved
// per track like any offset, so each song is punched once.
function firstNoteMs(song: ParsedSong): number | null {
  for (const line of song.lines) {
    const s = line.syllables[0];
    if (s) return s.startMs;
  }
  return null;
}

// "Punched in proper" — the user's verdict that this track's sync is done. Stored
// "1"/"0" rather than removed, so an unmark can't be resurrected by the disk
// seed (it only fills MISSING keys). A marked track ignores Shift+P, so a stray
// punch can't undo a sync you were happy with.
function isPunched(uri: string): boolean {
  try {
    return localStorage.getItem(PUNCHED_PREFIX + uri) === "1";
  } catch {
    return false;
  }
}

let refreshBadges = (): void => {};

// Per-track flags behind the ◐ / ∅ badges. Stored "1"/"0" (never removed) like
// the punched mark, so the disk seed can't resurrect a cleared one.
function flag(prefix: string, uri: string): boolean {
  try {
    return localStorage.getItem(prefix + uri) === "1";
  } catch {
    return false;
  }
}

function setFlag(prefix: string, uri: string, on: boolean): void {
  if (flag(prefix, uri) === on) return;
  try {
    localStorage.setItem(prefix + uri, on ? "1" : "0");
  } catch {
    return;
  }
  mirrorOffsets();
  refreshBadges();
}

function readUnreliable(uri: string): "drift" | "step" | null {
  try {
    const v = localStorage.getItem(UNRELIABLE_PREFIX + uri);
    return v === "drift" || v === "step" ? v : null;
  } catch {
    return null;
  }
}

function setUnreliable(uri: string, kind: "drift" | "step" | null): void {
  if (readUnreliable(uri) === kind) return;
  try {
    localStorage.setItem(UNRELIABLE_PREFIX + uri, kind ?? "0"); // "0", not removal — see flag()
  } catch {
    return;
  }
  mirrorOffsets();
  refreshBadges();
}

function badgeFor(uri: string): BadgeState | null {
  if (isPunched(uri)) return { kind: "punched" };
  const bad = readUnreliable(uri);
  if (bad) {
    const why = bad === "drift" ? "its tempo drifts" : "a section differs";
    const fix = loadCurve(uri) ? "; corrected sync on" : "";
    return { kind: "unreliable", note: why + fix };
  }
  if (flag(AUTOSYNCED_PREFIX, uri)) return { kind: "auto" };
  if (flag(NOCHART_PREFIX, uri)) return { kind: "nochart" };
  return null;
}
let punchedWriteTimer = 0;

function syncPunchedChart(): void {
  clearTimeout(punchedWriteTimer); // coalesce a burst of [ / ] nudges into one write
  punchedWriteTimer = window.setTimeout(writePunchedToChart, 600);
}

function togglePunched(): void {
  if (!currentTrackId) {
    showReadout("Nothing playing to mark");
    return;
  }
  const next = !isPunched(currentTrackId);
  setPunchedLocal(currentTrackId, next);
  writePunchedToChart();
  if (visible) renderOverlay(); // the HUD's Punched toggle
  showReadout(next ? "✓ Punched in proper — punch locked" : "Mark removed — punch unlocked");
}

function setPunchedLocal(uri: string, on: boolean): void {
  try {
    localStorage.setItem(PUNCHED_PREFIX + uri, on ? "1" : "0");
  } catch {
    /* storage blocked */
  }
  mirrorOffsets();
  refreshBadges();
}

// The mark (with the offset it vouches for) also goes into the chart .txt, so the
// file carries it to a fresh profile. Best-effort: no helper, or a chart loaded
// by hand with L, just means the mark lives in localStorage alone.
function writePunchedToChart(): void {
  if (!currentTrackId || manualChart) return;
  const on = isPunched(currentTrackId);
  void savePunched(currentTrackId, currentArtist(), currentTitle(), on ? offsetMs : null).catch(
    (err) => console.error("[singify] punched header write failed:", err)
  );
}

/** A chart that arrives carrying the mark: adopt it, and its offset unless this profile has its own. */
function adoptChartPunch(song: ParsedSong): void {
  if (!currentTrackId) return;
  // Only THIS Spotify version's entry — another version of the song can be 30 s off.
  const fromFile = song.headers.punchedOffsets[trackKey(currentTrackId)];
  if (fromFile == null) return;
  if (readNum(OFFSET_PREFIX + currentTrackId) == null) setOffset(fromFile);
  if (!isPunched(currentTrackId)) setPunchedLocal(currentTrackId, true);
}


function punchSync(): void {
  if (!currentSong) {
    Spicetify.showNotification?.("Punch-sync: no chart loaded");
    return;
  }
  const firstMs = firstNoteMs(currentSong);
  if (firstMs == null) {
    Spicetify.showNotification?.("Punch-sync: chart has no notes");
    return;
  }
  saveCurve(null); // a hand punch overrides any auto-sync curve
  setOffset(firstMs - getBaseMs()); // snap the first line to this moment
  const sign = offsetMs > 0 ? "+" : "";
  showReadout(`⏱ Punched — first line synced · offset ${sign}${offsetMs} ms`);
}

// ── Shortcuts card (? or F1) ─────────────────────────────────────────────────



let helpEl: HTMLDivElement | null = null;

function toggleHelp(): void {
  if (!helpEl) {
    helpEl = document.createElement("div");
    helpEl.id = "singify-help";
    Object.assign(helpEl.style, {
      position: "fixed",
      top: "50%",
      left: "50%",
      transform: "translate(-50%, -50%)",
      zIndex: "1001",
      padding: "48px 64px",
      borderRadius: "32px",
      background: "rgba(10, 10, 14, 0.96)",
      color: "#fff",
      font: "500 30px 'Spotify Circular', system-ui, sans-serif",
      display: "none",
      boxShadow: "0 12px 60px rgba(0,0,0,0.6)",
    } as CSSStyleDeclaration);
    helpEl.style.setProperty("zoom", String(UI_SCALE));
    const rows = HOTKEYS.map(
      ({ keys: k, what }) =>
        `<tr><td style="padding:6px 40px 6px 0;font-weight:700;color:#1ed760;white-space:nowrap">${k}</td><td style="padding:6px 0;color:rgba(255,255,255,0.85)">${what}</td></tr>`
    ).join("");
    helpEl.innerHTML = `<div style="font-weight:800;font-size:40px;margin-bottom:24px">Singify shortcuts</div><table style="border-collapse:collapse">${rows}</table>`;
    helpEl.addEventListener("click", () => toggleHelp());
    document.body.appendChild(helpEl);
  }
  helpEl.style.display = helpEl.style.display === "block" ? "none" : "block";
}

// ── Auto-sync (Spotify's synced lyrics as the reference) ─────────────────────
//
// On chart load, fetch Spotify's line-synced lyrics for the track and match the
// chart against them (autosync.ts). A confident single offset is APPLIED, with
// Backspace to undo — unless the track is punched (never touched) or already
// within 2 s (a fine-tune). A chart that drifts or jumps gets a warning, and
// Enter tries a corrected sync (an offset curve). Punched tracks teach the bias.

let syncCurve: OffsetKnot[] | null = null; // this track's curve, bias already applied

function loadCurve(uri: string): OffsetKnot[] | null {
  try {
    const raw = localStorage.getItem(SYNC_CURVE_PREFIX + uri);
    const curve = raw ? (JSON.parse(raw) as OffsetKnot[]) : null;
    return curve && curve.length ? curve : null;
  } catch {
    return null;
  }
}

function saveCurve(curve: OffsetKnot[] | null): void {
  syncCurve = curve;
  if (!currentTrackId) return;
  try {
    // "[]" rather than removal, so the disk seed can't resurrect a cleared curve.
    localStorage.setItem(SYNC_CURVE_PREFIX + currentTrackId, JSON.stringify(curve ?? []));
  } catch {
    /* storage blocked — keep the in-memory curve */
  }
  mirrorOffsets();
}

// Estimates run ~1/3 s above hand punches (measured on 44 tracks; cause
// unknown). Learned per user from PUNCHED tracks only — the checkbox is the
// trustworthy ground truth — once there are enough of them.
const BIAS_MIN_SAMPLES = 5;

function readBiasSamples(): Record<string, number> {
  try {
    return JSON.parse(localStorage.getItem(SYNC_BIAS_KEY) ?? "{}") as Record<string, number>;
  } catch {
    return {};
  }
}

function syncBias(): number {
  const xs = Object.values(readBiasSamples()).sort((a, b) => a - b);
  if (xs.length < BIAS_MIN_SAMPLES) return DEFAULT_SYNC_BIAS_MS;
  const mid = xs.length >> 1;
  return xs.length % 2 ? xs[mid] : (xs[mid - 1] + xs[mid]) / 2;
}

function recordBiasSample(uri: string, diffMs: number): void {
  if (Math.abs(diffMs) > 1500) return; // that's a different problem, not bias
  const samples = readBiasSamples();
  samples[uri] = Math.round(diffMs);
  try {
    localStorage.setItem(SYNC_BIAS_KEY, JSON.stringify(samples));
  } catch {
    return;
  }
  mirrorOffsets();
}

async function fetchSyncedLyrics(uri: string): Promise<LyricLine[] | null> {
  const cosmos = Spicetify.CosmosAsync as { get?: (url: string) => Promise<unknown> } | undefined;
  if (!cosmos?.get) return null;
  const id = uri.split(":").pop();
  try {
    const res = (await cosmos.get(
      `https://spclient.wg.spotify.com/color-lyrics/v2/track/${id}?format=json&vocalRemoval=false&market=from_token`
    )) as { lyrics?: { syncType?: string; lines?: { startTimeMs: string; words: string }[] } };
    if (res?.lyrics?.syncType !== "LINE_SYNCED" || !res.lyrics.lines) return null;
    return res.lyrics.lines.map((l) => ({ startMs: Number(l.startTimeMs), words: l.words }));
  } catch {
    return null; // no lyrics for this track (404) or offline
  }
}

// One pending one-key action at a time — Enter to try a corrected sync, or
// Backspace to undo an auto-sync — offered for a while, then lapsing.
let pendingSync: { key: "Enter" | "Backspace"; apply: () => void; until: number } | null = null;
const PROMPT_MS = 15000;

function promptSync(text: string, apply: () => void, key: "Enter" | "Backspace" = "Enter"): void {
  pendingSync = { key, apply, until: performance.now() + PROMPT_MS };
  showReadout(text, PROMPT_MS);
}

function fmtSeconds(ms: number): string {
  return `${ms > 0 ? "+" : ""}${(ms / 1000).toFixed(1)} s`;
}

/**
 * `force` is the A key: you asked, so it reports when it can't help, and it
 * replaces whatever offset is there (even a punched one) — Backspace undoes.
 */
async function runAutoSync(uri: string, song: ParsedSong, force = false): Promise<void> {
  if (force) showReadout("Auto-syncing…", 4000);
  const lines = await fetchSyncedLyrics(uri);
  if (currentTrackId !== uri || currentSong !== song) return; // moved on meanwhile
  if (!lines) {
    if (force) showReadout("No synced lyrics on Spotify for this track — use P", 3500);
    return;
  }
  const r = autoSync(song, lines);
  const bias = syncBias();
  if (force && (!r || (!isConfident(r) && !isMismatch(r)))) {
    showReadout("Auto-sync isn't sure about this chart — use P", 3500);
    return;
  }
  if (!r) return;
  // The ⚠ badge: set on a drift/step verdict, cleared only by a clean match
  // (an unsure, noisy result leaves the old verdict standing).
  if (isMismatch(r)) setUnreliable(uri, r.shape === "drift" ? "drift" : "step");
  else if (isConfident(r)) setUnreliable(uri, null);

  if (isPunched(uri) && !force) {
    if (isConfident(r) && !syncCurve) recordBiasSample(uri, r.offsetMs - offsetMs);
    else if (isMismatch(r)) showReadout("⚠ This chart may not match Spotify's recording", 6000);
    return;
  }

  if (isConfident(r)) {
    const suggested = Math.round(r.offsetMs - bias);
    const stored = readNum(OFFSET_PREFIX + uri);
    // An offset within 2 s is probably a fine-tune (auto-sync is good to ±0.5 s),
    // so it stays. Further off is a wrong or accidental punch: fix it.
    if (!force && stored != null && !syncCurve && Math.abs(suggested - stored) <= 2000) {
      setFlag(AUTOSYNCED_PREFIX, uri, true); // your offset agrees with the lyrics
      return;
    }
    const before = offsetMs;
    const beforeCurve = syncCurve;
    saveCurve(null);
    setOffset(suggested);
    setFlag(AUTOSYNCED_PREFIX, uri, true);
    const was = stored != null ? ` (was ${fmtSeconds(stored)})` : "";
    promptSync(
      `✓ Auto-synced ${fmtSeconds(suggested)}${was} — Backspace to undo`,
      () => {
        saveCurve(beforeCurve);
        setOffset(before);
        setFlag(AUTOSYNCED_PREFIX, uri, false);
        showReadout(`↶ Auto-sync undone — back to ${fmtSeconds(before)}`, 2500);
      },
      "Backspace"
    );
  } else if (isMismatch(r)) {
    if (syncCurve) {
      showReadout("⚠ Corrected sync active — this chart may be unreliable", 6000);
      return;
    }
    const curve = r.curve.map((k) => ({ atMs: k.atMs, offsetMs: Math.round(k.offsetMs - bias) }));
    const why =
      r.shape === "drift"
        ? `tempo off by ${Math.abs(r.slope * 100).toFixed(1)} %`
        : "a section doesn't match";
    promptSync(`⚠ Chart may be unreliable (${why}) — Enter to try a corrected sync`, () => {
      saveCurve(curve);
      refreshBadges(); // the ⚠ tooltip mentions the corrected sync
      setOffset(0);
      showReadout("✓ Corrected sync on — the chart may still be off in places", 3000);
    });
  }
}

// ── Mic pitch ────────────────────────────────────────────────────────────────
//
// M toggles the mics. Each player's read() is polled by <KaraokeView> every
// frame via its own getPitchMidi; all the analysis is the pure detectPitch().

/** The roster whose mics we run: a versus session's players, or solo's "P1". */
function activeRoster(): PlayerSlot[] {
  return session ? sessionRoster : soloRoster;
}

/** Write back to whichever roster is live — in-game edits must persist to it. */
function setActiveRoster(next: PlayerSlot[]): void {
  if (session) sessionRoster = next;
  else soloRoster = next;
}

/** Open one mic for roster slot i, or null if its device won't open. */
async function openMic(p: PlayerSlot): Promise<MicPitch | null> {
  const opts = {
    gain: p.gain,
    rmsThreshold: sensitivityToThreshold(p.sensitivity),
    monitor: !!p.monitor,
    monitorGain: p.monitorGain ?? 0.05,
    outputDeviceId: p.outputDeviceId,
  };
  try {
    return await startMicPitch({ deviceId: p.deviceId, ...opts });
  } catch (err) {
    console.error(`[singify] mic for ${p.name} failed:`, err);
    // A REMEMBERED device may simply be unplugged since last time — that
    // shouldn't cost the player their mic, so fall back to the system default.
    if (p.deviceId) {
      try {
        const fallback = await startMicPitch(opts);
        Spicetify.showNotification?.(`${p.name}: saved mic missing — using the default`);
        return fallback;
      } catch (err2) {
        console.error(`[singify] default mic for ${p.name} failed too:`, err2);
      }
    }
    // One player's device failing shouldn't sink the others.
    Spicetify.showNotification?.(`Mic unavailable for ${p.name}`, true);
    return null;
  }
}

/** Start one mic per player in the active roster — each on its own device. */
async function startMics(): Promise<void> {
  const roster = activeRoster();
  mics = await Promise.all(roster.map(openMic));
  const live = micCount();
  if (live === 0) Spicetify.showNotification?.("Mic access denied", true);
  else Spicetify.showNotification?.(live > 1 ? `🎤 ${live} mics on` : "🎤 Mic on");
  void loadDevices(); // the in-game device picker needs labels
  if (visible) renderOverlay(); // start a fresh scored attempt
}

/** Stop every mic and drop scoring/HUD. `quiet` suppresses the toast (restart). */
function stopMics(quiet = false): void {
  for (const m of mics) m?.stop();
  mics = [];
  if (!quiet) Spicetify.showNotification?.("Mic off");
  if (visible) renderOverlay();
}

/** M hotkey: toggle all mics for the active roster. */
async function toggleMics(): Promise<void> {
  if (mics.length) stopMics();
  else await startMics();
}

function micCount(): number {
  return mics.filter(Boolean).length;
}

function micsActive(): boolean {
  return micCount() > 0;
}

// ── Per-player mic controls (live, in-game) ─────────────────────────────────
//
// The banner edits the ACTIVE roster, and each change is pushed at the one
// running mic that owns it. Gain and gate apply without a restart; only a
// device swap has to tear its mic down and open a new one.

/** Apply a patch to active-roster slot i and re-render. */
function patchSlot(i: number, patch: Partial<PlayerSlot>): PlayerSlot | null {
  const roster = activeRoster();
  const slot = roster[i];
  if (!slot) return null;
  const next = { ...slot, ...patch };
  const updated = roster.map((p, j) => (j === i ? next : p));
  setActiveRoster(updated);
  saveMicSlots(updated); // in-game tweaks stick for next time
  // Keep the master roster in step (competitive's lone mic is its own thing).
  if (!competitiveMode && setupRoster[i]) setupRoster = setupRoster.map((p, j) => (j === i ? { ...p, ...patch } : p));
  return next;
}

function setPlayerGain(i: number, gain: number): void {
  if (!patchSlot(i, { gain })) return;
  mics[i]?.setGain(gain); // live — no restart
  if (visible) renderOverlay();
}

function setPlayerSensitivity(i: number, value: number): void {
  const n = Math.min(100, Math.max(0, Math.round(value)));
  if (!patchSlot(i, { sensitivity: n })) return;
  mics[i]?.setOptions({ rmsThreshold: sensitivityToThreshold(n) });
  if (visible) renderOverlay();
}

async function setPlayerDevice(i: number, deviceId: string | undefined): Promise<void> {
  const next = patchSlot(i, { deviceId });
  if (!next) return;
  if (mics.length) {
    mics[i]?.stop();
    mics[i] = await openMic(next); // a device swap is the one thing that restarts
  }
  if (visible) renderOverlay();
}

function setPlayerMonitor(i: number, on: boolean): void {
  if (!patchSlot(i, { monitor: on })) return;
  mics[i]?.setMonitor(on); // live — no restart
  if (visible) renderOverlay();
}

function setPlayerMonitorGain(i: number, gain: number): void {
  const g = Math.min(1, Math.max(0, gain));
  if (!patchSlot(i, { monitorGain: g })) return;
  mics[i]?.setMonitorGain(g);
  if (visible) renderOverlay();
}

function setPlayerOutput(i: number, deviceId: string | undefined): void {
  if (!patchSlot(i, { outputDeviceId: deviceId })) return;
  void mics[i]?.setOutputDevice(deviceId); // switches the sink; no restart
  if (visible) renderOverlay();
}

/**
 * The active singers handed to KaraokeView — one entry per LIVE mic. Solo has
 * one; a versus session has one per player, each reading its own device. The
 * marker/HUD colour is by slot index, matching the setup-screen dots.
 */
function activePlayers(): PlayerInput[] {
  // Competitive: one shared mic, labelled for whoever's turn it is (the round
  // index = how many have already sung).
  if (competitiveMode && session) {
    const idx = Math.min(session.rounds.length, session.players.length - 1);
    const m = mics[0];
    if (!m) return [];
    return [
      {
        id: "mic0",
        name: session.players[idx] ?? `P${idx + 1}`,
        color: PLAYER_COLORS[idx % PLAYER_COLORS.length],
        getPitchMidi: () => m.read()?.midi ?? null,
      },
    ];
  }
  const roster = activeRoster();
  const out: PlayerInput[] = [];
  mics.forEach((m, i) => {
    const p = roster[i];
    if (!m || !p) return;
    out.push({
      id: `mic${i}`,
      name: p.name,
      color: PLAYER_COLORS[i % PLAYER_COLORS.length],
      getPitchMidi: () => m.read()?.midi ?? null,
    });
  });
  return out;
}

// Bumped to start a fresh scored attempt in place. KaraokeView drops every
// player's engine when this changes, the same way a new song does — which is
// what makes "reset scores" work without touching playback.
let scoreResetToken = 0;

/** HUD "↺ Scores" — clear every singer's running score, keep the music going. */
function resetScores(): void {
  scoreResetToken++;
  showReadout("↺ Scores reset");
  if (visible) renderOverlay();
}

/** HUD "⟲ Restart" — back to the top of the song, scoring from zero. */
function restartSong(): void {
  onReplay(); // seek(0) + clock to 0; the view resets on the jump back...
  scoreResetToken++; // ...but bump too, so the score clears even if the seek lags
  showReadout("⟲ Song restarted");
  if (visible) renderOverlay();
}

/** "Sing again" from the result screen — restart the track from the top. */
function onReplay(): void {
  seekTo(0);
}

// ── Mic sensitivity ──────────────────────────────────────────────────────────
//
// The detector's RMS gate, as a 0..100 "sensitivity" (higher = quieter input
// passes). Adjust live with - and = ; persisted like the lyric offset. Applies
// immediately to a running mic. A property of the mic port — the view is untouched.

// Bumped whenever the sensitivity→RMS curve changes: the stored 0..100 number is
// meaningless without the curve it was written against. v2 widened the gate's
// quiet-end limit (0.05 → 0.12 RMS) so a genuinely loud room can be gated out.
const SENS_SCALE = "v2";

/** The v1 curve — kept ONLY to re-express an old stored value on the v2 one. */
function v1Threshold(sensitivity: number): number {
  const s = Math.min(100, Math.max(0, sensitivity));
  return 0.05 * (0.003 / 0.05) ** (s / 100);
}

function loadSensitivity(): number {
  const v = Number(localStorage.getItem(SENS_KEY));
  if (!Number.isFinite(v) || v < 0 || v > 100) return 70;
  if (localStorage.getItem(SENS_SCALE_KEY) === SENS_SCALE) return v;
  // Migrate by GATE, not by number: convert the old slider value to the RMS it
  // used to mean, then ask the new curve for the slider value that means it.
  const migrated = Math.round(thresholdToSensitivity(v1Threshold(v)));
  try {
    localStorage.setItem(SENS_KEY, String(migrated));
    localStorage.setItem(SENS_SCALE_KEY, SENS_SCALE);
  } catch {
    /* storage blocked — the in-memory value is migrated either way */
  }
  return migrated;
}

// The gate is PER PLAYER (each meter drags its own). This global is two things:
// the default handed to a freshly added slot, and what the -/= hotkeys set —
// they move everybody at once, which is the "the room got loud" case.
let sensitivity = loadSensitivity();

// Scoring difficulty — the pitch tolerance for scoring AND the visual hit-snap
// (easy ±2, medium ±1, hard ±0 semitones). Global + persisted; applies to solo
// and sessions alike. Rap/"freestyle" notes are pitch-agnostic, so they're
// unaffected at any difficulty.
function loadDifficulty(): Difficulty {
  const v = localStorage.getItem(DIFFICULTY_KEY);
  return v === "medium" || v === "hard" ? v : "easy";
}
let difficulty: Difficulty = loadDifficulty();

// Green hit-LINE nudge, in PIXELS. PURELY COSMETIC: slides ONLY the green line
// (not the markers, notes, or timing) so it lines up with where a note visually
// meets the marker. The lyric offset owns actual sync. Nudged with , and . ;
// persisted globally.
const NOWLINE_STEP = 4; // px per press
const NOWLINE_MAX = 200; // px either side
function loadNowLineNudge(): number {
  const v = Number(localStorage.getItem(NOWLINE_KEY));
  return Number.isFinite(v) && Math.abs(v) <= NOWLINE_MAX ? v : 0;
}
let nowLineNudge = loadNowLineNudge();
function setNowLineNudge(next: number): void {
  nowLineNudge = Math.min(NOWLINE_MAX, Math.max(-NOWLINE_MAX, Math.round(next)));
  try {
    localStorage.setItem(NOWLINE_KEY, String(nowLineNudge));
  } catch {
    /* storage blocked — keep the in-memory value */
  }
  mirrorSettings();
  const sign = nowLineNudge > 0 ? "+" : "";
  showReadout(`Hit-line ${sign}${nowLineNudge}px`);
  if (visible) renderOverlay();
}
function setDifficulty(next: Difficulty): void {
  difficulty = next;
  try {
    localStorage.setItem(DIFFICULTY_KEY, next);
  } catch {
    /* storage blocked — keep the in-memory value */
  }
  mirrorSettings();
  showReadout(`Difficulty: ${next}`);
  if (visible) renderOverlay();
}

// Every slot's mic settings — name, device, gain, gate — saved by ROSTER INDEX,
// so a new slot i restores whatever slot i last used. Indexed rather than kept
// as one roster blob so editing solo (one slot) can't wipe player 2's setup.

function loadMicSlots(): Partial<PlayerSlot>[] {
  try {
    const raw: unknown = JSON.parse(localStorage.getItem(MIC_SLOTS_KEY) ?? "[]");
    return Array.isArray(raw) ? (raw as Partial<PlayerSlot>[]) : [];
  } catch {
    return [];
  }
}

/** The Mics screen's save: the roster IS the saved list (removing a player removes them). */
function saveRoster(roster: PlayerSlot[]): void {
  try {
    localStorage.setItem(MIC_SLOTS_KEY, "[]");
  } catch {
    /* storage blocked */
  }
  saveMicSlots(roster);
  soloRoster = [{ ...roster[0] }];
}

/** Write a roster's slots back, leaving any saved slots beyond it untouched. */
function saveMicSlots(roster: PlayerSlot[]): void {
  const merged = loadMicSlots();
  roster.forEach((p, i) => {
    merged[i] = {
      name: p.name,
      deviceId: p.deviceId,
      gain: p.gain,
      sensitivity: p.sensitivity,
      monitor: p.monitor,
      monitorGain: p.monitorGain,
      outputDeviceId: p.outputDeviceId,
      deviceLabel: p.deviceLabel,
    };
  });
  try {
    localStorage.setItem(MIC_SLOTS_KEY, JSON.stringify(merged));
  } catch {
    /* storage blocked — the in-memory roster still holds the values */
  }
  mirrorSettings(); // durable copy → ~/.config/singify/settings.json
}

function loadPlayerSensitivities(): number[] {
  try {
    const raw = JSON.parse(localStorage.getItem(PLAYER_SENS_KEY) ?? "[]");
    return Array.isArray(raw) ? raw.filter((n) => typeof n === "number") : [];
  } catch {
    return [];
  }
}

/** The gate a newly created slot at index i starts from. */
function defaultSensitivityFor(i: number): number {
  return loadPlayerSensitivities()[i] ?? sensitivity;
}

function setSensitivity(next: number): void {
  sensitivity = Math.min(100, Math.max(0, Math.round(next)));
  try {
    localStorage.setItem(SENS_KEY, String(sensitivity));
    localStorage.setItem(SENS_SCALE_KEY, SENS_SCALE);
  } catch {
    /* storage blocked — keep the in-memory value */
  }
  const t = sensitivityToThreshold(sensitivity);
  // -/= is the blunt instrument: every singer's gate moves together.
  setActiveRoster(activeRoster().map((p) => ({ ...p, sensitivity })));
  setupRoster = setupRoster.map((p) => ({ ...p, sensitivity }));
  for (const m of mics) m?.setOptions({ rmsThreshold: t });
  for (const m of previewMics) m?.setOptions({ rmsThreshold: t });
  saveMicSlots(activeRoster());
  showReadout(`🎤 Sensitivity ${sensitivity}%`);
  if (visible) renderOverlay(); // move the gate marker on every live meter
}

// ── Load a chart by hand (no helper, no USDB account in singify) ────────────
//
// Pick an UltraStar .txt while a track plays: it's remembered FOR THAT TRACK in
// localStorage, so it loads by itself next time — and auto-sync times it, since
// that only needs Spotify's lyrics. This is the whole experience for an install
// without the helper (e.g. from the Marketplace); with the helper it still wins
// over a download, because you chose it. Nothing playing → a one-off load.

const MANUAL_CHART_CAP = 30; // charts are a few KB; leave Spotify its storage

function manualChartFor(uri: string): string | null {
  try {
    return localStorage.getItem(MANUAL_CHART_PREFIX + uri);
  } catch {
    return null;
  }
}

function rememberManualChart(uri: string, raw: string | null): void {
  try {
    const index = (JSON.parse(localStorage.getItem(MANUAL_CHART_INDEX_KEY) ?? "[]") as string[]).filter((u) => u !== uri);
    if (raw == null) localStorage.removeItem(MANUAL_CHART_PREFIX + uri);
    else {
      index.push(uri); // most recent last
      localStorage.setItem(MANUAL_CHART_PREFIX + uri, raw);
      while (index.length > MANUAL_CHART_CAP) localStorage.removeItem(MANUAL_CHART_PREFIX + index.shift()!);
    }
    localStorage.setItem(MANUAL_CHART_INDEX_KEY, JSON.stringify(index));
  } catch (err) {
    console.error("[singify] couldn't store the chart:", err); // full storage: still sings this time
  }
}

function loadLocalChart(): void {
  const input = document.createElement("input");
  input.type = "file";
  input.accept = ".txt,text/plain";
  input.onchange = async () => {
    const file = input.files?.[0];
    if (!file) return;
    const raw = await file.text();
    const problem = findChartProblem(raw);
    if (problem) {
      Spicetify.showNotification?.(
        `${file.name} isn't an UltraStar chart — line ${problem.line}: ${problem.why}` +
          (problem.text ? ` (“${problem.text}”)` : ""),
        true
      );
      return;
    }
    const song = parse(raw);
    currentSong = song;
    pickerCandidates = null;
    pickError = null;
    if (currentTrackId) {
      rememberManualChart(currentTrackId, raw);
      setFlag(NOCHART_PREFIX, currentTrackId, false);
      void runAutoSync(currentTrackId, song);
    } else {
      manualChart = true; // nothing playing: keep it until a song starts
    }
    if (!visible) setVisible(true);
    else renderOverlay();
    Spicetify.showNotification?.(
      `🎤 ${song.headers.artist} – ${song.headers.title} loaded${currentTrackId ? " — remembered for this track" : ""}`
    );
  };
  input.click();
}

// ── Overlay + render ─────────────────────────────────────────────────────────

let overlay: HTMLDivElement | null = null;
let root: { render(el: unknown): void; unmount(): void } | null = null;
let currentSong: ParsedSong | null = null;
let visible = false;
// Which screen the overlay shows. "sing" is the karaoke surface (Q / Quick Sing,
// today's behaviour); the rest are the session flow.
type Screen =
  | "home"
  | "sing"
  | "session-setup"
  | "competitive-setup"
  | "mic-setup"
  | "round-end"
  | "session-result"
  | "stats";
// NB: named `activeScreen`, NOT `screen`. Spicetify loads this bundle as a classic
// <script>, so a top-level `let screen` binds in the GLOBAL lexical scope and shadows
// window.screen for the entire page. Spotify's own hooks then run
// `"addEventListener" in screen`, hit our string instead of the Screen object, throw a
// TypeError mid-render, and blank the whole client. Keep UI state namespaced.
let activeScreen: Screen = "sing";

// Active multi-round session (null = just Quick Sing). setupRounds is the pending
// choice on the setup screen; lastRound + scoredTrackIds track round bookkeeping.
let session: Session | null = null;
let setupRounds = 5;
// Competitive mode: one shared mic, the SAME song replayed once per singer, then
// scores head-to-head. It rides the session engine (each singer = one round) with
// two twists — rounds advance by REPLAY not next-track, and the lone mic is
// relabelled to whoever's turn it is (see activePlayers/continueSession).
let competitiveMode = false;
let competitors: string[] = ["P1", "P2"];
let competitiveDevice: string | undefined;
/** A fresh roster slot, restored from whatever slot i last used. */
function newSlot(i: number, name: string): PlayerSlot {
  const saved = loadMicSlots()[i];
  return {
    name: saved?.name ?? name,
    deviceId: saved?.deviceId,
    gain: typeof saved?.gain === "number" ? saved.gain : 1,
    sensitivity:
      typeof saved?.sensitivity === "number" ? saved.sensitivity : defaultSensitivityFor(i),
    monitor: !!saved?.monitor,
    monitorGain: typeof saved?.monitorGain === "number" ? saved.monitorGain : 0.05,
    outputDeviceId: saved?.outputDeviceId,
    deviceLabel: saved?.deviceLabel,
  };
}

// One-time cleanup: an early build defaulted player 0's name to "You"; the roster
// is P1–P4 now. Rewrite a persisted "You" so it doesn't linger in saved slots
// (and re-mirror so settings.json is cleaned too). Runs before the rosters below
// read the slots, so they pick up the corrected name.
function migratePlayerNames(): void {
  const slots = loadMicSlots();
  let changed = false;
  slots.forEach((s, i) => {
    if (s && s.name === "You") {
      s.name = `P${i + 1}`;
      changed = true;
    }
  });
  if (!changed) return;
  try {
    localStorage.setItem(MIC_SLOTS_KEY, JSON.stringify(slots));
  } catch {
    /* storage blocked — the roster defaults to P1–P4 anyway */
  }
  mirrorSettings();
}
migratePlayerNames();

// THE mic roster — every saved player slot, edited on the Mics screen and used
// by every mode: Quick Sing = player 1, sessions = everyone, competitive = the
// names on player 1's mic. Survives restarts via settings.json.
function loadRoster(): PlayerSlot[] {
  const n = Math.max(1, Math.min(4, loadMicSlots().length));
  return Array.from({ length: n }, (_, i) => newSlot(i, `P${i + 1}`));
}
let setupRoster: PlayerSlot[] = loadRoster();
// Snapshot of the roster taken when a session starts (the setup screen can keep
// changing after). Solo/Quick-Sing uses a lone default-device "P1".
let sessionRoster: PlayerSlot[] = [newSlot(0, "P1")];
// Solo / Quick-Sing has a roster too, so its single mic gets the same live
// controls (gate, gain, device) the versus banner gives every player.
let soloRoster: PlayerSlot[] = [{ ...setupRoster[0] }];
// Audio input devices for the setup mic picker (populated when it opens).
let audioInputs: AudioInput[] = [];
// Output devices for the per-player monitor picker, and whether this engine can
// actually route to a chosen one (else monitoring only reaches the default out).
let audioOutputs: AudioOutput[] = [];
const monitorRoutingSupported = outputRoutingSupported();
let lastRound: RoundResult | null = null;
let scoredTrackIds = new Set<string>(); // one round per distinct track per session
// Playlist picker on the setup screen: the user's playlists + load state.
let playlists: PlaylistRef[] = [];
let playlistsLoading = false;
// Set when a chart is loaded manually (L hotkey) instead of resolved from USDB —
// lets you sing along in Spotify without a USDB account. While set, songchange
// won't overwrite the chart (reload the client to go back to auto-resolve).
let manualChart = false;

// Round history for the 📊 Stats screen — loaded from the helper when it opens.
let statRounds: StatRound[] = [];
// True when that load couldn't reach the helper (history may exist on disk).
let statsHelperDown = false;

// Picker state — set when resolveForTrack returns candidates to choose from.
let currentTrackId: string | null = null;
// True while a chart lookup for the current track is in flight — lets the
// session no-chart card distinguish "still looking" from "searched, none found".
let resolving = false;
// Set when the last lookup failed because the helper was unreachable (fetch
// refused). The overlay's no-chart surface reads this to explain the REAL reason
// — "the helper isn't running" — instead of blaming the track. It's the actual
// cause even for cached songs, since the cache lives behind the helper.
let helperDown = false;

/**
 * Did this resolve error mean the helper is genuinely unreachable? A fetch that
 * can't reach the helper throws TypeError ("Failed to fetch") — the first-run
 * "helper isn't running" case, which the in-overlay caution covers, so we stay
 * quiet. But a real code bug in the resolve path throws TypeError too, and
 * silently blaming the helper would bury it. So on a TypeError we probe /health:
 * unreachable ⇒ truly down (stay quiet); reachable ⇒ it was our bug (surface it).
 */
async function helperIsUnreachable(err: unknown): Promise<boolean> {
  if (!(err instanceof TypeError)) return false; // helper answered with an error
  return (await helperHealth()) === null; // TypeError + no /health ⇒ truly down
}

let pickerQuery: { artist?: string; title?: string } | null = null;
let pickerCandidates: USDBSong[] | null = null;
let pickPending: number | null = null;
let pickError: string | null = null;

// One entry per slot of the ACTIVE ROSTER, index-aligned to it; null means that
// player's device failed to open while the others carried on. Empty = mic off.
// Keeping the indices aligned is what lets a per-player control (gain, gate,
// device) address one singer, and keeps colours pinned to roster position even
// when a mic in the middle fails. `mics` is not a Window global (unlike
// `screen`), so it's safe at module scope; see the activeScreen note above.
let mics: (MicPitch | null)[] = [];
// Live preview mics on the setup screen — one per roster slot — so you can tune
// gain + gate against a moving meter BEFORE the session starts. Parallel to
// setupRoster; stopped when the session begins or the setup screen is left.
let previewMics: (MicPitch | null)[] = [];

function ensureOverlay(): HTMLDivElement {
  if (overlay) return overlay;
  overlay = document.createElement("div");
  overlay.id = "singify-overlay";
  Object.assign(overlay.style, {
    position: "fixed",
    inset: "0",
    zIndex: "999",
    // No backdrop blur — a full-screen blur re-ran every frame. The background
    // itself is set by applyBackdrop (solid, or dimmed in see-through mode).
    background: "rgb(10, 10, 14)",
    display: "none",
  } as CSSStyleDeclaration);
  document.body.appendChild(overlay);

  const rd = Spicetify.ReactDOM;
  if (rd.createRoot) {
    root = rd.createRoot(overlay);
  } else if (rd.render) {
    // Legacy ReactDOM.render shim.
    root = {
      render: (el: unknown) => rd.render!(el, overlay!),
      unmount: () => {},
    };
  }
  return overlay;
}

/**
 * Every screen the overlay shows goes through here, so UI_SCALE is applied in
 * exactly one place. The wrapper divides its own width and height back out of
 * the scale so it still covers the viewport after `zoom` shrinks it.
 */
let layoutVersion = 0;

// ── See-through stage (V) ────────────────────────────────────────────────────
//
// Normally Spotify's page is HIDDEN under the overlay: its library and carousels
// keep ~300 CSS animations running unseen (measured 29 → 59 fps on hiding it).
// See-through keeps the page — and a playing music video — visible behind a
// dimmed background, with the page's CSS animations paused instead. Measured
// with a video behind it: 57 fps solid vs 56 see-through.

const SEE_THROUGH_DIM = 0.6;
let seeThrough = (() => {
  try {
    return localStorage.getItem(SEE_THROUGH_KEY) === "1";
  } catch {
    return false;
  }
})();

// In see-through mode the stage spans the full width but stays BETWEEN Spotify's
// top bar and playbar, so both remain usable. (Fitting it to the video picture
// was fragile: the full-screen player lays the video out differently, and the
// sidebar's small video got picked up.) Bars hidden → full screen.
let placeTimer = 0;
let placedKey = "";

/** A video big enough to sing over is showing — not the sidebar's small one. */
function bigVideoShowing(): boolean {
  const area = window.innerWidth * window.innerHeight;
  for (const v of Array.from(document.querySelectorAll("#main video") as NodeListOf<HTMLVideoElement>)) {
    const r = v.getBoundingClientRect();
    if (r.width * r.height >= area / 4 && v.readyState >= 2) return true;
  }
  return false;
}

function visibleRect(sel: string): DOMRect | null {
  const el = document.querySelector(sel);
  const r = el?.getBoundingClientRect();
  return r && r.width > 0 && r.height > 0 ? r : null;
}

function placeOverlay(): void {
  if (!overlay) return;
  let top = 0;
  let bottom = window.innerHeight;
  if (visible && seeThrough) {
    const bar = visibleRect(".Root__globalNav, .Root__top-bar");
    const play = visibleRect(".Root__now-playing-bar");
    if (bar && bar.bottom < window.innerHeight / 3) top = bar.bottom;
    if (play && play.top > (window.innerHeight * 2) / 3) bottom = play.top;
  }
  // Solid unless a real video is behind — over Spotify's busy pages the
  // dimmed background made lyrics hard to read.
  const through = visible && seeThrough;
  const dim = through && bigVideoShowing();
  const key = through ? `${Math.round(top)},${Math.round(bottom)},${dim}` : "full";
  if (key === placedKey) return; // nothing changed — leave the layout alone
  placedKey = key;
  Object.assign(
    overlay.style,
    through
      ? { inset: "auto", left: "0", right: "0", top: `${top}px`, height: `${bottom - top}px` }
      : // Full screen, follows resizes. `inset` must be the LAST edge write:
        // Object.assign applies keys in order, so clearing left/right/top after
        // it wiped three of its four edges and left a shrink-to-fit box pinned
        // bottom-left. `inset: "0"` already overwrites the see-through edges.
        { height: "", inset: "0" },
    { background: dim ? `rgba(10, 10, 14, ${SEE_THROUGH_DIM})` : "rgb(10, 10, 14)" }
  );
}

function applyBackdrop(): void {
  const spotifyMain = document.getElementById("main");
  const through = visible && seeThrough;
  if (spotifyMain) spotifyMain.style.display = visible && !seeThrough ? "none" : "";
  clearInterval(placeTimer);
  placedKey = "";
  placeOverlay(); // after #main is shown — its bars and video need a layout to measure
  // Follow resizes, bars appearing (leaving full-screen video) and track changes.
  if (through) placeTimer = window.setInterval(placeOverlay, 500);
  let pause = document.getElementById("singify-pause-page") as HTMLStyleElement | null;
  if (!pause) {
    pause = document.createElement("style");
    pause.id = "singify-pause-page";
    document.head.appendChild(pause);
  }
  // The video is a <video>, not a CSS animation, so it keeps playing.
  // Themes (Catppuccin) paint the video's pillarbox bars in their own colour;
  // black reads as part of the picture, like vanilla Spotify.
  pause.textContent = through
    ? "#main *,#main *::before,#main *::after{animation-play-state:paused!important;transition:none!important}" +
      "#main video{background:#000!important}"
    : "";
}

function toggleSeeThrough(): void {
  seeThrough = !seeThrough;
  try {
    localStorage.setItem(SEE_THROUGH_KEY, seeThrough ? "1" : "0");
  } catch {
    /* keep the in-memory value */
  }
  mirrorSettings();
  applyBackdrop();
  showReadout(seeThrough ? "See-through on — the video plays behind the stage" : "See-through off", 2000);
}

// One Back button for every menu screen, always in the same spot (where Stats
// had its own), so backing out never means hunting for it.
const BACK_BTN_STYLE = {
  position: "absolute",
  top: 28,
  right: 36,
  zIndex: 30,
  background: "rgba(10,10,14,0.6)",
  color: "rgba(255,255,255,0.75)",
  border: "1px solid rgba(255,255,255,0.18)",
  borderRadius: 28,
  padding: "11px 25px",
  font: "600 20px system-ui, sans-serif",
  cursor: "pointer",
};

function renderScaled(el: unknown, onBack?: () => void): void {
  if (!root) return;
  const React = Spicetify.React;
  if (onBack) {
    el = React.createElement(
      "div",
      { style: { position: "relative", height: "100%" } },
      el as never,
      React.createElement("button", { onClick: onBack, style: BACK_BTN_STYLE }, "← Back")
    );
  }
  root.render(
    React.createElement(
      "div",
      {
        key: `layout${layoutVersion}`, // bumped by Ctrl+0 so every handle re-reads its size
        style: { zoom: UI_SCALE, width: "100%", height: "100%" },
      },
      el as never
    )
  );
}

function renderOverlay(): void {
  if (!root) return;
  const React = Spicetify.React;

  if (activeScreen === "home") {
    const item = Spicetify.Player.data?.item ?? Spicetify.Player.data?.track;
    const track = item
      ? { artist: item.artists?.[0]?.name ?? "", title: item.name ?? "" }
      : null;
    renderScaled(
      React.createElement(
        "div",
        { style: { display: "flex", alignItems: "center", justifyContent: "center", height: "100%" } },
        React.createElement(
        Resizable,
        { id: "menu" },
        React.createElement(HomeMenu, {
        track,
        onQuickSing: () => {
          if (!session) startQuickSession();
          activeScreen = "sing";
          renderOverlay();
        },
        onStartSession: openSessionSetup,
        onCompetitive: openCompetitive,
        onStats: openStats,
        onMics: () => openMicSetup("home"),
        micStatus: micStatusLine(),
      })
      )
      ),
      // Back from the menu: to the song if a session is running, else close.
      () => {
        if (session) {
          activeScreen = "sing";
          renderOverlay();
        } else setVisible(false);
      }
    );
    return;
  }

  if (activeScreen === "stats") {
    renderScaled(
      React.createElement(StatsScreen, {
        rounds: statRounds,
        helperDown: statsHelperDown,
      }),
      () => {
        activeScreen = "home";
        renderOverlay();
      }
    );
    return;
  }

  if (activeScreen === "competitive-setup") {
    const song = currentSong
      ? {
          title: currentSong.headers.title || currentTitle(),
          artist: currentSong.headers.artist || currentArtist(),
        }
      : null;
    renderScaled(
      React.createElement(CompetitiveSetup, {
        players: competitors,
        difficulty,
        devices: audioInputs,
        deviceId: competitiveDevice,
        track: song,
        onName: (i: number, name: string) => {
          competitors = competitors.map((p, j) => (j === i ? name : p));
          renderOverlay();
        },
        onAdd: () => {
          if (competitors.length < 4) {
            competitors = [...competitors, `P${competitors.length + 1}`];
            renderOverlay();
          }
        },
        onRemove: (i: number) => {
          if (competitors.length > 2) {
            competitors = competitors.filter((_, j) => j !== i);
            renderOverlay();
          }
        },
        onDifficulty: setDifficulty,
        onDevice: (id: string | undefined) => {
          competitiveDevice = id;
          renderOverlay();
        },
        onStart: startCompetitive,
      }),
      () => {
        activeScreen = "home";
        renderOverlay();
      }
    );
    return;
  }

  if (activeScreen === "mic-setup") {
    const update = (i: number, patch: Partial<PlayerSlot>) => {
      setupRoster = setupRoster.map((p, j) => (j === i ? { ...p, ...patch } : p));
      saveRoster(setupRoster);
    };
    renderScaled(
      React.createElement(MicSetup, {
        players: setupRoster,
        devices: audioInputs,
        levelFor: previewLevel,
        onName: (i: number, name: string) => {
          update(i, { name });
          renderOverlay();
        },
        onDevice: (i: number, deviceId: string | undefined) => {
          // Remember the NAME too, so the mic is found again if its ID changes.
          const deviceLabel = audioInputs.find((d) => d.deviceId === deviceId)?.label;
          update(i, { deviceId, deviceLabel });
          void startPreviewMic(i); // rebind this slot's preview to the new device
          renderOverlay();
        },
        onGain: (i: number, gain: number) => {
          update(i, { gain });
          previewMics[i]?.setGain(gain); // live — no restart
          renderOverlay();
        },
        onSensitivity: (i: number, n: number) => {
          update(i, { sensitivity: n });
          previewMics[i]?.setOptions({ rmsThreshold: sensitivityToThreshold(n) });
          renderOverlay();
        },
        onAddPlayer: () => {
          if (setupRoster.length >= 4) return;
          setupRoster = [...setupRoster, newSlot(setupRoster.length, `P${setupRoster.length + 1}`)];
          saveRoster(setupRoster);
          void startPreviewMic(setupRoster.length - 1);
          renderOverlay();
        },
        onRemovePlayer: (i: number) => {
          if (setupRoster.length <= 1) return;
          previewMics[i]?.stop();
          previewMics = previewMics.filter((_, j) => j !== i);
          setupRoster = setupRoster.filter((_, j) => j !== i);
          saveRoster(setupRoster);
          renderOverlay();
        },
      }),
      () => {
        stopPreviews();
        activeScreen = micBackTo;
        if (activeScreen === "session-setup") void loadDevices();
        renderOverlay();
      }
    );
    return;
  }

  if (activeScreen === "session-setup") {
    renderScaled(
      React.createElement(SessionSetup, {
        playlists,
        loadingPlaylists: playlistsLoading,
        current: currentContextPlaylist(),
        onStartPlaylist: (ref: PlaylistRef) => void startPlaylistSession(ref),
        rounds: setupRounds,
        onRounds: (n: number) => {
          setupRounds = n;
          renderOverlay();
        },
        difficulty,
        onDifficulty: setDifficulty,
        players: setupRoster,
        devices: audioInputs,
        onEditMics: () => openMicSetup("session-setup"),
        onStart: startSession,
        micOn: micsActive(),
      }),
      () => {
        stopPreviews();
        activeScreen = "home";
        renderOverlay();
      }
    );
    return;
  }

  if (activeScreen === "round-end" && session && lastRound) {
    renderScaled(
      React.createElement(RoundEnd, {
        justFinished: lastRound,
        roundNumber: session.rounds.length,
        target: session.targetRounds,
        sessionTotal: sessionTotal(),
        onContinue: continueSession,
        upNext: upNext(session),
      })
    );
    return;
  }

  if (activeScreen === "session-result" && session) {
    renderScaled(
      React.createElement(SessionResultScreen, {
        summary: summarize(session),
        onDone: finishSession,
        onSave: () =>
          Spicetify.showNotification?.("Saving sessions as playlists is coming next 💾"),
      })
    );
    return;
  }

  // activeScreen === "sing": the karaoke surface (chart / picker / no-chart), wrapped
  // in the session HUD when a session is running.
  const singContent = currentSong
    ? React.createElement(KaraokeView, {
        song: currentSong,
        getPositionMs: getCurrentMs,
        players: activePlayers(), // one entry per live mic — N in a versus session
        onReplay,
        onComplete: session ? onRoundComplete : undefined, // sessions record + advance
        resetToken: scoreResetToken,
        difficulty,
        nowLineNudge,
        fullscreen: true,
      })
    : pickerCandidates
      ? React.createElement(SongPicker, {
          candidates: pickerCandidates,
          query: pickerQuery ?? undefined,
          pendingId: pickPending,
          error: pickError,
          onPick,
          onCancel,
        })
      : session
        ? React.createElement(
            "div",
            { style: { display: "flex", alignItems: "center", justifyContent: "center", height: "100%" } },
            React.createElement(
            Resizable,
            { id: "nochart" },
            React.createElement(NoChartInSession, {
              title: currentTitle(),
              artist: currentArtist(),
              onSkip: skipRound,
              onReChoose: () => void reSearch(),
              searched: !resolving,
              helperDown,
              onLoadFile: loadLocalChart,
            })
            )
          )
        : React.createElement(NoChartInSession, {
            title: currentTitle(),
            artist: currentArtist(),
            onSkip: () => (Spicetify.Player as { next?: () => void }).next?.(),
            onReChoose: () => void reSearch(),
            searched: !resolving,
            helperDown,
            onLoadFile: loadLocalChart,
          });

  // Live level meters ride over the karaoke surface in BOTH modes as one centred
  // banner, so a singer can watch their level against the gate mid-song. A
  // session adds its own HUD (round/total/buttons) beside it, top-left.
  // Index-aligned to the active roster; a slot whose device failed is dropped so
  // the banner only shows strips you can actually watch move.
  const hudMics = activeRoster()
    .map((p, i) => ({ ...p, index: i, pitch: mics[i] }))
    .filter((e) => e.pitch)
    .map((e) => ({ ...e, getLevel: () => e.pitch?.level() ?? 0 }));
  const micBanner = hudMics.length
    ? React.createElement(MicOverlay, {
        mics: hudMics,
        devices: audioInputs,
        outputs: audioOutputs,
        routingSupported: monitorRoutingSupported,
        onGain: (i: number, gain: number) => setPlayerGain(hudMics[i]?.index ?? i, gain),
        onSensitivity: (i: number, n: number) =>
          setPlayerSensitivity(hudMics[i]?.index ?? i, n),
        onDevice: (i: number, deviceId: string | undefined) =>
          void setPlayerDevice(hudMics[i]?.index ?? i, deviceId),
        onMonitor: (i: number, on: boolean) => setPlayerMonitor(hudMics[i]?.index ?? i, on),
        onMonitorGain: (i: number, gain: number) =>
          setPlayerMonitorGain(hudMics[i]?.index ?? i, gain),
        onOutput: (i: number, deviceId: string | undefined) =>
          setPlayerOutput(hudMics[i]?.index ?? i, deviceId),
      })
    : null;

  // What you're singing, for the middle of the top row. Spotify's metadata is
  // the authority on what's PLAYING; the chart's headers are the fallback for a
  // manually loaded file where the client has nothing useful.
  const nowPlaying = currentSong
    ? React.createElement(NowPlaying, {
        title: currentTitle() || currentSong.headers.title || "",
        artist: currentArtist() || currentSong.headers.artist || "",
      })
    : null;

  const hud = session
    ? React.createElement(SessionHud, {
        round: Math.min(session.rounds.length + 1, session.targetRounds),
        target: session.targetRounds,
        totals: sessionTotals(),
        micsOn: micsActive(),
        onSkip: skipRound,
        onEnd: endSession,
        onResetScores: resetScores,
        onRestartSong: restartSong,
        autoSkip: autoSkipNoChart,
        onAutoSkip: setAutoSkip,
        punched: currentTrackId != null && isPunched(currentTrackId),
        onPunched: togglePunched,
        sourceName: session.playlistName,
      })
    : null;

  // The stage's top row: session HUD left, the track dead centre, mic banner
  // right. A minmax(0,1fr) / auto / minmax(0,1fr) grid, so the middle cell is
  // screen-centred however wide the other two grow — and the EMPTY cells still
  // have to be rendered, or the centre would drift to fill the gap.
  const topRow =
    hud || nowPlaying || micBanner
      ? React.createElement(
          "div",
          {
            style: {
              position: "absolute",
              top: 24,
              left: 24,
              right: 24,
              zIndex: 6,
              display: "grid",
              gridTemplateColumns: "minmax(0, 1fr) auto minmax(0, 1fr)",
              alignItems: "start",
              gap: 24,
            },
          },
          // Each element carries its own resize handle (resizable.tsx), so FHD and
          // 4K can each get a layout that reads right.
          React.createElement(
            "div",
            { style: { minWidth: 0, display: "flex" } },
            hud && React.createElement(Resizable, { id: "hud" }, hud)
          ),
          React.createElement(
            "div",
            { style: { minWidth: 0 } },
            nowPlaying && React.createElement(Resizable, { id: "nowplaying" }, nowPlaying)
          ),
          React.createElement(
            "div",
            { style: { minWidth: 0, display: "flex", justifyContent: "flex-end" } },
            micBanner && React.createElement(Resizable, { id: "mics" }, micBanner)
          )
        )
      : null;

  if (topRow) {
    renderScaled(
      React.createElement(
        "div",
        { style: { position: "relative", height: "100%" } },
        topRow,
        singContent
      )
    );
    return;
  }

  renderScaled(singContent);
}

function setVisible(next: boolean): void {
  visible = next;
  const el = ensureOverlay();
  el.style.display = visible ? "block" : "none";
  // Hide Spotify's own page while the overlay covers it. Its library, carousels
  // and image fades keep ~300 CSS animations running unseen, and the browser
  // re-layerizes them every frame — measured 29 → 59 fps avg on hiding it.
  applyBackdrop();
  if (visible) {
    renderOverlay();
    if (fpsWanted) startFps(); // debug frame-time readout, auto-shown while playing
  } else {
    stopFps();
    stopPreviews(); // closing the overlay releases any setup preview mics
  }
}

// Q → the karaoke surface (Quick Sing); toggles closed if already there.
function openSing(): void {
  if (visible && activeScreen === "sing") {
    setVisible(false);
    return;
  }
  if (!session) startQuickSession();
  activeScreen = "sing";
  setVisible(true);
}

/**
 * Singing on a song with nothing set up → a 1-player session right away, so the
 * HUD (skip, end, restart, scores) and a live mic are there from the start.
 * Player 1 is the first saved slot — its name, mic, gain and gate. Open-ended:
 * it runs until End, which shows the results.
 */
function startQuickSession(): void {
  const p1 = setupRoster[0] ?? newSlot(0, "P1");
  session = createSession(Infinity, [p1.name]);
  sessionRoster = [{ ...p1 }];
  scoredTrackIds = new Set();
  lastRound = null;
  stopPreviews();
  if (micsActive()) stopMics(true);
  void startMics();
}

// K / Topbar button → the session menu; toggles closed if already there.
function openHome(): void {
  if (visible && activeScreen === "home") {
    setVisible(false);
    return;
  }
  activeScreen = "home";
  setVisible(true);
}

// 📊 Stats — show the screen immediately (empty), then fill it once the round
// history comes back from the helper (async; empty state if it's not running).
function openStats(): void {
  activeScreen = "stats";
  setVisible(true);
  void loadStatRounds().then(({ rounds, reachable }) => {
    statRounds = rounds;
    statsHelperDown = !reachable;
    if (activeScreen === "stats") renderOverlay();
  });
}

// ── Sessions (multi-round) ───────────────────────────────────────────────────

/** Per-player running totals across completed rounds, in roster order. */
function sessionTotals(): { name: string; total: number }[] {
  return session
    ? summarize(session).players.map((p) => ({ name: p.player, total: p.total }))
    : [];
}

/** Running score across the rounds completed so far (headline player). */
function sessionTotal(): number {
  return session
    ? session.rounds.reduce((sum, r) => sum + (r.scores[0]?.total ?? 0), 0)
    : 0;
}

/** Open the setup screen and (re)load playlists + input devices in the background. */
function openSessionSetup(): void {
  activeScreen = "session-setup";
  renderOverlay();
  void loadPlaylists();
  void loadDevices();
}

let micBackTo: Screen = "home";

/** The Mics screen; Back returns to wherever it was opened from. */
function openMicSetup(from: Screen): void {
  micBackTo = from;
  activeScreen = "mic-setup";
  renderOverlay();
  void loadDevices();
}

/** One line for the menu card: who sings on what, and whether anything's unplugged. */
function micStatusLine(): string {
  const names = setupRoster.map((p) => p.name).join(" · ");
  const missing = setupRoster.filter((p) => !micConnected(p, audioInputs)).length;
  return missing ? `${names} — ⚠ ${missing} not connected` : names;
}

/** Open the competitive lobby (one mic, same song, take turns). */
function openCompetitive(): void {
  // Default the singers and the shared mic from the roster, so a duel needs no setup.
  if (competitors.every((n, i) => n === `P${i + 1}`) && setupRoster.length > 1) {
    competitors = setupRoster.map((p) => p.name);
  }
  if (competitiveDevice === undefined) competitiveDevice = setupRoster[0]?.deviceId;
  activeScreen = "competitive-setup";
  renderOverlay();
  void loadDevices();
}

/** Start a competitive duel over the CURRENT song. Needs a resolved chart. */
function startCompetitive(): void {
  if (!currentSong || !currentTrackId) {
    Spicetify.showNotification?.("Play a song with a chart first, then start the duel", true);
    return;
  }
  const names = competitors.map((n, i) => n.trim() || `P${i + 1}`);
  session = createSession(names.length, names);
  competitiveMode = true;
  // One shared mic for everyone; activePlayers() relabels it each turn.
  sessionRoster = [
    {
      name: names[0],
      deviceId: competitiveDevice,
      gain: 1,
      sensitivity,
      monitor: false,
      monitorGain: 0.05,
      outputDeviceId: undefined,
    },
  ];
  scoredTrackIds = new Set();
  lastRound = null;
  stopPreviews();
  if (micsActive()) stopMics(true);
  void startMics();
  onReplay(); // singer 1 starts from the top
  scoreResetToken++;
  activeScreen = "sing";
  renderOverlay();
}

/**
 * Populate the input-device list for the setup mic picker. Browsers withhold
 * device labels until one mic grant, so prime a throwaway getUserMedia first —
 * this also pre-authorises, so starting the session won't re-prompt.
 */
async function loadDevices(): Promise<void> {
  try {
    const s = await navigator.mediaDevices.getUserMedia({ audio: true });
    for (const t of s.getTracks()) t.stop();
  } catch (err) {
    console.error("[singify] mic permission for device list denied:", err);
  }
  audioInputs = await enumerateInputs();
  audioOutputs = await enumerateOutputs();
  // A saved mic whose ID changed (profile reset, re-plug on some systems) is
  // found again by its name — and the new ID saved.
  let refound = false;
  setupRoster = setupRoster.map((p) => {
    if (!p.deviceId || !p.deviceLabel || audioInputs.some((d) => d.deviceId === p.deviceId)) return p;
    const byName = audioInputs.find((d) => d.label === p.deviceLabel);
    if (!byName) return p;
    refound = true;
    return { ...p, deviceId: byName.deviceId };
  });
  if (refound) saveRoster(setupRoster);
  if (activeScreen === "mic-setup") void startPreviews(); // live meters need a running mic per slot
  if (activeScreen === "mic-setup" || activeScreen === "session-setup" || activeScreen === "home") renderOverlay();
}

// ── Setup-screen mic previews ────────────────────────────────────────────────
// One live mic per roster slot while the setup screen is open, so the meters
// move and gain/gate can be tuned before the session. Stopped on Start/Cancel.

/** (Re)start the preview mic for roster slot i on its current device + gain. */
async function startPreviewMic(i: number): Promise<void> {
  const p = setupRoster[i];
  if (!p) return;
  previewMics[i]?.stop();
  try {
    previewMics[i] = await startMicPitch({
      deviceId: p.deviceId,
      gain: p.gain,
      rmsThreshold: sensitivityToThreshold(p.sensitivity),
    });
  } catch (err) {
    console.error(`[singify] preview mic for ${p.name} failed:`, err);
    previewMics[i] = null;
  }
  if (activeScreen === "mic-setup") renderOverlay();
}

/** Start a preview mic for every roster slot. */
async function startPreviews(): Promise<void> {
  stopPreviews();
  previewMics = new Array(setupRoster.length).fill(null);
  await Promise.all(setupRoster.map((_, i) => startPreviewMic(i)));
}

/** Stop and drop all preview mics. */
function stopPreviews(): void {
  for (const m of previewMics) m?.stop();
  previewMics = [];
}

/** Live level (0..~0.4) for slot i's preview mic — feeds the setup meter. */
function previewLevel(i: number): number {
  return previewMics[i]?.level() ?? 0;
}

async function loadPlaylists(): Promise<void> {
  playlistsLoading = true;
  if (activeScreen === "session-setup") renderOverlay();
  try {
    const [list, recents] = await Promise.all([fetchPlaylists(), fetchSpotifyRecents()]);
    playlists = sortByRecentlySung(list, readPlaylistPlayed(), recents);
  } finally {
    playlistsLoading = false;
    if (activeScreen === "session-setup") renderOverlay();
  }
}

/** Start a fresh FREE-PLAY session: N rounds off whatever's queued. */
function startSession(): void {
  session = createSession(setupRounds, setupRoster.map((p) => p.name));
  sessionRoster = setupRoster.map((p) => ({ ...p }));
  scoredTrackIds = new Set();
  lastRound = null;
  // A scored session needs a mic per player; (re)bind to the roster's devices.
  stopPreviews(); // leaving setup — drop preview mics before the real ones
  if (micsActive()) stopMics(true);
  void startMics();
  activeScreen = "sing";
  renderOverlay();
}

/**
 * Start a session sourced from a playlist: fetch its tracks, bind the round
 * count to them, start playback from the top, and sing. Advancing rounds
 * (continue/skip) rides Spotify's own playlist ordering via Player.next().
 */
function readPlaylistPlayed(): Record<string, number> {
  try {
    return JSON.parse(localStorage.getItem(PLAYLIST_PLAYED_KEY) ?? "{}") as Record<string, number>;
  } catch {
    return {};
  }
}

/** Remember when this playlist was last sung, so it lists first next time. */
function markPlaylistPlayed(uri: string): void {
  const played = readPlaylistPlayed();
  played[uri] = Date.now();
  try {
    localStorage.setItem(PLAYLIST_PLAYED_KEY, JSON.stringify(played));
  } catch {
    return;
  }
  mirrorSettings();
}

async function startPlaylistSession(ref: PlaylistRef): Promise<void> {
  Spicetify.showNotification?.(`Loading “${ref.name}”…`);
  const tracks = await fetchPlaylistTracks(ref.uri);
  if (tracks.length === 0) {
    Spicetify.showNotification?.(`“${ref.name}” has no playable tracks`, true);
    return;
  }
  session = createSessionFromPlaylist(ref.name, tracks, setupRoster.map((p) => p.name));
  markPlaylistPlayed(ref.uri);
  sessionRoster = setupRoster.map((p) => ({ ...p }));
  scoredTrackIds = new Set();
  lastRound = null;
  stopPreviews(); // leaving setup — drop preview mics before the real ones
  if (micsActive()) stopMics(true);
  void startMics();
  activeScreen = "sing";
  renderOverlay();
  // Kick Spotify into the playlist from track 1; songchange re-renders with the
  // resolved chart. If playback couldn't start, we still show the sing screen —
  // the user can hit play themselves.
  const ok = await playPlaylist(ref.uri);
  if (!ok) {
    Spicetify.showNotification?.(
      "Couldn't auto-start the playlist — press play to begin",
      true
    );
  }
}

/** Which roster slot (hence which mic) produced a given round score. Scores from
 *  KaraokeView carry id `mic<i>`, indexing straight back into the active roster. */
function rosterSlotForScore(s: PlayerRoundScore): PlayerSlot | undefined {
  const m = s.id.match(/^mic(\d+)$/);
  if (m) return activeRoster()[Number(m[1])];
  return activeRoster().find((p) => p.name === s.name);
}

/** Human-readable mic label for a slot (resolved device name, or the default). */
function micLabelFor(slot: PlayerSlot | undefined): string {
  if (!slot?.deviceId) return "Default mic";
  return audioInputs.find((d) => d.deviceId === slot.deviceId)?.label ?? "Custom mic";
}

/** Fired by KaraokeView when a song finishes while scoring — records the round.
 *  scores has one entry (hotseat, this round's singer) or N (versus). */
function onRoundComplete(scores: PlayerRoundScore[]): void {
  if (!session || !currentSong || !currentTrackId) return;
  // Competitive replays the SAME track once per singer, so the one-round-per-track
  // guard is skipped there; every other session counts a track at most once.
  if (!competitiveMode && scoredTrackIds.has(currentTrackId)) return;
  if (scores.length === 0) return;
  // A round that never got through half the song (a seek to the end, an instant
  // "sing again") isn't a performance — it counts nowhere, not even this session.
  const reached = Math.max(...scores.map((s) => s.score.notesReached / Math.max(1, s.score.notesTotal)));
  if (reached < 0.5) return;
  if (!competitiveMode) scoredTrackIds.add(currentTrackId);

  // Persist the round for cross-session stats — each singer tagged with the mic
  // (device + gain + gate) they sang on, so gear can be compared over time.
  recordStatRound({
    t: Date.now(),
    title: currentSong.headers.title,
    artist: currentSong.headers.artist,
    difficulty,
    players: scores.map((s) => {
      const slot = rosterSlotForScore(s);
      return {
        name: s.name,
        score: s.score.total,
        device: micLabelFor(slot),
        gain: slot?.gain ?? 1,
        sensitivity: slot?.sensitivity ?? sensitivity,
      };
    }),
  });
  const r = roundFromScores(
    currentSong.headers.title,
    currentSong.headers.artist,
    scores.map((s) => ({ player: s.name, score: s.score }))
  );
  session = recordRound(session, r);
  lastRound = r;
  if (competitiveMode) {
    // Freeze at the song's end so Spotify can't auto-advance off the duel track
    // while the score screen is up; continueSession seek(0)s + resumes next singer.
    try {
      (Spicetify.Player as { pause?: () => void }).pause?.();
    } catch (err) {
      console.error("[singify] competitive pause failed:", err);
    }
  }
  activeScreen = isComplete(session) ? "session-result" : "round-end";
  renderOverlay();
}

/** From RoundEnd — advance to the next singer. Competitive replays the SAME song
 *  (seek 0 + resume); a normal session nudges Spotify to the next track. */
/**
 * Advance Spotify's own queue — how non-competitive sessions move between rounds.
 * Player.next can be missing or throw on some clients; a bare `next?.()` would
 * then no-op silently and leave the Continue/Skip button dead. Say so with a
 * toast instead, so the user knows to hit Spotify's own Next. `what` names the
 * action for the message.
 */
function advanceQueue(what: string): void {
  const next = (Spicetify.Player as { next?: () => void }).next;
  if (!next) {
    Spicetify.showNotification?.(`Couldn't ${what} — use Spotify's Next`, true);
    return;
  }
  try {
    next();
  } catch (err) {
    console.error(`[singify] ${what} failed:`, err);
    Spicetify.showNotification?.(`Couldn't ${what} — use Spotify's Next`, true);
  }
}

function continueSession(): void {
  if (competitiveMode) {
    onReplay(); // seek(0) — the next singer takes the same track
    const play = (Spicetify.Player as { play?: () => void }).play;
    try {
      if (!play) throw new Error("Player.play unavailable");
      play();
    } catch (err) {
      console.error("[singify] competitive resume failed:", err);
      Spicetify.showNotification?.("Couldn't restart the track — press play", true);
    }
    scoreResetToken++; // fresh scored attempt for the next singer
    activeScreen = "sing";
    renderOverlay();
    return;
  }
  advanceQueue("continue the session");
}

// ── Auto-skip chartless tracks (sessions) ───────────────────────────────────
//
// A 79-track playlist is full of songs USDB has never seen. With this on a
// session hops straight past them instead of parking on the no-chart card. Only
// a genuine "nothing found" triggers it — a picker means we DID find candidates,
// which is a choice worth stopping for.
let autoSkipNoChart = localStorage.getItem(AUTOSKIP_KEY) === "1";
// Without a cap, a long chartless stretch would race through the whole playlist
// in seconds. After this many misses in a row, switch the toggle back off so the
// stop is VISIBLE in the HUD rather than being invisible internal state.
const AUTOSKIP_LIMIT = 20;
let autoSkipStreak = 0;

function setAutoSkip(on: boolean): void {
  autoSkipNoChart = on;
  autoSkipStreak = 0;
  try {
    localStorage.setItem(AUTOSKIP_KEY, on ? "1" : "0");
  } catch {
    /* storage blocked — keep the in-memory value */
  }
  mirrorSettings();
  if (visible) renderOverlay();
}

/** From the HUD "Skip" — don't count this song; play another. Slot stays open.
 *  Competitive has only one song, so "skip" just restarts the current singer. */
function skipRound(): void {
  if (competitiveMode) {
    onReplay();
    scoreResetToken++;
    if (visible) renderOverlay();
    return;
  }
  advanceQueue("skip this song");
}

/** From the HUD "End" — finish early: show results if any rounds ran, else bail. */
function endSession(): void {
  if (session && session.rounds.length > 0) {
    activeScreen = "session-result";
  } else {
    session = null;
    competitiveMode = false;
    activeScreen = "home";
  }
  renderOverlay();
}

/** Close out a finished session and return to the menu. */
function finishSession(): void {
  session = null;
  lastRound = null;
  scoredTrackIds = new Set();
  competitiveMode = false;
  activeScreen = "home";
  renderOverlay();
}

// ── Song resolution ──────────────────────────────────────────────────────────

/** The track Spotify is currently on (item / track alias), or null. */
function currentItem(): SpicetifyTrackItem | null {
  return Spicetify.Player.data?.item ?? Spicetify.Player.data?.track ?? null;
}
function currentTitle(): string {
  return currentItem()?.name ?? "";
}
function currentArtist(): string {
  return currentItem()?.artists?.[0]?.name ?? "";
}

/** User chose a candidate from the picker — download, cache, and show it. */
async function onPick(candidate: USDBSong): Promise<void> {
  if (!currentTrackId) return;
  pickPending = candidate.id;
  pickError = null;
  if (visible) renderOverlay();

  try {
    const song = await confirmPick(currentTrackId, candidate);
    pickerCandidates = null; // success — drop the picker, show the chart
    pickPending = null;
    currentSong = song;
    saveCurve(null); // a different chart — any old curve was for the old one
    setFlag(NOCHART_PREFIX, currentTrackId, false);
    setUnreliable(currentTrackId, null); // the new chart gets its own verdict
    rememberManualChart(currentTrackId, null); // a picked chart replaces a hand-loaded one
    void runAutoSync(currentTrackId, song);
  } catch (err) {
    // TODO(stage 2): on SessionExpiredError, re-login with stored credentials
    // and retry once before surfacing this.
    pickPending = null;
    pickError =
      err instanceof Error ? err.message : "Download failed — try another match.";
    console.error("[singify] pick failed:", err);
  }

  if (visible) renderOverlay();
}

function onCancel(): void {
  pickerCandidates = null;
  pickPending = null;
  pickError = null;
  if (visible) renderOverlay();
}

async function onSongChange(): Promise<void> {
  // A manually-loaded chart (L) wins — don't let a songchange event wipe it.
  if (manualChart) return;

  const item = Spicetify.Player.data?.item ?? Spicetify.Player.data?.track;
  if (!item?.uri) return;
  const title = item.name ?? "";
  const artist = item.artists?.[0]?.name ?? "";

  // Reset per-track state.
  currentSong = null;
  currentTrackId = item.uri;
  offsetMs = loadOffsetForTrack(currentTrackId); // this song's remembered tuning
  syncCurve = loadCurve(currentTrackId);
  pendingSync = null;
  pickerCandidates = null;
  pickPending = null;
  pickError = null;
  resolving = true; // chart lookup in flight
  let noChart = false; // set when the lookup finds nothing at all (not a picker)
  if (visible) renderOverlay();

  const stored = manualChartFor(item.uri);
  if (stored) {
    try {
      currentSong = parse(stored);
      rememberManualChart(item.uri, stored); // touch: most recently used
      resolving = false;
      autoSkipStreak = 0;
      void runAutoSync(item.uri, currentSong);
      if (session && activeScreen === "round-end") activeScreen = "sing";
      if (visible) renderOverlay();
      return;
    } catch (err) {
      console.error("[singify] stored chart unreadable, dropping it:", err);
      rememberManualChart(item.uri, null);
    }
  }

  try {
    const res = await resolveForTrack(item.uri, artist, title);
    helperDown = false; // the fetch returned at all — the helper is up
    if (
      res.status === "cached" ||
      res.status === "downloaded" ||
      res.status === "local"
    ) {
      currentSong = res.song;
      adoptChartPunch(res.song);
      setFlag(NOCHART_PREFIX, item.uri, false);
      void runAutoSync(item.uri, res.song);
      autoSkipStreak = 0; // a hit ends the chartless run
    } else if (res.status === "needsPicker") {
      pickerQuery = { artist, title };
      pickerCandidates = res.candidates;
      if (!visible) {
        Spicetify.showNotification?.(
          `Karaoke: ${res.candidates.length} matches for “${title}” — press Q to choose`
        );
      }
    } else {
      noChart = true;
      setFlag(NOCHART_PREFIX, item.uri, true);
      if (!(session && autoSkipNoChart)) {
        Spicetify.showNotification?.(`No karaoke chart for “${title}”`);
      }
    }
  } catch (err) {
    console.error("[singify] resolve failed:", err);
    // Helper unreachable → NO background toast: it surfaces as a persistent
    // caution INSIDE the overlay, so it only speaks up when you're looking. Any
    // other error (including a code bug the /health probe rules out) is a real
    // lookup failure worth a toast.
    helperDown = await helperIsUnreachable(err);
    if (!helperDown) {
      Spicetify.showNotification?.(
        `Karaoke lookup failed: ${err instanceof Error ? err.message : String(err)}`,
        true
      );
    }
  } finally {
    resolving = false; // lookup settled (found, picker, or nothing)
  }

  // In a session, playing a new song advances from the between-rounds screen
  // back to singing (the follow model — you queued up the next song).
  if (session && activeScreen === "round-end") activeScreen = "sing";

  if (noChart && session && autoSkipNoChart) {
    if (autoSkipStreak >= AUTOSKIP_LIMIT) {
      Spicetify.showNotification?.(
        `Auto-skip off — ${AUTOSKIP_LIMIT} tracks in a row had no chart`,
        true
      );
      setAutoSkip(false);
    } else {
      autoSkipStreak++;
      skipRound(); // the next songchange renders; nothing is recorded
      return;
    }
  }

  if (visible) renderOverlay();
}

// ── Re-choose (force a fresh USDB search) ────────────────────────────────────
//
// "L, but remote": ignore the local chart AND the cache, search USDB fresh, and
// reopen the picker with every match — to pick a different chart, retry a song
// USDB has now (but didn't before), or recover a picker you dismissed.
async function reSearch(): Promise<void> {
  const item = Spicetify.Player.data?.item ?? Spicetify.Player.data?.track;
  if (!item?.uri) return;
  const title = item.name ?? "";
  const artist = item.artists?.[0]?.name ?? "";

  manualChart = false; // re-enable auto-resolve on later songchanges too
  currentSong = null;
  currentTrackId = item.uri;
  pickerCandidates = null;
  pickPending = null;
  pickError = null;
  resolving = true;
  Spicetify.showNotification?.(`🔎 Searching USDB for “${title}”…`);
  if (!visible) setVisible(true);
  else renderOverlay();

  try {
    const res = await resolveForTrack(item.uri, artist, title, true);
    helperDown = false; // the fetch returned — the helper is up
    if (res.status === "needsPicker") {
      pickerQuery = { artist, title };
      pickerCandidates = res.candidates;
    } else {
      Spicetify.showNotification?.(`No USDB matches for “${title}”`);
    }
  } catch (err) {
    console.error("[singify] search failed:", err);
    // Helper unreachable → let the in-overlay caution box carry it (we're on the
    // sing surface here anyway); any other failure — including a code bug the
    // /health probe rules out — is worth a toast.
    helperDown = await helperIsUnreachable(err);
    if (!helperDown) {
      Spicetify.showNotification?.(
        `Search failed: ${err instanceof Error ? err.message : String(err)}`,
        true
      );
    }
  } finally {
    resolving = false;
  }

  if (visible) renderOverlay();
}

// ── FPS overlay (debug) ──────────────────────────────────────────────────────
//
// A tiny `fps · ms` readout for A/B-ing the hot-path work in the REAL client (the
// harness has its own badge). It SHOWS AUTOMATICALLY while the overlay is open —
// a hotkey alone proved unreliable (other extensions grab plain "f") — and Ctrl+F
// hides/shows it, remembered across launches. Its own rAF measures the frame
// cadence: every rAF shares one frame budget, so when the overlay's render can't
// keep up the number drops. Lives on <body>, outside the zoomed overlay.
let fpsWanted = localStorage.getItem(FPS_KEY) !== "0"; // default ON (perf-testing)
let fpsEl: HTMLDivElement | null = null;
let fpsRaf = 0;
let fpsLast = 0;
let fpsEma = 16.7; // fast — the current reading
let fpsAvg = 16.7; // slow (~a few seconds) — the number to A/B on, immune to scene noise
let fpsWorst = 16.7; // decaying max frame time — worst recent frame

function startFps(): void {
  if (fpsRaf) return;
  if (!fpsEl) {
    fpsEl = document.createElement("div");
    fpsEl.id = "singify-fps";
    Object.assign(fpsEl.style, {
      position: "fixed",
      right: "14px",
      bottom: "14px",
      zIndex: "2147483647", // above everything (the overlay's own score sits bottom-left)
      padding: "5px 10px",
      borderRadius: "6px",
      background: "rgba(0, 0, 0, 0.82)",
      color: "#7cfc00",
      font: "700 15px ui-monospace, SFMono-Regular, monospace",
      pointerEvents: "none",
    } as CSSStyleDeclaration);
    document.body.appendChild(fpsEl);
  }
  fpsEl.style.display = "block";
  fpsLast = 0;
  const tick = (): void => {
    const now = performance.now();
    if (fpsLast) {
      const dt = now - fpsLast;
      fpsEma = fpsEma * 0.8 + dt * 0.2; // fast
      fpsAvg = fpsAvg * 0.98 + dt * 0.02; // slow — steady enough to compare
      fpsWorst = Math.max(dt, fpsWorst * 0.99); // decaying worst frame
    }
    fpsLast = now;
    if (fpsEl) {
      const f = (ms: number): string => (1000 / ms).toFixed(0);
      fpsEl.textContent = `${f(fpsEma)} · avg ${f(fpsAvg)} · low ${f(fpsWorst)} fps`;
    }
    fpsRaf = requestAnimationFrame(tick);
  };
  fpsRaf = requestAnimationFrame(tick);
}

function stopFps(): void {
  if (fpsRaf) {
    cancelAnimationFrame(fpsRaf);
    fpsRaf = 0;
  }
  if (fpsEl) fpsEl.style.display = "none";
}

/** Ctrl+F (or F): remember the choice and apply it now if the overlay is open. */
function toggleFps(): void {
  fpsWanted = !fpsWanted;
  try {
    localStorage.setItem(FPS_KEY, fpsWanted ? "1" : "0");
  } catch {
    /* storage blocked — keep the in-memory value */
  }
  if (fpsWanted && visible) startFps();
  else stopFps();
  Spicetify.showNotification?.(`FPS meter ${fpsWanted ? "on" : "off"}`);
}

// ── Bootstrap ────────────────────────────────────────────────────────────────

async function main(): Promise<void> {
  // Wait until Spotify's app is FULLY mounted before singify touches anything.
  // Gating only on React/ReactDOM/Player (all ready mid-mount) made singify act
  // during the initial render, which tipped other extensions' components into
  // rendering before their React providers existed and white-screened the whole
  // client (their hooks threw "must be used within <Provider>"). Well-behaved
  // extensions (adblock, playNext) wait for Spicetify.Platform — the app-ready
  // signal — so we do the same, plus the shell DOM, then settle a beat.
  const ready = (): boolean =>
    !!Spicetify?.Player?.addEventListener &&
    !!Spicetify?.React &&
    !!Spicetify?.ReactDOM &&
    !!(Spicetify as unknown as { Platform?: unknown }).Platform &&
    !!document.querySelector(
      ".Root__nav-bar, .main-topBar-container, .Root__main-view"
    );
  while (!ready()) {
    await new Promise((r) => setTimeout(r, 100));
  }
  await new Promise((r) => setTimeout(r, 500));

  // Restore durable state (offsets, in-game settings) from disk when this
  // profile's localStorage was wiped — non-blocking, and a no-op in the normal
  // case (localStorage already has everything). Only when it actually restored
  // something do we re-pull the live knobs read at module load and rebuild the
  // rosters, so a wipe-recovery takes effect without a relaunch.
  void seedFromHelper().then((restored) => {
    if (restored.length === 0) return;
    defaultOffset = readNum(DEFAULT_OFFSET_KEY) ?? 0;
    offsetMs = loadOffsetForTrack(currentTrackId);
    sensitivity = loadSensitivity();
    difficulty = loadDifficulty();
    nowLineNudge = loadNowLineNudge();
    autoSkipNoChart = localStorage.getItem(AUTOSKIP_KEY) === "1";
    if (!session && mics.length === 0) {
      soloRoster = [newSlot(0, "P1")];
      setupRoster = [newSlot(0, "P1")];
      sessionRoster = [newSlot(0, "P1")];
    }
    if (visible) renderOverlay();
  });

  window.addEventListener("singify:layout", () => mirrorSettings()); // resize handles
  Spicetify.Player.addEventListener("onprogress", onProgress);
  setInterval(resyncClock, 500);
  Spicetify.Player.addEventListener("onplaypause", onPlayPause);
  Spicetify.Player.addEventListener("songchange", () => void onSongChange());

  // Menu entry point — the same door as the K hotkey. Prefer the PLAYBAR (the
  // bottom-right control cluster next to the lyrics / queue / device / mic icons)
  // so it sits where the eye already goes for "extras"; fall back to the Topbar on
  // older builds. Typed loosely — neither API is in our .d.ts.
  const S = Spicetify as unknown as {
    Topbar?: {
      Button: new (
        label: string,
        icon: string,
        onClick: () => void,
        disabled?: boolean
      ) => unknown;
    };
    Playbar?: {
      Button: new (
        label: string,
        icon: string,
        onClick: (self?: unknown) => void,
        disabled?: boolean,
        active?: boolean
      ) => { element?: HTMLElement };
    };
  };
  // A mic glyph. Playbar.Button accepts a raw <svg> for the icon; we size it up
  // and give it horizontal breathing room via a scoped stylesheet below, so it
  // reads as its own control instead of crowding Spotify's icons.
  const MIC_ICON =
    '<svg role="img" height="16" width="16" viewBox="0 0 24 24" fill="currentColor">' +
    '<path d="M12 15a3 3 0 0 0 3-3V6a3 3 0 0 0-6 0v6a3 3 0 0 0 3 3zm6-3a6 6 0 0 1-5 5.916V21h2a1 1 0 1 1 0 2H9a1 1 0 1 1 0-2h2v-3.084A6 6 0 0 1 6 12a1 1 0 1 1 2 0 4 4 0 0 0 8 0 1 1 0 1 1 2 0z"/></svg>';
  if (S.Playbar?.Button) {
    if (!document.getElementById("singify-btn-css")) {
      const style = document.createElement("style");
      style.id = "singify-btn-css";
      // Bigger icon + more spacing — scoped to OUR button so Spotify's own stay put.
      style.textContent =
        ".singify-playbar-btn{margin-inline:8px}.singify-playbar-btn svg{width:22px;height:22px}";
      document.head.appendChild(style);
    }
    const btn = new S.Playbar.Button("Singify — sessions (K)", MIC_ICON, () => openHome());
    btn.element?.classList.add("singify-playbar-btn");
  } else if (S.Topbar?.Button) {
    new S.Topbar.Button("Singify sessions", "gamepad", () => openHome());
  }

  document.addEventListener("keydown", (e) => {
    // Hotkeys, but never while typing in a field.
    const target = e.target as HTMLElement | null;
    const typing =
      target &&
      (target.tagName === "INPUT" ||
        target.tagName === "TEXTAREA" ||
        target.isContentEditable);
    if (typing) return;

    if (pendingSync && e.key === pendingSync.key) {
      const p = pendingSync;
      pendingSync = null;
      if (performance.now() < p.until) {
        p.apply();
        e.preventDefault();
        e.stopPropagation();
        return;
      }
    }

    if (e.ctrlKey && (e.key === "0" || e.code === "Digit0")) {
      resetAllSizes();
      layoutVersion++;
      if (visible) renderOverlay();
      showReadout("Layout reset — every element back to its default size", 2500);
      e.preventDefault();
    } else if (e.key === "v" || e.key === "V") {
      toggleSeeThrough();
    } else if (e.key === "?" || e.key === "F1") {
      toggleHelp();
      e.preventDefault();
    } else if (e.key === "s" || e.key === "S" || e.key === "k" || e.key === "K") {
      openHome(); // the sessions menu
    } else if (e.key === "q" || e.key === "Q") {
      openSing(); // straight to Quick Sing on the current track
    } else if (e.key === "Escape") {
      if (helpEl?.style.display === "block") toggleHelp(); // the help card first
      else if (visible) setVisible(false); // close the overlay
    } else if (e.code === "BracketLeft" || e.code === "BracketRight") {
      // Offset nudge, step scaled by modifier: Ctrl = fine 1 ms, Shift = coarse
      // 100 ms, plain = 10 ms. `[` = lyrics later, `]` = earlier. Uses e.code so
      // Shift+[ (which TYPES "{") still registers as the bracket key.
      const step = e.ctrlKey ? 1 : e.shiftKey ? 100 : OFFSET_STEP;
      setOffset(offsetMs + (e.code === "BracketLeft" ? -step : step));
      e.preventDefault();
    } else if (e.key === "\\") {
      saveCurve(null);
      setOffset(0); // reset sync
    } else if (e.key === "a" || e.key === "A") {
      if (currentSong && currentTrackId) void runAutoSync(currentTrackId, currentSong, true);
    } else if (e.key === "m" || e.key === "M") {
      void toggleMics();
    } else if (e.key === "l" || e.key === "L") {
      loadLocalChart(); // pick an UltraStar .txt (no USDB needed)
    } else if ((e.key === "p" || e.key === "P") && e.shiftKey) {
      togglePunched(); // mark/unmark this track as "punched in proper"
    } else if (e.key === "p" || e.key === "P") {
      // A punched track is locked, so a stray P can't wreck a finished sync.
      if (currentTrackId && isPunched(currentTrackId)) {
        showReadout("✓ Locked — Shift+P to unmark");
        return;
      }
      punchSync(); // tap on the first sung word to snap the offset
    } else if ((e.key === "r" || e.key === "R") && e.shiftKey) {
      void reSearch(); // force a fresh USDB search + picker for this track
    } else if (e.key === "r" || e.key === "R") {
      if (currentSong) restartSong(); // from the top, scores cleared
    } else if (e.key === "-") {
      setSensitivity(sensitivity - 5); // less sensitive (noisy room)
    } else if (e.key === "=") {
      setSensitivity(sensitivity + 5); // more sensitive (quiet room)
    } else if (e.key === ",") {
      setNowLineNudge(nowLineNudge - NOWLINE_STEP); // green line a touch left
    } else if (e.key === ".") {
      setNowLineNudge(nowLineNudge + NOWLINE_STEP); // green line a touch right
    }
  });

  // Ctrl+F toggles the FPS meter via a CAPTURE-phase listener, so it fires before
  // other extensions that bind plain "f" (and preventDefault stops any browser "find").
  document.addEventListener(
    "keydown",
    (e) => {
      if (e.ctrlKey && (e.key === "f" || e.key === "F")) {
        e.preventDefault();
        e.stopImmediatePropagation();
        toggleFps();
      }
    },
    true
  );

  refreshBadges = startTrackBadges(badgeFor);

  // Prime with whatever is already playing.
  void onSongChange();
}

void main();
