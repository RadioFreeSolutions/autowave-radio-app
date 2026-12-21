/**
 * AutoWave Radio - live lyrics matching and sync engine.
 *
 * Radio has no timeline, so "synced" lyrics are only trustworthy when we know WHEN the song began.
 * This module makes that knowledge explicit and refuses to claim a sync it cannot back up.
 *
 * A lyric sync is reported as SYNCED only when ALL of these hold:
 *   1. the lyrics were matched to the live track with high confidence (artist AND title agree),
 *   2. we actually WITNESSED the song start (a title change while listening - not the title that was
 *      already playing when we tuned in),
 *   3. the lyrics carry a duration, and the song has not outlived it (otherwise the title is stale),
 *   4. the station's metadata timing has not been caught being unreliable.
 * Everything else is shown honestly: WAITING (auto-syncs at the next song), UNVERIFIED, LOST, PLAIN.
 * A line tapped by the listener is a human confirmation and becomes MANUAL.
 *
 * Time is measured on the MEDIA timeline (audio.currentTime), never wall-clock, so buffering stalls
 * and pauses cannot desynchronise the lyrics.
 *
 * Pure logic, no DOM: it is loaded by the web player and exercised by node tests.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.AutoWaveLyricsSync = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const STATUS = Object.freeze({
    NONE: 'none',
    LOADING: 'loading',
    PLAIN: 'plain',
    UNVERIFIED: 'unverified',
    WAITING: 'waiting',
    SYNCED: 'synced',
    MANUAL: 'manual',
    LOST: 'lost'
  });

  // Thresholds (documented so tests and the Kotlin port stay in agreement)
  const VERIFIED_COMBINED = 0.8;   // combined title/artist score needed to call a match "verified"
  const VERIFIED_TITLE = 0.78;     // title alone must be at least this close
  const VERIFIED_ARTIST = 0.6;     // artist alone must be at least this close
  const MIN_DURATION_SEC = 30;     // lyrics shorter than this have no usable duration window
  const OVERRUN_SEC = 15;          // how far past the lyric duration before we declare sync lost
  const EARLY_SEC = 3;             // how far before the anchor we tolerate (clock/jitter)
  const TIMING_TOLERANCE_SEC = 12; // |interval between titles - lyric duration| considered consistent
  const TIMING_BAD_SEC = 60;       // ...a next title this much EARLIER than the lyric duration is a timing failure
  const RECENT_SONGS = 4;          // songs remembered so a slogan title cannot destroy a song's anchor
  const RESTORE_WINDOW_SEC = 360;  // restore window for a song whose duration is not known yet
  const DEFAULT_USER_OFFSET_SEC = 1.2; // one-time sing-along default (+1.2 s)
  const MAX_USER_OFFSET_SEC = 5;   // listener's global timing preference: -5.0 .. +5.0 s
  const USER_OFFSET_STEP_SEC = 0.1; // ...in 0.1 s steps
  const DRIFT_MIN_ELAPSED_SEC = 25;
  const MIN_DRIFT_RATE = 0.955;
  const MAX_DRIFT_RATE = 1.045;
  const DRIFT_DEADBAND = 0.005;

  /** Clamps to +-MAX_USER_OFFSET_SEC and snaps to 0.1 s (mirror of LyricsSyncEngine.normalizeUserOffset). */
  function normalizeUserOffset(v) {
    if (!Number.isFinite(v)) return 0;
    const snapped = Math.round(Math.round(v / USER_OFFSET_STEP_SEC) * USER_OFFSET_STEP_SEC * 10) / 10;
    return Math.max(-MAX_USER_OFFSET_SEC, Math.min(MAX_USER_OFFSET_SEC, snapped));
  }

  // ---------------------------------------------------------------------------------------------
  // Text normalisation and similarity
  // ---------------------------------------------------------------------------------------------

  function normalizeText(s) {
    let t = String(s == null ? '' : s).toLowerCase();
    try { t = t.normalize('NFKD').replace(/[̀-ͯ]/g, ''); } catch (e) { /* old engines */ }
    t = t.replace(/\(.*?\)|\[.*?\]/g, ' ');
    t = t.replace(/\s-\s(?:radio edit|single version|album version|remaster(?:ed)?(?:\s\d{4})?|\d{4}\s*remaster(?:ed)?|live|mono|stereo|remix|edit|extended(?:\smix)?|clean|explicit|version).*$/, ' ');
    t = t.replace(/\b(?:feat|ft|featuring)\b\.?.*$/, ' ');
    t = t.replace(/&/g, ' and ');
    t = t.replace(/[^\p{L}\p{N}\s]/gu, ' ');
    t = t.replace(/\s+/g, ' ').trim();
    t = t.replace(/^the\s+/, '');
    return t;
  }

  const STOP = new Set(['and', 'the', 'a', 'of']);

  function tokens(norm) {
    return norm.split(' ').filter(w => w && !STOP.has(w));
  }

  function levenshteinRatio(a, b) {
    if (a === b) return 1;
    if (!a.length || !b.length) return 0;
    if (Math.abs(a.length - b.length) > Math.max(a.length, b.length) * 0.5) return 0;
    const prev = new Array(b.length + 1);
    for (let j = 0; j <= b.length; j++) prev[j] = j;
    for (let i = 1; i <= a.length; i++) {
      let diag = prev[0];
      prev[0] = i;
      for (let j = 1; j <= b.length; j++) {
        const tmp = prev[j];
        prev[j] = Math.min(prev[j] + 1, prev[j - 1] + 1, diag + (a[i - 1] === b[j - 1] ? 0 : 1));
        diag = tmp;
      }
    }
    return 1 - prev[b.length] / Math.max(a.length, b.length);
  }

  /** Similarity in [0,1] between two display strings (titles or artist lists). */
  function similarity(a, b) {
    const na = normalizeText(a);
    const nb = normalizeText(b);
    if (!na || !nb) return 0;
    if (na === nb) return 1;
    const ta = tokens(na);
    const tb = tokens(nb);
    // Compare with ALL letters kept (stop-words included): "M|A|R|R|S" must equal "Marrs"
    const compactA = na.replace(/\s/g, '');
    const compactB = nb.replace(/\s/g, '');
    if (compactA && compactA === compactB) return 1;

    const sa = new Set(ta);
    const sb = new Set(tb);
    let inter = 0;
    sa.forEach(w => { if (sb.has(w)) inter++; });
    const union = sa.size + sb.size - inter;
    const jaccard = union ? inter / union : 0;
    // Subset match (artist lists: "Shakira" vs "Shakira, Burna Boy") - never full credit
    const containment = Math.min(sa.size, sb.size) ? (inter / Math.min(sa.size, sb.size)) * 0.92 : 0;
    const edit = levenshteinRatio(compactA, compactB);
    return Math.max(jaccard, containment, edit);
  }

  /**
   * Strict "is this literally the same song re-announced?" test. Deliberately stricter than
   * similarity(): no subset credit, so "Dance" and "Dance Monkey" are different songs.
   */
  function sameSong(a, b) {
    const na = normalizeText(a).replace(/\s/g, '');
    const nb = normalizeText(b).replace(/\s/g, '');
    if (!na || !nb) return false;
    return na === nb || levenshteinRatio(na, nb) >= 0.93;
  }

  /** Radio convention is "Artist - Title". Returns {artist, title}; artist may be ''. */
  function parseTrack(raw) {
    const s = String(raw == null ? '' : raw).trim();
    const idx = s.indexOf(' - ');
    if (idx > 0) return { artist: s.slice(0, idx).trim(), title: s.slice(idx + 3).trim() };
    return { artist: '', title: s };
  }

  /**
   * Scores one lyrics candidate ({trackName, artistName}) against the live "Artist - Title".
   * Some stations send "Title - Artist", so the swapped reading is tried too.
   */
  function scoreCandidate(rawTrack, cand) {
    const q = parseTrack(rawTrack);
    const track = cand && cand.trackName || '';
    const artist = cand && cand.artistName || '';

    if (!q.artist) {
      const t = similarity(q.title, track);
      return { titleSim: t, artistSim: null, score: t * 0.85, swapped: false, hasArtist: false };
    }
    const direct = { t: similarity(q.title, track), a: similarity(q.artist, artist) };
    const swap = { t: similarity(q.artist, track), a: similarity(q.title, artist) };
    const combine = x => 0.6 * x.t + 0.4 * x.a;
    const useSwap = combine(swap) > combine(direct);
    const best = useSwap ? swap : direct;
    return { titleSim: best.t, artistSim: best.a, score: combine(best), swapped: useSwap, hasArtist: true };
  }

  function isVerified(sc) {
    return !!sc && sc.hasArtist && sc.score >= VERIFIED_COMBINED &&
      sc.titleSim >= VERIFIED_TITLE && sc.artistSim >= VERIFIED_ARTIST;
  }

  function hasSynced(c) {
    return !!(c && typeof c.syncedLyrics === 'string' && c.syncedLyrics.trim());
  }

  /**
   * Picks the best candidate. Prefers verified matches with synced lyrics, then verified plain,
   * then (unverified) best effort so the listener still gets something to read.
   * @returns {{cand, sc, verified, synced}|null}
   */
  function chooseBest(rawTrack, candidates) {
    if (!Array.isArray(candidates) || !candidates.length) return null;
    const scored = candidates
      .filter(c => c && (hasSynced(c) || (typeof c.plainLyrics === 'string' && c.plainLyrics.trim())))
      .map((c, i) => ({ cand: c, sc: scoreCandidate(rawTrack, c), synced: hasSynced(c), order: i }));
    if (!scored.length) return null;
    const rank = x => {
      const v = isVerified(x.sc);
      // verified+synced > verified+plain > unverified+synced > unverified+plain, then by score
      return (v ? 2 : 0) * 10 + (x.synced ? 1 : 0) * 5 + x.sc.score;
    };
    scored.sort((a, b) => {
      const d = rank(b) - rank(a);
      if (Math.abs(d) > 1e-9) return d;
      // tie: prefer a plausible full-length duration, then the API's own order
      const pa = durationOk(a.cand) ? 1 : 0, pb = durationOk(b.cand) ? 1 : 0;
      return (pb - pa) || (a.order - b.order);
    });
    const top = scored[0];
    return { cand: top.cand, sc: top.sc, verified: isVerified(top.sc), synced: top.synced };
  }

  function durationOk(c) {
    const d = Number(c && c.duration);
    return Number.isFinite(d) && d >= MIN_DURATION_SEC && d <= 1200;
  }

  // ---------------------------------------------------------------------------------------------
  // LRC parsing
  // ---------------------------------------------------------------------------------------------

  /**
   * Parses LRC text. Handles several timestamps per line, 1-3 digit fractions (".5", ".50", ".500"),
   * [mm:ss] without a fraction and blank lines (kept as an interlude marker so the highlight moves on).
   */
  function parseLrc(text) {
    const out = [];
    String(text || '').split(/\r?\n/).forEach(line => {
      const stamps = [];
      let rest = line.trim();
      let m;
      const re = /^\[(\d{1,3}):(\d{1,2})(?:[.:](\d{1,3}))?\]\s*/;
      while ((m = rest.match(re))) {
        const frac = m[3] ? parseInt(m[3], 10) / Math.pow(10, m[3].length) : 0;
        stamps.push(parseInt(m[1], 10) * 60 + parseInt(m[2], 10) + frac);
        rest = rest.slice(m[0].length);
      }
      if (!stamps.length) return;
      const textOut = rest.trim() || '♪';
      stamps.forEach(time => out.push({ time, text: textOut }));
    });
    // Collapse consecutive interlude markers
    const sorted = out.sort((a, b) => a.time - b.time);
    return sorted.filter((l, i) => !(l.text === '♪' && i > 0 && sorted[i - 1].text === '♪'));
  }

  // ---------------------------------------------------------------------------------------------
  // Sync engine
  // ---------------------------------------------------------------------------------------------

  class SyncEngine {
    constructor() {
      // The listener's global timing preference (positive = lines appear earlier). Not part of
      // resetStream(): it is a setting, not something learned about a stream.
      this._userOffsetSec = 0;
      this.resetStream();
    }

    get userOffsetSec() { return this._userOffsetSec; }
    set userOffsetSec(v) { this._userOffsetSec = normalizeUserOffset(v); }

    /** Called whenever the stream (re)connects: position continuity is gone, trust must be re-earned. */
    resetStream() {
      this.anchor = null;          // {startSec, fresh, title}
      this.prevAnchor = null;      // previous fresh anchor, for timing validation
      this.lyrics = null;          // {lines, durationSec, verified, plain, manualOnly}
      this.manualStart = null;     // media-time second at which the song is believed to have started
      this.driftRate = 1.0;        // per-song playback speed ratio learned on mid-song re-sync
      this.nudgeSec = 0;
      this.seenTrackSinceConnect = false;
      this.timing = { trusted: false, strikes: 0 };
      this.recent = [];            // last few song anchors (newest last), see onTrack "restored"
      this.pendingStrike = false;  // early title: a strike only once it proves to be a real song
      this.preserveRestoredSync = false;
    }

    /**
     * A live title arrived.
     * @param {string} title
     * @param {number} mediaStartSec media-timeline second at which the song starts (or started)
     * @returns {{fresh:boolean}}
     */
    onTrack(title, mediaStartSec) {
      // Stations often re-send the same song with extra metadata ("Song" -> "Song (Album Version)").
      // That is NOT a new song: keep the existing anchor and lyrics instead of re-anchoring mid-song.
      if (this.anchor && sameSong(this.anchor.title, title)) {
        this.anchor.title = title;
        return { fresh: this.anchor.fresh, refinement: true };
      }
      // A song interrupted by a slogan / station-name / jingle title and then re-announced: resume it
      // from its ORIGINAL start instead of restarting the lyrics from the top.
      if (Number.isFinite(mediaStartSec)) {
        for (let i = this.recent.length - 1; i >= 0; i--) {
          const r = this.recent[i];
          const restoreWindow = (Number.isFinite(r.durationSec) ? r.durationSec : RESTORE_WINDOW_SEC) + OVERRUN_SEC;
          const since = mediaStartSec - r.startSec;
          if (r !== this.anchor && sameSong(r.title, title) && since >= 0 && since <= restoreWindow) {
            this.recent.splice(i, 1);
            this.recent.push(r);
            r.title = title;
            this.pendingStrike = false;
            this.prevAnchor = this.anchor;
            this.anchor = r;
            this.lyrics = null;
            this.manualStart = null;
            this.nudgeSec = 0;
            this.seenTrackSinceConnect = true;
            return { fresh: r.fresh, refinement: false, restored: true };
          }
        }
      }
      this.pendingStrike = false;
      this.preserveRestoredSync = false;
      const fresh = this.seenTrackSinceConnect;   // first title after connecting = mid-song
      // Timing validation: the gap between two witnessed song starts should match the lyric duration
      if (fresh && this.anchor && this.anchor.fresh && this.lyrics && this.lyrics.verified &&
          this.lyrics.durationSec >= MIN_DURATION_SEC && Number.isFinite(mediaStartSec)) {
        // delta > 0: ads/talk between songs (no title update) - says nothing about the title timing.
        // delta << 0: the next title came far earlier than this song can have ended, so the previous
        // title was probably announced LATE (or the song was cut): that is a timing failure.
        const delta = (mediaStartSec - this.anchor.startSec) - this.lyrics.durationSec;
        if (Math.abs(delta) <= TIMING_TOLERANCE_SEC) {
          this.timing.trusted = true;
          this.timing.strikes = 0;
        } else if (delta < -TIMING_BAD_SEC) {
          this.pendingStrike = true; // judged in setLyrics: slogans flashed mid-song are not songs
        } else {
          this.timing.strikes = 0;
        }
      }
      this.seenTrackSinceConnect = true;
      this.prevAnchor = this.anchor;
      this.anchor = { startSec: mediaStartSec, fresh, title, durationSec: null };
      this.recent.push(this.anchor);
      while (this.recent.length > RECENT_SONGS) this.recent.shift();
      this.lyrics = null;
      this.manualStart = null;
      this.driftRate = 1.0;
      this.nudgeSec = 0;
      return { fresh };
    }

    /** An ad break, jingle, or station ID arrived before any song: the next real song is witnessed. */
    onNonSongMetadata() {
      this.seenTrackSinceConnect = true;
    }

    /** Restores a song anchor from per-station memory when returning to a station. */
    restoreTrack({ title, mediaStartSec, fresh, durationSec, driftRate = 1.0, isManual = false, manualStartSec = null }) {
      this.pendingStrike = false;
      this.seenTrackSinceConnect = true;
      this.prevAnchor = this.anchor;
      this.anchor = { startSec: mediaStartSec, fresh, title, durationSec: durationSec ?? null };
      this.recent.push(this.anchor);
      while (this.recent.length > RECENT_SONGS) this.recent.shift();
      this.lyrics = null;
      this.driftRate = driftRate;
      this.manualStart = isManual ? manualStartSec : null;
      this.nudgeSec = 0;
      this.preserveRestoredSync = true;
    }

    currentAnchorInfo(mediaNowSec) {
      const a = this.anchor;
      if (!a) return null;
      const isManual = this.manualStart !== null;
      if (!a.fresh && !isManual) return null;
      const elapsedNoOffsetSec = isManual
        ? (mediaNowSec - this.manualStart) * this.driftRate + this.nudgeSec
        : (mediaNowSec - a.startSec) * this.driftRate;
      return {
        title: a.title,
        elapsedNoOffsetSec,
        durationSec: a.durationSec ?? (this.lyrics && this.lyrics.durationSec) ?? null,
        fresh: a.fresh,
        driftRate: this.driftRate,
        isManual
      };
    }

    /**
     * The metadata connection was re-opened (e.g. after a pause). Its first title is timed against the
     * live edge, not against the audio we are hearing, so it must not be trusted as a witnessed start.
     */
    markNextTrackUncertain() {
      this.seenTrackSinceConnect = false;
    }

    /** @param {{lines:Array, durationSec:number, verified:boolean, plain:string[], manualOnly:boolean}|null} l */
    setLyrics(l) {
      this.lyrics = l;
      if (l && l.verified) {
        if (this.anchor) this.anchor.durationSec = l.durationSec;
        if (this.pendingStrike) {
          this.timing.strikes++;
          this.timing.trusted = false;
        }
      }
      if (l) {
        this.pendingStrike = false; // setLyrics(null) means "loading": verdict still pending
        if (this.preserveRestoredSync) {
          this.preserveRestoredSync = false;
        } else {
          this.manualStart = null;
          this.driftRate = 1.0;
          this.nudgeSec = 0;
        }
      } else if (!this.preserveRestoredSync) {
        this.manualStart = null;
        this.driftRate = 1.0;
        this.nudgeSec = 0;
      }
    }

    /** The listener tapped the line they are hearing right now. */
    manualSync(lineTimeSec, mediaNowSec) {
      let learnedRate = 1.0;
      if (this.anchor && this.anchor.fresh && this.lyrics && this.lyrics.verified && lineTimeSec > 0) {
        const expectedElapsed = mediaNowSec - this.anchor.startSec + this.nudgeSec;
        if (expectedElapsed >= DRIFT_MIN_ELAPSED_SEC) {
          const ratio = lineTimeSec / expectedElapsed;
          if (ratio >= MIN_DRIFT_RATE && ratio <= MAX_DRIFT_RATE && Math.abs(ratio - 1.0) >= DRIFT_DEADBAND) {
            learnedRate = ratio;
          }
        }
      }
      this.driftRate = learnedRate;
      this.manualStart = mediaNowSec - (lineTimeSec / this.driftRate);
      this.nudgeSec = 0;
    }

    nudge(deltaSec) { this.nudgeSec += deltaSec; }
    resetNudge() { this.nudgeSec = 0; }

    get timingDistrusted() { return this.timing.strikes >= 3; }

    /**
     * @param {number} mediaNowSec current media-timeline second
     * @returns {{status:string, elapsed:number|null, activeIndex:number, trusted:boolean, reason:string}}
     */
    evaluate(mediaNowSec) {
      const l = this.lyrics;
      const none = (status, reason) => ({ status, elapsed: null, activeIndex: -1, trusted: this.timing.trusted, reason });
      if (!l) return none(STATUS.NONE, 'no lyrics');
      if (!l.lines || !l.lines.length) return none(STATUS.PLAIN, 'plain lyrics only');

      const duration = l.durationSec;
      const hasDuration = Number.isFinite(duration) && duration >= MIN_DURATION_SEC;
      const lastLineTime = l.lines.length ? l.lines[l.lines.length - 1].time : 0;
      const effectiveEnd = hasDuration ? Math.max(duration, lastLineTime) : 0;

      // Human-confirmed sync beats everything
      if (this.manualStart !== null) {
        const elapsed = (mediaNowSec - this.manualStart) * this.driftRate + this.nudgeSec + this._userOffsetSec;
        if (hasDuration && elapsed > effectiveEnd + OVERRUN_SEC + 6) return none(STATUS.LOST, 'song ended');
        return { status: STATUS.MANUAL, elapsed, activeIndex: indexAt(l.lines, elapsed), trusted: true, reason: 'tapped by listener' };
      }

      if (l.manualOnly) return none(STATUS.WAITING, 'tap the line you hear to sync');
      if (!l.verified) return none(STATUS.UNVERIFIED, 'lyrics may be a different song');
      if (!this.anchor || !this.anchor.fresh) return none(STATUS.WAITING, 'song start not witnessed');
      if (!hasDuration) return none(STATUS.WAITING, 'lyrics have no duration to validate against');
      if (this.timingDistrusted) return none(STATUS.WAITING, 'station metadata timing is unreliable');

      const elapsed = (mediaNowSec - this.anchor.startSec) * this.driftRate + this.nudgeSec + this._userOffsetSec;
      if (elapsed < -(EARLY_SEC + MAX_USER_OFFSET_SEC)) return none(STATUS.WAITING, 'song has not started yet');
      if (elapsed < 0) return { status: STATUS.SYNCED, elapsed, activeIndex: -1, trusted: this.timing.trusted, reason: 'song intro' };
      if (elapsed > effectiveEnd + OVERRUN_SEC) return none(STATUS.LOST, 'song outlived its lyrics');
      return { status: STATUS.SYNCED, elapsed, activeIndex: indexAt(l.lines, elapsed), trusted: this.timing.trusted, reason: 'witnessed song start' };
    }
  }

  /** Seconds until the line after `index` starts, or null when there is none. */
  function secondsToNextLine(lines, index, elapsed) {
    const next = lines[index + 1];
    return next ? Math.max(0, next.time - elapsed) : null;
  }

  // ---------------------------------------------------------------------------------------------
  // Live title sanitising (port of TrackTitleSanitizer + cleanStreamTitle tag removal in the app)
  // ---------------------------------------------------------------------------------------------

  const NAMED_ENTITIES = {
    amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ndash: '–', mdash: '—',
    lsquo: '‘', rsquo: '’', ldquo: '“', rdquo: '”', hellip: '…',
    aacute: 'á', eacute: 'é', iacute: 'í', oacute: 'ó', uacute: 'ú',
    Aacute: 'Á', Eacute: 'É', agrave: 'à', egrave: 'è', auml: 'ä', ouml: 'ö',
    uuml: 'ü', Auml: 'Ä', Ouml: 'Ö', Uuml: 'Ü', szlig: 'ß', ntilde: 'ñ',
    ccedil: 'ç', oslash: 'ø', aring: 'å', copy: '©', reg: '®', trade: '™'
  };
  const TITLE_MAX = 140;
  const RE_TAG = /<\/?[A-Za-z][A-Za-z0-9:_-]*(?:\s[^<>]{0,400})?\/?>/g;

  function decodeEntities(input) {
    let text = String(input);
    for (let pass = 0; pass < 2 && text.includes('&'); pass++) {
      text = text.replace(/&(#[xX][0-9a-fA-F]{1,6}|#\d{1,7}|[A-Za-z]{2,8});?/g, (m, body) => {
        let cp = null;
        if (/^#[xX]/.test(body)) cp = parseInt(body.slice(2), 16);
        else if (body[0] === '#') cp = parseInt(body.slice(1), 10);
        if (cp !== null) {
          return (cp >= 1 && cp <= 0x10FFFF && !(cp >= 0xD800 && cp <= 0xDFFF)) ? String.fromCodePoint(cp) : '';
        }
        return Object.prototype.hasOwnProperty.call(NAMED_ENTITIES, body) ? NAMED_ENTITIES[body] : m;
      });
    }
    return text;
  }

  function xmlField(text, names) {
    for (const n of names) {
      const m = new RegExp('<' + n + '(?:\\s[^>]*)?>([\\s\\S]*?)</' + n + '>', 'i').exec(text);
      if (m) {
        const v = m[1].replace(RE_TAG, ' ').replace(/\s+/g, ' ').trim();
        if (v) return v;
      }
    }
    return null;
  }

  function jsonField(text, names) {
    for (const n of names) {
      const m = new RegExp('"' + n + '"\\s*:\\s*"((?:[^"\\\\]|\\\\.)*)"', 'i').exec(text);
      if (m && m[1].trim()) return m[1].replace(/\\"/g, '"').replace(/\\\//g, '/').trim();
    }
    return null;
  }

  /**
   * Broadcaster metadata -> plain text, BEFORE the player's song/artist parsing: HTML/XML tags,
   * entities (also double-encoded), URL encoding, JSON payloads and invisible characters.
   * key="value" tags are left for the parser (it reads artist=/title=); see stripAutomationTags.
   */
  function sanitizeTitle(raw) {
    if (raw == null) return '';
    let text = String(raw);
    if (!text.trim()) return '';
    if ((text.match(/%[0-9A-Fa-f]{2}/g) || []).length >= 2) {
      try { text = decodeURIComponent(text.replace(/\+/g, '%2B')); } catch (_) { /* keep as is */ }
    }
    text = decodeEntities(text);
    if (text.includes('<') && text.includes('>')) {
      const artist = xmlField(text, ['artist', 'performer', 'creator']);
      const title = xmlField(text, ['title', 'song', 'track', 'name']);
      if (artist && title) {
        text = artist + ' - ' + title;
      } else {
        text = text.replace(/<\?[^>]*\?>|<!--[\s\S]*?-->/g, ' ').replace(/<br\s*\/?>/gi, ' - ').replace(RE_TAG, ' ');
      }
    }
    const t = text.trim();
    if (t[0] === '{' && t.includes('":')) {
      const artist = jsonField(t, ['artist', 'artistName', 'performer']);
      const title = jsonField(t, ['title', 'song', 'track', 'trackName', 'name']);
      if (artist && title) text = artist + ' - ' + title;
      else if (title) text = title;
    }
    // Broadcaster automation formats (iHeart / NextGen / WideOrbit), mirrored in TrackText.kt
    if (/\bsong_spot\s*=\s*"T"|\bType\s*=\s*(?:COM|LIN|PRO|JNG|PSA|SWE)\b/i.test(text)) return '';
    const inner = text.replace(/^StreamTitle\s*=\s*'/i, '').replace(/';?$/, '');
    const kvArtist = /\bartist\s*=\s*"([^"]+)"/i.exec(inner);
    const kvTitle = /\btitle\s*=\s*"([^"]+)"/i.exec(inner);
    const kvText = /\btext\s*=\s*"([^"]+)"/i.exec(inner);
    if (kvArtist && kvTitle && kvArtist[1].trim() && kvTitle[1].trim()) {
      text = kvArtist[1].trim() + ' - ' + kvTitle[1].trim();
    } else if (kvText && kvText[1].trim()) {
      const sepIdx = inner.indexOf(' - ');
      const prefix = sepIdx > 0 ? inner.slice(0, sepIdx).trim() : '';
      text = (prefix && !prefix.includes('=')) ? (prefix + ' - ' + kvText[1].trim()) : kvText[1].trim();
    }
    text = text.replace(/\s*\bType\s*=\s*[A-Z0-9]{2,5}\b/gi, ' ');
    text = text.replace(/[\u0000-\u001F\u007F-\u009F­​-‏‪-‮⁠-⁤⁦-⁩﻿�]/g, ' ');
    text = text.replace(/\s+/g, ' ').trim();
    return text.length > TITLE_MAX * 3 ? text.slice(0, TITLE_MAX * 3) : text;
  }

  /**
   * Removes every automation key="value" tag that is left AFTER the title/artist keys were read
   * (amgArtistId, TAID, TPID, unsID, spotInstanceId, amgArtworkURL, ...). Keys of 3+ characters only, so
   * "E=MC2" survives; apostrophes are never touched ("Guns N' Roses").
   */
  function stripAutomationTags(input) {
    let text = String(input || '');
    // Handle nested quotes inside URL params like amgArtworkURL="...format("jpeg")"
    text = text.replace(/[,;]?\s*\b[A-Za-z_][A-Za-z0-9_.-]{2,}\s*=\s*"(?:[^"]|"\w+")*"/g, '').trim();
    text = text.replace(/[,;]?\s*\b[A-Za-z_][A-Za-z0-9_.-]{2,}\s*=\s*'[^']*'/g, '').trim();
    const tail = /\s[A-Za-z_][A-Za-z0-9_.-]{2,}\s*=\s*["']/.exec(text); // broken quoting: cut the rest
    if (tail) text = text.slice(0, tail.index);
    return text.replace(/(^|\s)[A-Za-z]?"+(?=\s|$)/g, ' ').replace(/\s+/g, ' ').trim();
  }

  /** Final length guard for anything shown on screen. */
  function clampTitle(text, max = TITLE_MAX) {
    const s = String(text || '');
    if (s.length <= max) return s;
    let cut = s.lastIndexOf(' ', max - 1);
    if (cut <= max / 2) cut = max - 1;
    return s.slice(0, cut).replace(/[\s,(\[-]+$/, '') + '…';
  }

  function indexAt(lines, elapsed) {
    // last line whose time <= elapsed (lines are sorted)
    let lo = 0, hi = lines.length - 1, ans = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (lines[mid].time <= elapsed) { ans = mid; lo = mid + 1; } else hi = mid - 1;
    }
    return ans;
  }

  // ---------------------------------------------------------------------------------------------
  // LRCLIB lookups (shared by the web player and the live tests)
  // ---------------------------------------------------------------------------------------------

  /**
   * Builds the ordered list of LRCLIB queries for a live title: exact artist+title first, then a
   * free-text query, then title only (candidates are re-ranked locally, so wide nets are safe).
   */
  function buildQueries(rawTrack) {
    const q = parseTrack(rawTrack);
    const base = 'https://lrclib.net/api/search';
    const enc = encodeURIComponent;
    const cleanTitle = normalizeText(q.title) || q.title;
    const urls = [];
    if (q.artist) {
      const primary = q.artist.split(/\s+(?:feat\.?|ft\.?|featuring|with|x|&|\/|,)\s+|\s*[/&]\s*/i)[0].trim();
      urls.push(`${base}?track_name=${enc(q.title)}&artist_name=${enc(q.artist)}`);
      if (primary && primary.toLowerCase() !== q.artist.toLowerCase()) {
        urls.push(`${base}?q=${enc(primary + ' ' + cleanTitle)}`);
      }
      urls.push(`${base}?q=${enc(q.artist + ' ' + q.title)}`);
      urls.push(`${base}?track_name=${enc(cleanTitle)}`);
    } else {
      urls.push(`${base}?q=${enc(q.title)}`);
    }
    return urls;
  }

  return {
    STATUS, VERIFIED_COMBINED, MIN_DURATION_SEC, OVERRUN_SEC, EARLY_SEC, RESTORE_WINDOW_SEC,
    DEFAULT_USER_OFFSET_SEC,
    normalizeText, similarity, parseTrack, scoreCandidate, isVerified, chooseBest, durationOk,
    parseLrc, SyncEngine, normalizeUserOffset, MAX_USER_OFFSET_SEC, USER_OFFSET_STEP_SEC, indexAt, buildQueries, sameSong, secondsToNextLine, sanitizeTitle, decodeEntities,
    stripAutomationTags, clampTitle
  };
});
