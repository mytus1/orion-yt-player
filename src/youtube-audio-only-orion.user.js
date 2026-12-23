// ==UserScript==
// @name         YouTube Audio-Only + Background Play (Orion iOS)
// @namespace    orion-yt-player
// @version      1.8.2
// @description  Audio-only YouTube for Orion on iPhone/iPad: strips the video stream, background / screen-locked play, lock-screen controls, tap-to-expand control panel (audio/video mode, audio + video quality), ad removal + auto-skip, built-in SponsorBlock, no Shorts anywhere, compact multi-column feeds, always-expanded descriptions, live streams fall back to video.
// @author       orion-yt-player
// @match        https://m.youtube.com/*
// @match        https://www.youtube.com/*
// @exclude      https://www.youtube.com/embed/*
// @exclude      https://www.youtube.com/live_chat*
// @noframes
// @run-at       document-start
// @inject-into  auto
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_registerMenuCommand
// @grant        GM_addElement
// @grant        GM_addStyle
// @grant        GM_info
// @grant        GM_xmlhttpRequest
// @connect      sponsor.ajay.app
// @license      MIT
// ==/UserScript==

/*
 * Approach (credits: CY Fung "YouTube: Audio Only" #484611 for the fake video
 * SourceBuffer + deviceIsAudioOnly ideas, Mozilla/Delphox video-bg-play for the
 * Page Visibility block, CY Fung "Disable YouTube AutoPause" for youThereData).
 *
 * Audio-only, four layers (each is a fallback for the one before):
 *   L1 strict  : tell YouTube's player the device is audio-only (deviceIsAudioOnly
 *                + audio-only experiment flags) so it only requests audio.
 *   L2 clamp   : if video is still requested, claim only <=144p is decodable.
 *   L3 fake SB : video SourceBuffer is replaced by a stub that discards bytes, on
 *                BOTH MediaSource and ManagedMediaSource (iPhone WebKit only has
 *                the latter - the original #484611 only patches MediaSource).
 *                The <video> then has no video track, so WebKit treats it as audio.
 *   L4 quality : player.setPlaybackQualityRange('tiny').
 *
 * Background play:
 *   document.hidden/visibilityState always "visible", visibilitychange blocked,
 *   page-initiated pause() ignored while the app is really backgrounded (unless
 *   you pressed pause on the lock screen / Control Center), one auto-resume if
 *   something still pauses it within 5 s of backgrounding.
 */

(function () {
  'use strict';

  // ---------------------------------------------------------------------------
  // Settings (Violentmonkey storage)
  // ---------------------------------------------------------------------------
  const DEFAULTS = {
    audioOnly: true,     // master switch
    strict: true,        // L1
    clamp: true,         // L2
    forceMSE: false,     // hide native HLS so the player uses (Managed)MediaSource
    bgPlay: true,        // visibility spoof + pause guard + auto-resume
    noAutoPause: true,   // kill "Video paused. Continue watching?"
    lockButtons: 'tracks', // 'tracks' = next/prev on lock screen, 'seek' = -10/+10 s
    showButton: true,
    audioQuality: 'auto',  // 'auto' | 'high' (best Opus) | 'aac' (AAC 128k) | 'saver' (lowest)
    adPrune: true,         // strip ad data from YouTube's player responses (uBO-style json-prune)
    adSkip: true,          // mute + skip any ad that still plays (incl. server-stitched "SSAP" ads)
    feedClean: true,       // hide promoted cards / ad slots in feeds, search, watch page
    sponsorBlock: 'recommended', // 'off' | 'sponsors' | 'recommended' | 'aggressive'
    noShorts: true,        // remove Shorts everywhere + redirect /shorts/ links to the normal player
    gridCols: 3,           // feed columns in portrait (1 = YouTube default); landscape gets +2
    gridScope: 'all',      // 'feeds' = home/subscriptions/channels, 'all' = + search, history, watch-page suggestions
    declutter: true,       // drop Playables, community-post and "Breaking news" shelves from feeds
    expandDesc: true,      // full description always visible under the video
    hideMembers: true,     // hide "Members only" / "Members first" videos you can't play
    exactDates: true,      // DD/MM/YYYY instead of "4 yr ago" (feeds: one small cached lookup per visible video)
    compactPlayer: true,   // Audio mode: slim thumbnail strip instead of a 16:9 black box (portrait)
    oledBlack: true,       // pure black instead of dark grey when YouTube is in dark theme (OLED battery)
    gapBridge: false,      // experimental: while locked, a silent looping <audio> keeps iOS audio alive between playlist tracks
    noAutoplay: true,      // a freshly opened watch page waits for your tap instead of starting by itself (muted on iOS)
    autoUnmute: true,      // YouTube auto-starts a video muted: unmute at once (or pause so play gives sound), else on your first tap
    audioBar: true,        // Audio mode: our own big seek bar + skip/track buttons on the slim player strip
    skipSecs: 10,          // skip buttons on that bar: 10 | 15 | 30 seconds
    videoCap: 'auto',      // max video quality when Mode is Video: 'auto' | '720' | '480' | '360' (saves data)
  };
  const KEY = 'settings';
  const POS_KEY = 'btnPos';
  const choices = {
    lockButtons: ['tracks', 'seek'], audioQuality: ['auto', 'high', 'aac', 'saver'],
    gridCols: [1, 2, 3, 4], gridScope: ['feeds', 'all'], skipSecs: [10, 15, 30],
    sponsorBlock: ['off', 'sponsors', 'recommended', 'aggressive'], videoCap: ['auto', '720', '480', '360'],
  };
  function readSettings() {
    const stored = safeGet(KEY, {}), out = { ...DEFAULTS };
    for (const key of Object.keys(DEFAULTS)) {
      const value = stored[key];
      if (choices[key] ? choices[key].includes(value) : typeof value === 'boolean') out[key] = value;
    }
    return out;
  }
  const settings = readSettings();
  // Save only what changed here: another tab may have saved other settings since this page loaded
  function saveSettings(changes) {
    GM_setValue(KEY, { ...readSettings(), ...changes });
    Object.assign(settings, changes);
  }

  function safeGet(k, d) {
    try { const v = GM_getValue(k, d); return v == null ? d : v; } catch (e) { return d; }
  }

  const realm = (typeof GM_info !== 'undefined' && GM_info.injectInto) || 'unknown';
  const version = (typeof GM_info !== 'undefined' && GM_info.script && GM_info.script.version) || '?';
  const root = document.documentElement;

  // ---------------------------------------------------------------------------
  // Shared by the controls, the page payload and SponsorBlock, including in content mode.
  // A source can outlive playback when YouTube swaps between audio and video.
  function selectMedia(d) {
    const eligible = (m) => !m.closest('ytm-thumbnail-cover, .video-preview-shim, ytm-inline-playback-renderer');
    let first, sourced, fresh;
    for (const m of d.querySelectorAll('#movie_player video, #movie_player audio, video.html5-main-video, audio.html5-main-video')) {
      if (!eligible(m)) continue;
      if (!first) first = m;
      if (!m.currentSrc && !m.src) continue;
      if (!m.paused && !m.ended) return m;
      if (!sourced || sourced.ended) sourced = m;
      if (!fresh && !m.ended && m.getAttribute('data-ytao-played') !== 'old') fresh = m;
    }
    // Nothing is playing. Take a player element that began loading after the last one stopped (the next track), then
    // the element that played last (it paused), then one that has not played yet. A source left over from an earlier
    // audio/video swap comes last.
    const next = d.querySelector('[data-ytao-played="next"]');
    if (next && !next.ended && (next.currentSrc || next.src) && eligible(next)) return next;
    let last = d.querySelector('[data-ytao-played="last"]');
    if (last && (!(last.currentSrc || last.src) || !eligible(last))) last = null;
    if (last && !last.ended) return last;
    return fresh || last || sourced || [].find.call(d.querySelectorAll('audio'), (a) => (a.currentSrc || a.src) && eligible(a))
      || first || [].find.call(d.querySelectorAll('video'), eligible) || null;
  }

  // PAGE PAYLOAD - runs in the page's JS realm. Must be self-contained: it is
  // stringified and injected when Violentmonkey falls back to content mode.
  // ---------------------------------------------------------------------------
  function ytaoPayload(w, cfg, chooseMedia) {
    'use strict';
    if (w.__YTAO__) return;

    const d = w.document;
    const root = d.documentElement;
    const OP = w.Object;
    const FP = w.Function.prototype;
    const callApply = FP.call.bind(FP.apply); // callApply(fn, thisArg, argsArray)
    const defProp = OP.defineProperty;
    const getDesc = OP.getOwnPropertyDescriptor;
    const getProto = OP.getPrototypeOf;
    const now = () => w.Date.now();
    const nativeFetch = w.fetch && w.fetch.bind(w);
    const raf = (f) => (typeof w.requestAnimationFrame === 'function' ? w.requestAnimationFrame(f) : w.setTimeout(f, 16));

    const state = {
      realm: cfg.realm, fakeSB: 0, realSB: 0, droppedBytes: 0, mseKind: '',
      strictApplied: false, clampHits: 0, blockedPauses: 0, resumes: 0,
      hiddenSince: 0, lastVid: '', src: '', stripVid: '',
      adsPruned: 0, adsSkipped: 0, formatsTuned: 0, shortsRemoved: 0, clutterRemoved: 0,
    };
    // Native decoder check, captured before anything is patched
    const MSEC = w.ManagedMediaSource || w.MediaSource || null;
    const nativeITS = MSEC && typeof MSEC.isTypeSupported === 'function' ? MSEC.isTypeSupported : null;
    const canDecode = (mime) => { try { return nativeITS ? !!callApply(nativeITS, MSEC, [mime]) : true; } catch (e) { return true; } };
    w.__YTAO__ = state;

    // Shorts URL -> normal watch page, before anything else loads
    if (cfg.noShorts) {
      const sm = /^\/shorts\/([\w-]{6,})/.exec(w.location.pathname);
      if (sm) { w.location.replace('/watch?v=' + sm[1]); return; }
    }

    const setAttr = (k, v) => { try { const name = 'data-ytao-' + k; if (root.getAttribute(name) !== String(v)) root.setAttribute(name, String(v)); } catch (e) { } };
    const log = function () { try { w.console.log.apply(w.console, ['[ytao]'].concat([].slice.call(arguments))); } catch (e) { } };

    setAttr('ok', '0'); // '1' at the very end: a payload that failed halfway must not look healthy
    setAttr('realm', cfg.realm);

    // ---------------- helpers ----------------
    const isShorts = () => w.location.pathname.indexOf('/shorts') === 0;
    let lastHref, lastId;
    function currentVid() {
      try {
        const href = w.location.href;
        if (lastHref === href) return lastId;
        const u = new w.URL(href);
        const parts = u.pathname.split('/');
        const id = (parts[1] === 'shorts' || parts[1] === 'live') ? parts[2] || '' : u.searchParams.get('v') || '';
        lastHref = href;
        lastId = /^[\w-]{1,64}$/.test(id) ? id : '';
        return lastId; // ids go into CSS url() and artwork URLs: word chars only
      } catch (e) { return ''; }
    }
    const getPlayer = () => d.getElementById('movie_player') || d.querySelector('.html5-video-player');
    const preview = (m) => m.closest('ytm-thumbnail-cover, .video-preview-shim, ytm-inline-playback-renderer');
    const findMedia = () => chooseMedia(d);
    // Share expensive reads only for the synchronous housekeeping pass. Media events outside it always reselect.
    let tick = null;
    const getVideo = () => tick ? tick.media : findMedia();
    // The element that played last, marked in the DOM so both realms choose the same one. Its pause, ended and
    // loadstart events still count when an older source is also on the page.
    const PLAYER_MEDIA = '#movie_player video, #movie_player audio, video.html5-main-video, audio.html5-main-video';
    const ownMedia = new w.WeakSet(); // our own elements (gap bridge): never treated as the player
    let lastPlayed = null;
    const inPlayer = (v) => !!v && (v.tagName === 'AUDIO' || (v.tagName === 'VIDEO' && v.matches(PLAYER_MEDIA))) && !ownMedia.has(v) && !preview(v);
    // Desktop previews also use html5-main-video, outside the player: never follow one while the player has media.
    const outside = (v) => {
      const p = v.tagName === 'VIDEO' && d.getElementById('movie_player');
      return !!p && !p.contains(v) && [].some.call(p.querySelectorAll('video, audio'), (m) => m.currentSrc || m.src);
    };
    const mainMedia = (v) => inPlayer(v) && !outside(v);
    const isPlayerMedia = (v) => {
      const cur = getVideo();
      return !!v && ((v === cur && !outside(v)) || (v === lastPlayed && v.isConnected && (!cur || cur.paused || cur.ended)));
    };
    const clearNext = () => { for (const m of d.querySelectorAll('[data-ytao-played="next"]')) m.removeAttribute('data-ytao-played'); };
    w.addEventListener('playing', (e) => {
      const v = e.target;
      if (!mainMedia(v) || !(v.currentSrc || v.src) || !currentVid()) return;
      clearNext();
      if (v === lastPlayed) return;
      if (lastPlayed) {
        // An ad in its own element only interrupts: your video is still the one to return to
        const p = d.getElementById('movie_player');
        if (p && p.classList.contains('ad-showing')) lastPlayed.removeAttribute('data-ytao-played');
        else lastPlayed.setAttribute('data-ytao-played', 'old');
      }
      lastPlayed = v;
      v.setAttribute('data-ytao-played', 'last');
    }, true);
    w.addEventListener('loadstart', (e) => {
      const v = e.target;
      if (!v || !v.getAttribute || v === lastPlayed) return;
      if (lastPlayed && lastPlayed.isConnected && (lastPlayed.paused || lastPlayed.ended) && mainMedia(v)) { clearNext(); v.setAttribute('data-ytao-played', 'next'); }
      else if (v.getAttribute('data-ytao-played') === 'old') v.removeAttribute('data-ytao-played'); // in use again
    }, true);

    const BYPASS_KEY = 'ytao-live-bypass';
    function bypassList() {
      try { const raw = w.sessionStorage.getItem(BYPASS_KEY); if (!raw) return []; const ids = JSON.parse(raw); return Array.isArray(ids) ? ids : []; } catch (e) { return []; }
    }
    function isBypassed(vid) { return !!vid && bypassList().indexOf(vid) !== -1; }
    // returns true only if the bypass really persisted (prevents reload loops)
    function addBypass(vid) {
      try {
        const l = bypassList(); if (l.indexOf(vid) === -1) l.push(vid);
        w.sessionStorage.setItem(BYPASS_KEY, JSON.stringify(l.slice(-50)));
      } catch (e) { }
      return isBypassed(vid);
    }

    let initialPR = null;
    function playerVideoData() {
      if (tick) return tick.data;
      const p = getPlayer();
      try { if (p && typeof p.getVideoData === 'function') return p.getVideoData() || null; } catch (e) { }
      return null;
    }
    function playerResponse() {
      if (tick) return tick.response;
      const p = getPlayer();
      try { if (p && typeof p.getPlayerResponse === 'function') return p.getPlayerResponse() || null; } catch (e) { }
      return null;
    }
    // Live = YouTube says so for the video currently in the URL (avoids stale data during SPA nav)
    function isLiveNow() {
      const vid = currentVid();
      if (!vid) return false;
      const vd = playerVideoData();
      if (vd && vd.video_id === vid && vd.isLive) return true;
      const prs = [playerResponse(), initialPR];
      for (const pr of prs) {
        const det = pr && pr.videoDetails;
        if (det && det.videoId === vid && det.isLive) return true;
      }
      return false;
    }

    const startVid = currentVid();
    const isLivePath = () => /^\/live\/|^\/(?:@[^/]+|(?:channel|c|user)\/[^/]+)\/live\/?$/.test(w.location.pathname);
    const startBypassed = isBypassed(startVid) || isLivePath();
    // A /live/ link keeps working after the stream has ended. It is an ordinary video then.
    function isEndedStream(vid) {
      for (const pr of [playerResponse(), initialPR]) {
        const det = pr && pr.videoDetails;
        if (det && (!vid || det.videoId === vid)) return !det.isLive && !det.isUpcoming;
      }
      return false;
    }
    // Reload a live stream as a normal video, unless this page was already loaded that way. The bypass list alone
    // cannot tell: this page may have turned the audio-only flags on for another video first.
    function reloadForLive(vid) {
      const clean = startBypassed && vid === startVid && !state.strictApplied;
      if (isBypassed(vid) && !state.strictApplied) return false;
      if (!addBypass(vid)) return false;
      setAttr('bypass', '1');
      if (clean) return false;
      log('live stream -> reloading as normal video');
      w.location.reload();
      return true;
    }
    if (startBypassed) setAttr('bypass', '1');

    // Strip video right now?
    function shouldStrip() {
      if (!cfg.audioOnly || isShorts()) return false;
      const vid = currentVid();
      if (isBypassed(vid)) return false;
      if (isLivePath() && vid === startVid && !isEndedStream(vid)) return false;
      if (isLiveNow()) return false;
      return true;
    }

    // ---------------- L1: strict player config ----------------
    const AUDIO_FLAGS = {
      html5_onesie_audio_only_playback: 'true',
      allow_vb_audio_formats: 'true',
      allow_vb_audio_formats_with_mta: 'true',
    };
    function fixConfig(conf) {
      if (!conf || typeof conf !== 'object') return;
      try {
        if (conf.PLAYER_CONFIG && typeof conf.PLAYER_CONFIG === 'object') conf.PLAYER_CONFIG.deviceIsAudioOnly = true;
        const ctx = conf.WEB_PLAYER_CONTEXT_CONFIGS;
        if (ctx && typeof ctx === 'object') {
          for (const k in ctx) {
            const c = ctx[k];
            if (!c || typeof c !== 'object' || /SHORTS|REEL/i.test(k)) continue;
            c.deviceIsAudioOnly = true;
            if (typeof c.serializedExperimentFlags === 'string') {
              const usp = new w.URLSearchParams(c.serializedExperimentFlags);
              for (const f in AUDIO_FLAGS) usp.set(f, AUDIO_FLAGS[f]);
              c.serializedExperimentFlags = usp.toString();
            }
          }
        }
        const ef = conf.EXPERIMENT_FLAGS;
        if (ef && typeof ef === 'object') { ef.kevlar_watch_cinematics = false; ef.mweb_cinematic_watch = false; }
        state.strictApplied = true;
        setAttr('strict', '1');
      } catch (e) { log('fixConfig error', e); }
    }
    function configOf(ytcfg) {
      try {
        if (ytcfg && typeof ytcfg.d === 'function') return ytcfg.d();
        if (w.yt && w.yt.config_) return w.yt.config_;
        return ytcfg && ytcfg.data_;
      } catch (e) { return null; }
    }
    function hookYtcfgObject(obj) {
      if (!obj || typeof obj !== 'object' || obj.__ytaoHooked) return;
      try { defProp(obj, '__ytaoHooked', { value: true }); } catch (e) { }
      const wrap = (f) => {
        if (typeof f !== 'function' || f.__ytao) return f;
        const g = function () {
          const r = callApply(f, this, arguments);
          fixConfig(configOf(obj));
          return r;
        };
        g.__ytao = true;
        return g;
      };
      let cur = wrap(obj.set);
      try {
        defProp(obj, 'set', { configurable: true, enumerable: true, get() { return cur; }, set(v) { cur = wrap(v); } });
      } catch (e) { obj.set = cur; }
      fixConfig(configOf(obj));
    }
    if (cfg.audioOnly && cfg.strict && !startBypassed && !isShorts()) {
      if (w.ytcfg) hookYtcfgObject(w.ytcfg);
      else {
        let _ytcfg;
        try {
          defProp(w, 'ytcfg', {
            configurable: true, enumerable: true,
            get() { return _ytcfg; },
            set(v) { _ytcfg = v; hookYtcfgObject(v); },
          });
        } catch (e) { log('ytcfg hook failed', e); }
      }
      d.addEventListener('DOMContentLoaded', () => fixConfig(configOf(w.ytcfg)), { once: true });
    }

    // ---------------- anti "Continue watching?" (youThereData) ----------------
    const BIG = 2147483647;
    const hookedYouThere = new w.WeakSet();
    function hookYouThere(pr) {
      if (!cfg.noAutoPause || !pr || !pr.messages) return;
      try {
        for (const m of pr.messages) {
          const ytd = m && m.youThereRenderer && m.youThereRenderer.configData && m.youThereRenderer.configData.youThereData;
          if (!ytd || hookedYouThere.has(ytd)) continue;
          hookedYouThere.add(ytd);
          const keys = { playbackPauseDelayMs: BIG, promptDelaySec: Math.floor(BIG / 1000), lactThresholdMs: BIG };
          for (const k in keys) {
            if (!(k in ytd)) continue;
            const asString = typeof ytd[k] === 'string';
            const val = asString ? String(keys[k]) : keys[k];
            try { defProp(ytd, k, { configurable: true, enumerable: true, get() { return val; }, set() { } }); } catch (e) { }
          }
          log('youThereData neutralised');
        }
      } catch (e) { }
    }

    // ---------------- Player-response pruning (ads + format selection) ----------------
    // Keys mirror uBlock Origin's YouTube json-prune rules (uAssets filters-2026 / quick-fixes).
    const AD_KEYS = ['adPlacements', 'playerAds', 'adSlots', 'adBreakHeartbeatParams'];
    const shouldStripFor = (vid) => cfg.audioOnly && !isShorts() && !isBypassed(vid);
    const shortSide = (f) => Math.min(f.width || 99999, f.height || 99999);

    let smallest = { vid: '', size: 144 }; // smallest video format of the current video: some have no 144p
    function pickItag(list, mode) {
      if (!list.length) return null;
      const byRate = list.slice().sort((a, b) => (a.bitrate || a.averageBitrate || 0) - (b.bitrate || b.averageBitrate || 0));
      if (mode === 'saver') return byRate[0].itag;
      if (mode === 'aac') {
        const aac = list.filter((f) => /^audio\/mp4/.test(f.mimeType || ''));
        if (!aac.length) return null;
        return aac.some((f) => f.itag === 140) ? 140 : aac.sort((a, b) => (b.bitrate || 0) - (a.bitrate || 0))[0].itag;
      }
      if (mode === 'high') return byRate[byRate.length - 1].itag;
      return null;
    }

    function tuneFormats(pr) {
      const sd = pr.streamingData, det = pr.videoDetails || {};
      if (!sd || !Array.isArray(sd.adaptiveFormats) || det.isLive) return;
      const af = sd.adaptiveFormats;
      const audio = af.filter((f) => /^audio\//.test(f.mimeType || ''));
      const video = af.filter((f) => /^video\//.test(f.mimeType || ''));
      let keepA = audio, keepV = video;
      if (cfg.audioQuality && cfg.audioQuality !== 'auto' && audio.length) {
        // Choose per language: a dub can lack the format another track has, and no language may disappear
        const trackOf = (f) => (f.audioTrack && f.audioTrack.id) || '';
        keepA = [];
        for (const track of new Set(audio.map(trackOf))) {
          const all = audio.filter((f) => trackOf(f) === track);
          const itag = pickItag(all.filter((f) => canDecode(f.mimeType)), cfg.audioQuality);
          keepA = keepA.concat(itag == null ? all : all.filter((f) => f.itag === itag));
        }
        if (keepA.length === audio.length) keepA = audio;
      }
      if (cfg.clamp && shouldStripFor(det.videoId) && video.length) {
        const ok = video.filter((f) => canDecode(f.mimeType));
        if (ok.length) {
          const minS = Math.min.apply(null, ok.map(shortSide));
          keepV = ok.filter((f) => shortSide(f) === minS);
          smallest = { vid: det.videoId, size: minS < 99999 ? minS : 144 };
        }
      } else if (cfg.videoCap && video.length) {
        const capped = video.filter((f) => shortSide(f) <= cfg.videoCap);
        if (capped.length) keepV = capped; // keep everything up to the cap; YouTube still adapts below it
      }
      if (keepA !== audio || keepV !== video) {
        const keep = new Set(keepA.concat(keepV));
        sd.adaptiveFormats = af.filter((f) => keep.has(f) || (!/^audio\//.test(f.mimeType || '') && !/^video\//.test(f.mimeType || '')));
        state.formatsTuned++;
        setAttr('tuned', state.formatsTuned);
      }
    }

    function prunePR(pr) {
      if (!pr || typeof pr !== 'object') return;
      if (cfg.adPrune) {
        let n = 0;
        for (const k of AD_KEYS) if (k in pr) { try { delete pr[k]; n++; } catch (e) { } }
        if (n) { state.adsPruned++; setAttr('pruned', state.adsPruned); }
      }
      try { tuneFormats(pr); } catch (e) { log('tuneFormats error', e); }
    }

    // ---- Feed pruning: Shorts + clutter removed from YouTube's data before it renders ----
    const SHORTS_ONLY = { reelShelfRenderer: 1, shortsLockupViewModel: 1, shortsLockupViewModelV2: 1, reelItemRenderer: 1 };
    const RE_MEMBERS_SHELF = /"(simpleText|text|content)":"Members[- ]only videos"/;
    const VIDEO_WRAPPERS = { richItemRenderer: 1, videoRenderer: 1, videoWithContextRenderer: 1, compactVideoRenderer: 1, gridVideoRenderer: 1, lockupViewModel: 1, playlistVideoRenderer: 1 };
    const SECTION_WRAPPERS = { richSectionRenderer: 1, gridShelfViewModel: 1, shelfRenderer: 1, horizontalCardListRenderer: 1 };
    const RE_CLUTTER = /"backstagePostThreadRenderer"|"postRenderer"|"miniGameCardViewModel"|"miniGameCardRenderer"|"FEmini_app_destination"|"(text|simpleText|content)":"(Breaking news|Playables|YouTube Playables|Latest YouTube posts)"/;
    const FEED_KEYS = ['contents', 'onResponseReceivedActions', 'onResponseReceivedCommands', 'onResponseReceivedEndpoints', 'continuationContents', 'pivotBar', 'header'];
    // Other things a shelf can hold. They keep it alive when its Shorts are removed.
    const OTHER_ITEMS = /^(?:compact|grid)?(?:channel|playlist|radio|movie|show|station)Renderer$/i;
    // A shelf's own text, without the titles of the videos in it (a video can be called "Breaking news")
    const shelfText = (o) => { try { return JSON.stringify(o, (k, v) => (k !== 'richItemRenderer' && Object.hasOwn(VIDEO_WRAPPERS, k) ? undefined : v)) || ''; } catch (e) { return ''; } };
    const strOf = (o) => { try { return JSON.stringify(o) || ''; } catch (e) { return ''; } };

    // Inspect the renderer once. Titles, snippets and menu actions describe other things too.
    // In particular a video *called* "Members only" can still be public.
    function videoReason(o, depth) {
      if (!o || typeof o !== 'object' || depth > 24) return '';
      for (const k in o) {
        if (k === 'menu' || k === 'title' || k === 'headline' || k === 'description' || k === 'descriptionSnippet'
            || k === 'shortDescription' || k === 'thumbnails' || k === 'trackingParams') continue;
        const v = o[k];
        if (cfg.noShorts && (Object.hasOwn(SHORTS_ONLY, k) || k === 'reelWatchEndpoint'
            || (k === 'isShorts' && v === true) || (k === 'style' && v === 'SHORTS')
            || (k === 'url' && typeof v === 'string' && v.startsWith('/shorts/')))) return 'shorts';
        if (cfg.hideMembers && typeof v === 'string' && (
          ((k === 'style' || k === 'badgeStyle' || k === 'iconType') && v.includes('MEMBERS_ONLY'))
          || ((k === 'label' || k === 'text' || k === 'simpleText' || k === 'content') && /^Members (only|first)$/i.test(v))
        )) return 'members';
        if (v && typeof v === 'object') {
          const reason = videoReason(v, depth + 1);
          if (reason) return reason;
        }
      }
      return '';
    }
    const isRenderer = (k) => Object.hasOwn(SHORTS_ONLY, k) || Object.hasOwn(VIDEO_WRAPPERS, k)
      || Object.hasOwn(SECTION_WRAPPERS, k) || k === 'pivotBarItemRenderer' || k === 'chipCloudChipRenderer'
      || k === 'chipViewModel' || k === 'tabRenderer' || k === 'expandableTabRenderer';
    const KEEP_LEAF = 0, CONTAINER = 1, SHELF = 2;
    // Walk shelves before deciding whether the filtered row still has a video.
    function dropItem(el) {
      if (!el || typeof el !== 'object' || Array.isArray(el)) return CONTAINER;
      const k = Object.keys(el).find(isRenderer);
      if (!k) return CONTAINER;
      if (cfg.noShorts && Object.hasOwn(SHORTS_ONLY, k)) return 'shorts';
      if (Object.hasOwn(VIDEO_WRAPPERS, k) || k === 'reelItemRenderer') {
        return ((cfg.noShorts || cfg.hideMembers) && videoReason(el[k], 0)) || KEEP_LEAF;
      }
      let cached = null;
      const asText = () => cached === null ? (cached = strOf(el)) : cached;
      const section = Object.hasOwn(SECTION_WRAPPERS, k);
      if (cfg.noShorts) {
        // A mixed shelf can include a Short beside full-length videos. Filter its children individually.
        if (section) {
          const shelf = el[k] && (el[k].content || el[k]);
          if (shelf && (shelf.reelShelfRenderer || shelf.isShorts === true)) return 'shorts';
        }
        if (k === 'pivotBarItemRenderer' && /"FEshorts"/.test(asText())) return 'shorts';
        if ((k === 'chipCloudChipRenderer' || k === 'chipViewModel') && /"(text|simpleText|content)":"Shorts"/.test(asText())) return 'shorts';
        if (k === 'tabRenderer' || k === 'expandableTabRenderer') {
          const t = el[k] || {};
          const url = t.endpoint && t.endpoint.commandMetadata && t.endpoint.commandMetadata.webCommandMetadata && t.endpoint.commandMetadata.webCommandMetadata.url;
          if (t.title === 'Shorts' || (typeof url === 'string' && /\/shorts$/.test(url))) return 'shorts';
        }
      }
      if (section && cfg.hideMembers && RE_MEMBERS_SHELF.test(asText()) && RE_MEMBERS_SHELF.test(shelfText(el))) return 'members';
      if (section && cfg.declutter && RE_CLUTTER.test(asText()) && RE_CLUTTER.test(shelfText(el))) return 'clutter';
      return section ? SHELF : CONTAINER;
    }
    function walkFeed(node, depth, ctx) {
      if (!node || typeof node !== 'object' || depth > 60 || ++ctx.n > 300000) return;
      if (Array.isArray(node)) {
        let j = 0;
        for (let i = 0; i < node.length; i++) {
          const el = node[i];
          const why = dropItem(el);
          if (typeof why === 'string') { ctx[why]++; continue; }
          if (why === KEEP_LEAF) ctx.kept++;
          else {
            if (el && typeof el === 'object' && Object.keys(el).some((k) => OTHER_ITEMS.test(k))) ctx.kept++;
            const { kept, shorts, members } = ctx;
            walkFeed(el, depth + 1, ctx);
            // Empty grid-shelf-view-model rows still reserve vertical space in mobile search.
            if (why === SHELF && kept === ctx.kept && (shorts !== ctx.shorts || members !== ctx.members)) continue;
          }
          node[j++] = el;
        }
        node.length = j;
        return;
      }
      for (const k in node) {
        if (k === 'streamingData' || k === 'playerConfig') continue;
        const v = node[k];
        if (v && typeof v === 'object') walkFeed(v, depth + 1, ctx);
      }
    }
    function pruneFeed(o) {
      if (!(cfg.noShorts || cfg.declutter || cfg.hideMembers) || !o || typeof o !== 'object') return;
      let feedish = false;
      for (const k of FEED_KEYS) if (k in o) { feedish = true; break; }
      if (!feedish) return;
      const ctx = { n: 0, kept: 0, shorts: 0, clutter: 0, members: 0 };
      walkFeed(o, 0, ctx);
      if (ctx.shorts) { state.shortsRemoved += ctx.shorts; setAttr('shortsdata', state.shortsRemoved); }
      if (ctx.clutter) { state.clutterRemoved += ctx.clutter; setAttr('clutter', state.clutterRemoved); }
      if (ctx.members) { state.membersRemoved = (state.membersRemoved || 0) + ctx.members; setAttr('members', state.membersRemoved); }
    }
    if (cfg.noShorts || cfg.declutter || cfg.hideMembers) {
      let initialData;
      if (w.ytInitialData && typeof w.ytInitialData === 'object') { try { pruneFeed(w.ytInitialData); } catch (e) { } }
      else {
        try {
          defProp(w, 'ytInitialData', {
            configurable: true, enumerable: true,
            get() { return initialData; },
            set(v) { if (v && typeof v === 'object') { try { pruneFeed(v); } catch (e) { } } initialData = v; },
          });
        } catch (e) { }
      }
    }

    function pruneAny(o, depth) {
      if (!o || typeof o !== 'object') return o;
      if (!Array.isArray(o)) {
        try { pruneFeed(o); if (o.response && typeof o.response === 'object') pruneFeed(o.response); } catch (e) { }
      }
      if (Array.isArray(o)) {
        if (!depth) for (let i = 0; i < o.length && i < 8; i++) pruneAny(o[i], 1); // [].playerResponse (mweb pbj)
        return o;
      }
      if (o.streamingData || (o.playabilityStatus && o.videoDetails)) prunePR(o);
      if (o.playerResponse && typeof o.playerResponse === 'object') prunePR(o.playerResponse);
      const we = o.endpoint && o.endpoint.watchEndpoint;
      if (we && we.unserializedPrefetchData && we.unserializedPrefetchData.playerResponse) prunePR(we.unserializedPrefetchData.playerResponse);
      if (cfg.adPrune) {
        const holder = o.reelWatchSequenceResponse || o;
        if (Array.isArray(holder.entries) && holder.entries.length) {
          const before = holder.entries.length;
          holder.entries = holder.entries.filter((e) => !(e && e.command && e.command.reelWatchEndpoint && e.command.reelWatchEndpoint.adClientParams && e.command.reelWatchEndpoint.adClientParams.isAd));
          if (holder.entries.length !== before) { state.adsPruned++; setAttr('pruned', state.adsPruned); }
        }
      }
      return o;
    }

    if (cfg.videoCap || cfg.adPrune || cfg.audioQuality !== 'auto' || (cfg.audioOnly && cfg.clamp) || cfg.noShorts || cfg.declutter || cfg.hideMembers) {
      // JSON.parse (XHR responseText, inline data)
      const JP = w.JSON;
      const origParse = JP.parse;
      const parse = function (text, reviver) {
        const r = callApply(origParse, this, arguments);
        try { if (r && typeof r === 'object') pruneAny(r, 0); } catch (e) { }
        return r;
      };
      try { defProp(JP, 'parse', { configurable: true, writable: true, enumerable: false, value: parse }); } catch (e) { }
      // fetch().json() (does not go through JSON.parse)
      const RP = w.Response && w.Response.prototype;
      const dj = RP && getDesc(RP, 'json');
      if (dj && typeof dj.value === 'function') {
        const origJson = dj.value;
        const json = function () {
          return callApply(origJson, this, arguments).then((r) => { try { pruneAny(r, 0); } catch (e) { } return r; });
        };
        try { defProp(RP, 'json', { configurable: true, writable: true, enumerable: dj.enumerable, value: json }); } catch (e) { }
      }
      // XHR with responseType 'json'
      const XP = w.XMLHttpRequest && w.XMLHttpRequest.prototype;
      const dr = XP && getDesc(XP, 'response');
      const dOpen = XP && getDesc(XP, 'open');
      if (dr && dr.get && dOpen && typeof dOpen.value === 'function') {
        const origOpen = dOpen.value, respGet = dr.get;
        const open = function (method, url) {
          try {
            if (/youtubei\/v1\/(player|next|reel|browse|search|guide)|\/player\?|get_watch|resolve_url/.test(String(url))) {
              defProp(this, 'response', {
                configurable: true,
                get() { const v = callApply(respGet, this, []); if (v && typeof v === 'object') { try { pruneAny(v, 0); } catch (e) { } } return v; },
              });
            }
          } catch (e) { }
          return callApply(origOpen, this, arguments);
        };
        try { defProp(XP, 'open', { configurable: true, writable: true, enumerable: dOpen.enumerable, value: open }); } catch (e) { }
      }
    }

    // ---------------- initial player response (early live detection) ----------------
    function onPlayerResponse(pr) {
      try { pruneAny(pr, 0); } catch (e) { }
      hookYouThere(pr);
      try {
        const det = pr && pr.videoDetails;
        if (cfg.audioOnly && det && det.isLive && det.videoId === currentVid()) reloadForLive(det.videoId);
      } catch (e) { }
    }
    if (w.ytInitialPlayerResponse) { initialPR = w.ytInitialPlayerResponse; onPlayerResponse(initialPR); }
    else {
      try {
        defProp(w, 'ytInitialPlayerResponse', {
          configurable: true, enumerable: true,
          get() { return initialPR; },
          set(v) { initialPR = v; onPlayerResponse(v); },
        });
      } catch (e) { }
    }

    // ---------------- L2 + L3: (Managed)MediaSource patching ----------------
    const audioSBOf = new w.WeakMap();
    const fakes = new w.WeakSet();

    function tooBig(type, limit) {
      const wm = /width=(\d+)/.exec(type), hm = /height=(\d+)/.exec(type);
      if (!wm && !hm) return false;
      const ww = wm ? +wm[1] : 0, hh = hm ? +hm[1] : 0;
      const short = ww && hh ? Math.min(ww, hh) : (hh || ww);
      return short > (limit || 144);
    }
    function makeTypeChecker(orig, isCanPlay) {
      const g = function (type) {
        try {
          if (typeof type === 'string' && cfg.audioOnly && shouldStrip()) {
            if (cfg.forceMSE && /mpegurl/i.test(type)) return isCanPlay ? '' : false;
            if (cfg.clamp && type.indexOf('video/') !== -1 && tooBig(type, smallest.vid === currentVid() ? Math.max(144, smallest.size) : 144)) {
              state.clampHits++;
              return isCanPlay ? '' : false;
            }
          } else if (typeof type === 'string' && cfg.videoCap && type.indexOf('video/') !== -1 && tooBig(type, cfg.videoCap)) {
            return isCanPlay ? '' : false; // Video mode: data-saving quality cap
          }
        } catch (e) { }
        return callApply(orig, this, arguments);
      };
      g.__ytao = true;
      return g;
    }

    const EMPTY_RANGES = {
      length: 0,
      start() { throw new w.DOMException('Index out of range', 'IndexSizeError'); },
      end() { throw new w.DOMException('Index out of range', 'IndexSizeError'); },
    };
    const SB_EVENTS = ['updatestart', 'update', 'updateend', 'error', 'abort', 'bufferedchange'];

    function makeFakeSB(ms, mime) {
      const sb = new w.EventTarget();
      let updating = false, job = 0, mode = 'segments', tso = 0, aws = 0, awe = Infinity;
      const on = {};
      const fire = (type) => {
        const ev = new w.Event(type);
        try { sb.dispatchEvent(ev); } catch (e) { }
        const h = on[type];
        if (typeof h === 'function') { try { callApply(h, sb, [ev]); } catch (e) { log('fake SB handler error', e); } }
      };
      const cycle = () => {
        const mine = ++job;
        updating = true;
        fire('updatestart');
        w.Promise.resolve().then(() => {
          if (mine !== job) return; // aborted
          updating = false;
          fire('update');
          fire('updateend');
        });
      };
      const busy = () => { if (updating) throw new w.DOMException('SourceBuffer is updating', 'InvalidStateError'); };
      const real = () => audioSBOf.get(ms);
      const props = {
        updating: { get: () => updating },
        buffered: { get: () => { const a = real(); try { return a ? a.buffered : EMPTY_RANGES; } catch (e) { return EMPTY_RANGES; } } },
        mode: { get: () => mode, set: (v) => { mode = v; } },
        timestampOffset: { get: () => tso, set: (v) => { tso = +v || 0; } },
        appendWindowStart: { get: () => aws, set: (v) => { aws = +v || 0; } },
        appendWindowEnd: { get: () => awe, set: (v) => { awe = +v; } },
        audioTracks: { get: () => [] },
        videoTracks: { get: () => [] },
        textTracks: { get: () => [] },
        writeHead: { get: () => { const a = real(); return (a && a.writeHead) || 0; } },
        appendBuffer: {
          value(data) {
            busy();
            const n = (data && (data.byteLength || (data.buffer && data.buffer.byteLength))) || 0;
            state.droppedBytes += n;
            cycle();
          },
        },
        appendBufferAsync: { value(data) { return new w.Promise((res, rej) => { try { sb.addEventListener('updateend', () => res(), { once: true }); sb.appendBuffer(data); } catch (e) { rej(e); } }); } },
        remove: { value() { busy(); cycle(); } },
        removeAsync: { value(a, b) { return new w.Promise((res, rej) => { try { sb.addEventListener('updateend', () => res(), { once: true }); sb.remove(a, b); } catch (e) { rej(e); } }); } },
        abort: {
          value() {
            if (!updating) return;
            const mine = ++job;
            updating = false;
            w.Promise.resolve().then(() => { if (mine === job) { fire('abort'); fire('updateend'); } });
          },
        },
        changeType: { value() { } },
        __ytaoFake: { value: mime },
      };
      for (const ev of SB_EVENTS) {
        props['on' + ev] = { get: () => on[ev] || null, set: (f) => { on[ev] = typeof f === 'function' ? f : null; } };
      }
      for (const k in props) {
        const p = props[k];
        p.configurable = true;
        p.enumerable = true;
        defProp(sb, k, p);
      }
      fakes.add(sb);
      return sb;
    }

    function patchMSE() {
      const ctors = [w.ManagedMediaSource, w.MediaSource, w.WebKitMediaSource].filter(Boolean);
      const seenC = new w.Set(), seenP = new w.Set();
      for (const C of ctors) {
        // static isTypeSupported (walk constructor chain: MMS -> MediaSource)
        for (let c = C; c && c !== FP; c = getProto(c)) {
          if (seenC.has(c)) break;
          seenC.add(c);
          const ds = getDesc(c, 'isTypeSupported');
          if (ds && typeof ds.value === 'function' && !ds.value.__ytao) {
            try { defProp(c, 'isTypeSupported', { configurable: true, writable: true, enumerable: ds.enumerable, value: makeTypeChecker(ds.value, false) }); } catch (e) { }
          }
        }
        // prototype addSourceBuffer / removeSourceBuffer
        for (let p = C.prototype; p && p !== OP.prototype; p = getProto(p)) {
          if (seenP.has(p)) break;
          seenP.add(p);
          const da = getDesc(p, 'addSourceBuffer');
          if (da && typeof da.value === 'function' && !da.value.__ytao) {
            const orig = da.value;
            const g = function (type) {
              // A buffer that carries sound as well must stay real
              if (typeof type === 'string' && type.indexOf('video/') !== -1 && !/mp4a|opus|vorbis|[ae]c-3/i.test(type)) {
                let strip = false;
                try { strip = shouldStrip(); } catch (e) { }
                if (strip) {
                  try {
                    const f = makeFakeSB(this, type);
                    state.fakeSB++;
                    state.stripVid = currentVid();
                    state.mseKind = (this.constructor && this.constructor.name) || 'MediaSource';
                    setAttr('fake', state.fakeSB);
                    setAttr('mse', state.mseKind);
                    setAttr('strip', '1');
                    log('video SourceBuffer replaced by stub:', type, 'on', state.mseKind);
                    return f;
                  } catch (e) { log('fake SB failed, using real one', e); }
                }
              }
              const sb = callApply(orig, this, arguments);
              if (typeof type === 'string' && type.indexOf('audio/') !== -1) { try { audioSBOf.set(this, sb); } catch (e) { } }
              state.realSB++;
              state.mseKind = (this.constructor && this.constructor.name) || 'MediaSource';
              setAttr('mse', state.mseKind);
              return sb;
            };
            g.__ytao = true;
            try { defProp(p, 'addSourceBuffer', { configurable: true, writable: true, enumerable: da.enumerable, value: g }); } catch (e) { }
          }
          const dr = getDesc(p, 'removeSourceBuffer');
          if (dr && typeof dr.value === 'function' && !dr.value.__ytao) {
            const orig = dr.value;
            const g = function (sb) { if (fakes.has(sb)) return; return callApply(orig, this, arguments); };
            g.__ytao = true;
            try { defProp(p, 'removeSourceBuffer', { configurable: true, writable: true, enumerable: dr.enumerable, value: g }); } catch (e) { }
          }
        }
      }
      // canPlayType (used for codec + native-HLS probing)
      const MP = w.HTMLMediaElement && w.HTMLMediaElement.prototype;
      const dc = MP && getDesc(MP, 'canPlayType');
      if (dc && typeof dc.value === 'function' && !dc.value.__ytao) {
        try { defProp(MP, 'canPlayType', { configurable: true, writable: true, enumerable: dc.enumerable, value: makeTypeChecker(dc.value, true) }); } catch (e) { }
      }
      setAttr('msepresent', ctors.length ? ctors.map((c) => c.name).join('+') : 'none');
    }
    if (cfg.audioOnly || cfg.videoCap) patchMSE(); // video cap needs the type checker too

    // ---------------- Locked-screen diagnostics ----------------
    // A timeline of what happens while the phone is locked, for track changes that stall until unlock
    // (Details → "Locked screen"). Event-driven; the frame counter is one flag check per frame while visible.
    const ld = { cycle: 0, resumed: false, log: [], lockedAt: 0, lastTick: 0, raf: new w.Set(), endedAt: 0, skipped: false, manual: false, lastTrack: false, verdict: '', title: '', el: null };
    const LD_KEY = 'ytao-lockdiag'; // this tab only: a reload (or iOS discarding the page) must not lose the timeline
    const hms = (t) => { const x = new w.Date(t), p = (n) => (n < 10 ? '0' : '') + n; return p(x.getHours()) + ':' + p(x.getMinutes()) + ':' + p(x.getSeconds()); };
    function ldLog(msg) {
      ld.log.push(hms(now()) + ' ' + msg);
      if (ld.log.length > 90) ld.log.shift();
      ldShow();
      try { w.sessionStorage.setItem(LD_KEY, JSON.stringify({ log: ld.log, verdict: ld.verdict, waiting: ld.lockedAt ? ldWaiting() : '' })); } catch (e) { }
    }
    const ldShow = () => setAttr('lockdiag', (ld.verdict ? ld.verdict + '\n' : '') + ld.log.join('\n'));
    // What a locked page is still waiting for, or '' when no track change is pending
    function ldWaiting() {
      if (!ld.endedAt) return '';
      if (ld.lastTrack) return 'Last lock: the last track of the playlist ended ' + hms(ld.endedAt) + ' and nothing followed (a stall if the playlist repeats)';
      return 'Last lock: ' + (ld.skipped ? 'you pressed Next ' : 'track ended ') + hms(ld.endedAt) + ', next track did NOT start';
    }
    function isLastTrack() {
      try {
        const p = getPlayer(), list = p && p.getPlaylist && p.getPlaylist();
        return Array.isArray(list) && list.length > 0 && p.getPlaylistIndex() === list.length - 1;
      } catch (e) { return false; }
    }
    try {
      const s = JSON.parse(w.sessionStorage.getItem(LD_KEY) || 'null');
      if (s && Array.isArray(s.log) && s.log.length) {
        ld.log = s.log.filter((x) => typeof x === 'string').slice(-60);
        ld.verdict = s.waiting ? s.waiting + ' before the page reloaded' : typeof s.verdict === 'string' ? s.verdict : '';
        ld.log.push(hms(now()) + ' page loaded again');
        ldShow();
      }
    } catch (e) { }
    function ldBeat() {
      const t = now();
      if (ld.lockedAt && ld.lastTick && t - ld.lastTick > 8000) ldLog('no script timer ran for ' + Math.round((t - ld.lastTick) / 1000) + ' s');
      ld.lastTick = t;
      if (!ld.lockedAt) return;
      let mt = '';
      try { const md = w.navigator.mediaSession && w.navigator.mediaSession.metadata; mt = (md && md.title) || ''; } catch (e) { }
      if (mt !== ld.title) { ld.title = mt; ldLog('lock-screen title: ' + (mt.slice(0, 40) || '(none)')); }
    }
    function ldVis(h, note) {
      if (h) {
        if (ld.lockedAt) return;
        ld.cycle++; ld.resumed = false; ld.verdict = '';
        ld.lockedAt = ld.lastTick = now(); ld.raf.clear(); ld.endedAt = 0; ld.skipped = ld.manual = ld.lastTrack = false;
        try { const md = w.navigator.mediaSession && w.navigator.mediaSession.metadata; ld.title = (md && md.title) || ''; } catch (e) { ld.title = ''; }
        ld.el = getVideo();
        let as = '';
        try { const s = w.navigator.audioSession; as = s ? ' | audio session: ' + (s.type || '?') + (s.state ? '/' + s.state : '') : ''; } catch (e) { }
        ldLog((note || 'locked') + (ld.el ? ' | playing through <' + ld.el.tagName.toLowerCase() + '>' : '') + as);
      } else if (ld.lockedAt) {
        ldBeat();
        ld.el = null;
        if (ld.endedAt) ld.verdict = ldWaiting() + (ld.lastTrack ? '' : ' until unlock');
        const locked = Math.round((now() - ld.lockedAt) / 1000);
        ld.lockedAt = ld.endedAt = 0; // before logging: nothing is pending any more
        ldLog('unlocked after ' + locked + ' s' + (ld.raf.size ? ' | ' + ld.raf.size + ' frame jobs were waiting' : ''));
      }
      if (cfg.gapBridge) w.setTimeout(() => { try { bridgeCheck(); } catch (e) { } }, 0); // lock / unlock
    }
    // Between tracks YouTube may load the next one in another element, so every player element counts then.
    const ldMedia = (v) => isPlayerMedia(v) || (!!ld.endedAt && inPlayer(v));
    for (const ev of ['ended', 'emptied', 'loadstart', 'loadedmetadata', 'playing', 'pause', 'waiting', 'stalled', 'error']) {
      d.addEventListener(ev, (e) => {
        if (!ld.lockedAt) return;
        const v = e.target;
        if (!ldMedia(v)) return;
        const t = typeof v.currentTime === 'number' ? v.currentTime.toFixed(1) : '?';
        if (ev === 'ended') { ld.endedAt = now(); ld.skipped = ld.manual = false; ld.lastTrack = isLastTrack(); }
        if (ld.el && v !== ld.el) ldLog('player switched to a NEW <' + v.tagName.toLowerCase() + '> element'); // a new element has no playback permission
        ld.el = v;
        if (ev === 'playing' && ld.endedAt) {
          ld.verdict = 'Last lock: next track started while locked, ' + (ld.manual ? 'but only when you pressed Play, ' : '')
            + ((now() - ld.endedAt) / 1000).toFixed(1) + ' s after ' + (ld.skipped ? 'you pressed Next' : 'the previous ended') + (v.muted ? ' (MUTED)' : '');
          ld.endedAt = 0; ld.skipped = ld.manual = ld.lastTrack = false;
        }
        ldLog(ev + ' t=' + t + (ev === 'loadstart' ? ' ' + currentVid() : '') + (ev === 'error' && v.error ? ' code=' + v.error.code : '') + (v.muted ? ' muted' : ''));
      }, true);
    }
    // Why play() of the player element fails while locked: NotAllowedError = iOS refused (no gesture / audio
    // session can't restart in the background), AbortError = interrupted by a new load.
    try {
      const MPd = w.HTMLMediaElement.prototype, opd = MPd.play;
      if (typeof opd === 'function') {
        MPd.play = function () {
          const r = callApply(opd, this, arguments);
          try {
            if (ld.lockedAt && r && typeof r.then === 'function' && ldMedia(this)) {
              const cycle = ld.cycle;
              r.then(() => { }, (err) => { if (ld.lockedAt && ld.cycle === cycle) ldLog('play() rejected: ' + ((err && err.name) || err)); });
            }
          } catch (e) { }
          return r;
        };
      }
    } catch (e) { }
    try {
      const nRaf = w.requestAnimationFrame;
      if (typeof nRaf === 'function') {
        w.requestAnimationFrame = function (cb) {
          if (!ld.lockedAt || typeof cb !== 'function') return callApply(nRaf, w, [cb]);
          const f = cb;
          const id = callApply(nRaf, w, [function (ts) { ld.raf.delete(id); return callApply(f, this, [ts]); }]);
          ld.raf.add(id);
          return id;
        };
        const nCaf = w.cancelAnimationFrame;
        if (typeof nCaf === 'function') w.cancelAnimationFrame = function (id) { ld.raf.delete(id); return callApply(nCaf, w, [id]); };
      }
    } catch (e) { }

    // ---------------- Background play ----------------
    let intentUntil = 0;
    const markIntent = (ms) => { intentUntil = now() + (ms || 2000); };
    // Once playback starts, the tap or button that started it is used up: a pause right after it is not yours.
    d.addEventListener('play', (e) => { if (isPlayerMedia(e.target)) intentUntil = 0; }, true);
    let pauseUntil = 0; // you pressed pause or stop on the lock screen, headphones or car
    // You have pressed play (or anything) yourself on this page: a tap on the page or the bar, or a button on the
    // lock screen, Control Center, headphones or a car (Media Session). Until then a page that starts by itself is
    // paused (noAutoplay) and a muted autoplay is unmuted (autoUnmute).
    let sawTap = false;
    let realHidden = () => !!d.hidden; // replaced by the native getter when bgPlay spoofs visibility

    function syncVisibility() {
      const hidden = realHidden();
      setAttr('hidden', hidden ? '1' : '0');
      ldVis(hidden);
      if (!hidden) w.setTimeout(() => { try { resumeDates(); onTick(); } catch (err) { } }, 50);
    }
    if (!cfg.bgPlay) d.addEventListener('visibilitychange', syncVisibility, true);
    if (cfg.bgPlay) {
      const DP = w.Document.prototype;
      const hidDesc = getDesc(DP, 'hidden');
      const hidGet = hidDesc && hidDesc.get;
      realHidden = () => { try { return hidGet ? !!callApply(hidGet, d, []) : false; } catch (e) { return false; } };

      const fixed = { hidden: false, visibilityState: 'visible', webkitHidden: false, webkitVisibilityState: 'visible' };
      for (const target of [DP, d]) {
        for (const k in fixed) {
          const v = fixed[k];
          try { defProp(target, k, { configurable: true, enumerable: true, get() { return v; } }); } catch (e) { }
        }
      }
      try { DP.hasFocus = function () { return true; }; } catch (e) { }

      const onVis = (e) => {
        const h = realHidden();
        if (h) { if (!state.hiddenSince) state.hiddenSince = now(); }
        else state.hiddenSince = 0;
        syncVisibility();
        e.stopImmediatePropagation();
      };
      for (const t of ['visibilitychange', 'webkitvisibilitychange']) {
        w.addEventListener(t, onVis, true);
        d.addEventListener(t, onVis, true);
      }
      w.addEventListener('blur', (e) => { if (e.target === w || e.target === d) e.stopImmediatePropagation(); }, true);
      w.addEventListener('freeze', (e) => e.stopImmediatePropagation(), true);
      // mweb autoplay-pause event (from #484611)
      w.addEventListener('player-autonav-pause', (e) => e.stopImmediatePropagation(), true);

      // Real user gestures = intent (synthetic keep-alive events are untrusted)
      for (const t of ['pointerdown', 'touchstart', 'keydown', 'click']) {
        d.addEventListener(t, (e) => { if (e.isTrusted) markIntent(2000); }, true);
      }

      // Pause guard
      const MP = w.HTMLMediaElement.prototype;
      const pd = getDesc(MP, 'pause');
      if (pd && typeof pd.value === 'function') {
        const origPause = pd.value;
        const g = function () {
          try {
            if (realHidden() && now() > intentUntil && !this.ended && this.isConnected && !ownMedia.has(this) && isPlayerMedia(this)) {
              state.blockedPauses++;
              setAttr('blocked', state.blockedPauses);
              log('blocked background pause()');
              if (ld.lockedAt) ldLog('blocked a pause() (not from you)');
              return;
            }
          } catch (e) { }
          return callApply(origPause, this, arguments);
        };
        try { defProp(MP, 'pause', { configurable: true, writable: true, enumerable: pd.enumerable, value: g }); } catch (e) { }
      }

      // Auto-resume once if something (WebKit/YouTube) paused it right after backgrounding
      d.addEventListener('pause', (e) => {
        const v = e.target;
        if (!v || typeof v.play !== 'function' || v.ended || !isPlayerMedia(v)) return;
        if (!realHidden() || now() < intentUntil) return;
        if (!ld.resumed && state.hiddenSince && now() - state.hiddenSince < 5000) {
          const cycle = ld.cycle;
          w.setTimeout(() => {
            if (cycle !== ld.cycle || ld.resumed) return;
            if (v.paused && !v.ended && realHidden() && now() >= intentUntil && isPlayerMedia(v)) {
              ld.resumed = true;
              state.resumes++;
              setAttr('resumes', state.resumes);
              log('auto-resume after background pause');
              if (ld.lockedAt) ldLog('auto-resumed after a pause');
              try { const p = v.play(); if (p && p.catch) p.catch(() => { }); } catch (err) { }
            }
          }, 400);
        }
      }, true);

      // Lock screen / Control Center (Media Session)
      const ms = w.navigator.mediaSession;
      const MSP = w.MediaSession && w.MediaSession.prototype;
      const origSAH = MSP && MSP.setActionHandler;
      if (ms && typeof origSAH === 'function') {
        const pageHandlers = new w.Map();
        const seekBy = (sec) => {
          const p = getPlayer(), v = getVideo();
          try {
            if (p && p.seekTo && p.getCurrentTime) return p.seekTo(Math.max(0, p.getCurrentTime() + sec), true);
          } catch (e) { }
          if (v) v.currentTime = Math.max(0, v.currentTime + sec);
        };
        const clickBtn = (sel) => { const b = d.querySelector(sel); if (b) { b.click(); return true; } return false; };
        const defaults = {
          play() { const p = getPlayer(); if (p && p.playVideo) p.playVideo(); else { const v = getVideo(); if (v) v.play(); } },
          pause() { const p = getPlayer(); if (p && p.pauseVideo) p.pauseVideo(); else { const v = getVideo(); if (v) v.pause(); } },
          stop() { defaults.pause(); },
          nexttrack() {
            const p = getPlayer();
            if (p && p.nextVideo) return p.nextVideo();
            clickBtn('.ytp-next-button, button[aria-label^="Next"]');
          },
          previoustrack() {
            const p = getPlayer(), v = getVideo();
            const t = (p && p.getCurrentTime) ? p.getCurrentTime() : (v ? v.currentTime : 0);
            if (t > 3) return seekBy(-t);
            if (p && p.previousVideo) return p.previousVideo();
            if (!clickBtn('.ytp-prev-button, button[aria-label^="Previous"]')) seekBy(-t);
          },
          seekbackward(det) { seekBy(-((det && det.seekOffset) || 10)); },
          seekforward(det) { seekBy((det && det.seekOffset) || 10); },
          seekto(det) {
            if (!det || typeof det.seekTime !== 'number') return;
            const p = getPlayer();
            if (p && p.seekTo) p.seekTo(det.seekTime, true);
            else { const v = getVideo(); if (v) v.currentTime = det.seekTime; }
          },
        };
        const trackActs = ['previoustrack', 'nexttrack'];
        const seekActs = ['seekbackward', 'seekforward'];
        const ours = ['play', 'pause', 'stop', 'seekto'].concat(cfg.lockButtons === 'seek' ? seekActs : trackActs);
        const suppressed = cfg.lockButtons === 'seek' ? trackActs : seekActs;
        const master = (action) => function (details) {
          markIntent(2500);
          pauseUntil = action === 'pause' || action === 'stop' ? now() + 2500 : 0;
          // A lock-screen / car / headphone button is your own action (WebKit runs it as a user gesture), like a
          // tap: without this a playlist started from the car had every next track paused by noAutoplay.
          sawTap = true;
          if (ld.lockedAt) {
            if (action === 'nexttrack') { ld.endedAt = now(); ld.skipped = true; ld.manual = ld.lastTrack = false; }
            else if (action === 'play' && ld.endedAt) ld.manual = true;
            ldLog('button: ' + action + ' (lock screen / car / headphones)');
          }
          if (action === 'play') { try { unmuteOnce(); } catch (e) { } }
          try { bridge.refused = false; bridgePrime(); } catch (e) { log('bridge prime failed', e); }
          const h = pageHandlers.get(action);
          try { return h ? callApply(h, this, [details]) : defaults[action](details); } catch (e) { log('media action error', action, e); }
        };
        MSP.setActionHandler = function (action, handler) {
          if (ours.indexOf(action) !== -1) { pageHandlers.set(action, handler || null); return; }
          if (suppressed.indexOf(action) !== -1) return; // keep lock-screen buttons the way you chose
          return callApply(origSAH, this, arguments);
        };
        for (const a of ours) { try { callApply(origSAH, ms, [a, master(a)]); } catch (e) { } }
        for (const a of suppressed) { try { callApply(origSAH, ms, [a, null]); } catch (e) { } }

        let lastPos = 0;
        d.addEventListener('timeupdate', (e) => {
          const v = e.target;
          if (!v || now() - lastPos < 1000 || v !== getVideo()) return;
          lastPos = now();
          try {
            if (isFinite(v.duration) && v.duration > 0 && ms.setPositionState) {
              ms.setPositionState({ duration: v.duration, playbackRate: v.playbackRate || 1, position: Math.min(Math.max(0, v.currentTime), v.duration) });
            }
          } catch (err) { }
        }, true);
        d.addEventListener('play', (e) => { if (!isPlayerMedia(e.target)) return; try { ms.playbackState = 'playing'; } catch (err) { } }, true);
        d.addEventListener('pause', (e) => { if (!isPlayerMedia(e.target)) return; try { ms.playbackState = 'paused'; } catch (err) { } }, true);
      }
    }

    function updateMetadata(vid) {
      const ms = w.navigator.mediaSession;
      if (!ms || !w.MediaMetadata || !vid || isShorts()) return;
      let title = '', author = '';
      const vd = playerVideoData();
      if (vd && vd.video_id === vid) { title = vd.title || ''; author = vd.author || ''; }
      if (!title) title = (d.title || '').replace(/ - YouTube$/, '');
      if (!title) return;
      const cur = ms.metadata;
      if (cur && cur.title === title && cur.artwork && cur.artwork.length) return;
      try {
        ms.metadata = new w.MediaMetadata({
          title, artist: author, album: 'YouTube',
          artwork: [
            { src: 'https://i.ytimg.com/vi/' + vid + '/hqdefault.jpg', sizes: '480x360', type: 'image/jpeg' },
          ],
        });
      } catch (e) { }
    }

    // ---------------- Gap bridge (experimental, off by default) ----------------
    // WebKit turns the audio session off the moment an <audio> track ends, and iOS won't turn it back on for a
    // locked (background) app, so the next playlist track can't start until unlock. While the phone is locked and
    // the player plays with sound, a detached, looping, unmuted <audio> of digital silence keeps "playing audio"
    // true across the gap between tracks (WebKit doesn't look at the samples). It is primed (played once) inside
    // your first tap or lock-screen/car button, since starting it later needs a gesture. Stops on unlock, when you
    // pause, or 30 s after the player stopped (end of the playlist). Detached, so getVideo() never sees it.
    const bridge = { el: null, primed: false, on: false, starts: 0, err: '', idleSince: 0, why: '', refused: false };
    function bridgeAttr() {
      if (!cfg.gapBridge) return;
      setAttr('bridge', (bridge.primed ? 'ready' : 'not primed yet: tap the page or press play') + (bridge.on ? ' | ON now' : '') +
        ' | started ' + bridge.starts + 'x' + (bridge.why ? ' | last stop: ' + bridge.why : '') + (bridge.err ? ' | error: ' + bridge.err : ''));
    }
    function bridgeEl() {
      if (bridge.el) return bridge.el;
      const n = 4000, buf = new w.ArrayBuffer(44 + n), dv = new w.DataView(buf); // 0.5 s, 8 kHz, 8-bit mono silence
      const str = (o, t) => { for (let i = 0; i < t.length; i++) dv.setUint8(o + i, t.charCodeAt(i)); };
      str(0, 'RIFF'); dv.setUint32(4, 36 + n, true); str(8, 'WAVE'); str(12, 'fmt ');
      dv.setUint32(16, 16, true); dv.setUint16(20, 1, true); dv.setUint16(22, 1, true);
      dv.setUint32(24, 8000, true); dv.setUint32(28, 8000, true); dv.setUint16(32, 1, true); dv.setUint16(34, 8, true);
      str(36, 'data'); dv.setUint32(40, n, true);
      for (let i = 0; i < n; i++) dv.setUint8(44 + i, 128);
      const a = d.createElement('audio');
      a.loop = true; a.preload = 'auto';
      a.setAttribute('data-ytao-bridge', '1');
      a.src = w.URL.createObjectURL(new w.Blob([buf], { type: 'audio/wav' }));
      ownMedia.add(a);
      bridge.el = a;
      return a;
    }
    const mainAudible = () => { const v = getVideo(); return !!(v && !v.paused && !v.ended && !v.muted); };
    function bridgePlay(why) {
      const a = bridgeEl();
      if (!bridge.on) { bridge.on = true; bridge.starts++; bridge.idleSince = 0; if (ld.lockedAt) ldLog('gap bridge on (' + why + ')'); }
      try {
        const r = a.play();
        if (r && typeof r.then === 'function') r.then(() => { }, (err) => {
          bridge.on = false; bridge.refused = true; bridge.err = (err && err.name) || String(err); // no retry until unlock or a button
          if (ld.lockedAt) ldLog('gap bridge play() rejected: ' + bridge.err);
          bridgeAttr();
        });
      } catch (e) { bridge.on = false; bridge.refused = true; bridge.err = e.name || String(e); }
      bridgeAttr();
    }
    function bridgeStop(why) {
      if (!bridge.on) return;
      bridge.on = false; bridge.why = why; bridge.idleSince = 0;
      try { bridge.el.pause(); } catch (e) { }
      if (ld.lockedAt) ldLog('gap bridge off (' + why + ')');
      bridgeAttr();
    }
    function bridgePrime() { // call only inside a user gesture
      if (!cfg.gapBridge || bridge.primed) return;
      const a = bridgeEl();
      try {
        const r = a.play();
        const done = () => { bridge.primed = true; bridge.err = ''; if (!bridge.on) { try { a.pause(); } catch (e) { } } bridgeAttr(); };
        if (r && typeof r.then === 'function') r.then(done, (err) => { bridge.err = 'prime: ' + ((err && err.name) || err); bridgeAttr(); });
        else done();
      } catch (e) { bridge.err = 'prime: ' + (e.name || e); bridgeAttr(); }
    }
    function bridgeCheck() { // on lock, on player events, on the 1.5 s tick
      if (!cfg.gapBridge || !bridge.primed) return;
      if (!realHidden()) { bridge.refused = false; bridgeStop('unlocked'); return; }
      if (mainAudible()) { bridge.idleSince = 0; if (!bridge.on && !bridge.refused) bridgePlay('locked, playing'); return; }
      if (bridge.on) {
        if (!bridge.idleSince) bridge.idleSince = now();
        else if (now() - bridge.idleSince > 30000) bridgeStop('player stopped for 30 s');
      }
    }
    if (cfg.gapBridge) {
      bridgeAttr();
      try { if (w.navigator.audioSession) w.navigator.audioSession.type = 'playback'; } catch (e) { }
      // window capture: runs before the controls bar stops its own taps
      for (const t of ['touchend', 'click']) w.addEventListener(t, (e) => { if (e.isTrusted) bridgePrime(); }, true);
      d.addEventListener('playing', (e) => { if (e.target === getVideo()) bridgeCheck(); }, true);
      d.addEventListener('pause', (e) => {
        if (!isPlayerMedia(e.target) || e.target.ended) return;
        // Only a pause: YouTube also pauses the old track when you press Next, which is the gap to bridge
        if (now() < pauseUntil) bridgeStop('you paused'); // your pause: let the car/lock screen show paused
      }, true);
    }

    // ---------------- Keep-alive (inactivity pause) ----------------
    function keepAlive() {
      if (!cfg.noAutoPause || !currentVid()) return;
      const media = getVideo();
      if (!media || media.paused || media.ended) return;
      try { if (typeof w._lact === 'number') w._lact = now(); } catch (e) { }
      try {
        for (const t of ['keydown', 'keyup']) {
          d.dispatchEvent(new w.KeyboardEvent(t, { bubbles: true, cancelable: true, keyCode: 18, which: 18, key: 'Alt' }));
        }
      } catch (e) { }
    }
    if (cfg.noAutoPause) w.setInterval(keepAlive, 55000 + Math.floor(Math.random() * 10000));

    function isShown(el) {
      if (el.closest('[hidden], [aria-hidden="true"]')) return false;
      for (let n = el; n && n.nodeType === 1; n = n.parentElement) if (w.getComputedStyle(n).display === 'none') return false;
      return w.getComputedStyle(el).visibility !== 'hidden';
    }
    function dismissStillWatching() {
      if (!cfg.noAutoPause) return;
      const cands = d.querySelectorAll('yt-confirm-dialog-renderer, tp-yt-paper-dialog, [role="dialog"], [role="alertdialog"], dialog');
      for (const dlg of cands) {
        if (dlg.id === 'ytao-panel' || dlg.hidden || dlg.getAttribute('aria-hidden') === 'true') continue;
        const txt = dlg.textContent || '';
        if (!/\b(?:continue watching|(?:are you |you )?still watching)\s*\?/i.test(txt)) continue;
        if (!isShown(dlg)) continue; // YouTube keeps a closed dialog in the page: its "Yes" would undo your pause
        const btns = dlg.querySelectorAll('button, [role="button"], yt-button-renderer, tp-yt-paper-button');
        let target = null;
        for (const b of btns) { if (/^\s*(yes|continue(?: watching)?|ok)\s*$/i.test(b.textContent || b.getAttribute('aria-label') || '')) { target = b; break; } }
        if (target && (target.disabled || target.getAttribute('aria-disabled') === 'true')) continue;
        if (target) {
          target.click();
          log('dismissed "Continue watching?"');
          const v = getVideo();
          if (v && v.paused) { try { const p = v.play(); if (p && p.catch) p.catch(() => { }); } catch (e) { } }
          break;
        }
      }
    }

    // ---------------- Ad auto-skip (anything that survives pruning) ----------------
    const SKIP_SEL = '.ytp-skip-ad-button, .ytp-ad-skip-button, .ytp-ad-skip-button-modern, .ytp-ad-skip-button-slot button, button[id^="skip-button"], .ytp-ad-overlay-close-button';
    let inAd = false, adMedia = null, mutedBefore = false, unmuteAfterAd = false;
    function restoreAdMute() {
      if (adMedia) adMedia.muted = mutedBefore;
      adMedia = null;
    }
    function adEnded() {
      inAd = lastSsap = false;
      setAttr('ad', '0');
      restoreAdMute();
      if (unmuteAfterAd) {
        unmuteAfterAd = false;
        const p = getPlayer();
        try { if (p && typeof p.unMute === 'function') p.unMute(); } catch (e) { }
      }
      try { syncBar(); } catch (e) { }
    }
    // The player's ad class can outlast the ad, or arrive before it: never seek the video you asked for to its end.
    function isContent(v) {
      const pr = playerResponse(), det = pr && pr.videoDetails;
      const length = det && det.videoId === currentVid() ? +det.lengthSeconds : 0;
      return length > 0 && Math.abs(v.duration - length) < 2;
    }
    let lastSsapCheck = 0, lastSsap = false, observedPlayer = null;
    function adTick() {
      const p = getPlayer();
      if (!p) {
        if (inAd) adEnded();
        return;
      }
      // Stats-for-nerds is comparatively expensive: only poll it every 1.5 s (or continuously while an ad is active)
      if (cfg.adSkip && (inAd || now() - lastSsapCheck > 1500)) {
        lastSsapCheck = now();
        try {
          const s = typeof p.getStatsForNerds === 'function' ? p.getStatsForNerds() : null;
          lastSsap = !!(s && typeof s.debug_info === 'string' && s.debug_info.indexOf('SSAP, AD') === 0);
        } catch (e) { lastSsap = false; }
      }
      const ssap = lastSsap;
      const showing = ssap || (p.classList && (p.classList.contains('ad-showing') || p.classList.contains('ad-interrupting')));
      if (showing && !cfg.adSkip) { // not skipping: still hide the bar, which would cover YouTube's Skip button
        if (inAd) return;
        inAd = true;
        setAttr('ad', '1');
        if (root.hasAttribute('data-ytao-sbmute')) d.dispatchEvent(new w.Event('ytao-ad-start'));
        try { syncBar(); } catch (e) { }
      } else if (showing) {
        const v = getVideo();
        if (!inAd) { inAd = true; state.adsSkipped++; setAttr('skipped', state.adsSkipped); setAttr('ad', '1'); log(ssap ? 'server-stitched ad -> skipping' : 'ad playing -> skipping'); }
        if (v && adMedia !== v) {
          restoreAdMute();
          // Hand off synchronously before remembering the listener's original volume.
          if (root.hasAttribute('data-ytao-sbmute')) d.dispatchEvent(new w.Event('ytao-ad-start'));
          adMedia = v; mutedBefore = v.muted; v.muted = true;
        }
        const btn = d.querySelector(SKIP_SEL);
        if (btn) { try { btn.click(); } catch (e) { } }
        if (ssap) {
          // uBO's approach for SSAP ads: seek the player to the end of the stitched ad
          try { const ps = p.getProgressState && p.getProgressState(); if (ps && ps.duration > 0 && p.seekTo) p.seekTo(ps.duration); } catch (e) { }
        } else if (v && isFinite(v.duration) && v.duration > 0 && v.currentTime < v.duration - 0.3 && !isContent(v)) {
          try { v.currentTime = v.duration; } catch (e) { }
        }
      } else if (inAd) adEnded();
    }
    // Event-driven: player class changes (ad-showing) + timeupdate while playing; slow fallback timer
    let adObserver;
    function watchPlayerClass() {
      const p = getPlayer();
      if (p === observedPlayer) return;
      if (adObserver) adObserver.disconnect();
      observedPlayer = p;
      if (!p) return;
      try {
        if (!adObserver) adObserver = new w.MutationObserver(adTick);
        adObserver.observe(p, { attributes: true, attributeFilter: ['class'] });
      } catch (e) { }
    }
    {
      let lastTU = 0;
      d.addEventListener('timeupdate', () => { if (inAd || now() - lastTU > 500) { lastTU = now(); adTick(); } }, true);
      for (const t of ['loadedmetadata', 'playing', 'durationchange']) d.addEventListener(t, () => { watchPlayerClass(); adTick(); }, true);
      watchPlayerClass();
    }

    function audioFormat() {
      const p = getPlayer();
      try {
        const vs = p && typeof p.getVideoStats === 'function' ? p.getVideoStats() : null;
        if (vs && vs.afmt) return String(vs.afmt);
      } catch (e) { }
      try {
        const s = p && typeof p.getStatsForNerds === 'function' ? p.getStatsForNerds() : null;
        const m = s && /\b(opus|mp4a[\w.]*)\s*\((\d+)\)/i.exec(s.codecs || '');
        if (m) return m[2] + ' ' + m[1];
      } catch (e) { }
      return '';
    }
    const AFMT_NAMES = { 139: 'AAC 48k', 140: 'AAC 128k', 141: 'AAC 256k', 249: 'Opus ~50k', 250: 'Opus ~70k', 251: 'Opus ~130-160k', 774: 'Opus 256k' };

    // ---------------- Always-expanded description ----------------
    // Mobile: render the full text from the player response under the action bar
    // (YouTube only shows it in a pop-up sheet). Desktop: press YouTube's own "...more".
    const DESC_ANCHORS = ['ytm-slim-video-action-bar-renderer', 'ytm-slim-video-metadata-section-renderer', 'ytm-slim-video-information-renderer']; // priority order
    const TOKEN_RE = /(https?:\/\/(?:[^\s<>"'（）()]|\([^\s<>"'()]*\))*(?:[^\s<>"'.,;:!?（）()]|\([^\s<>"'()]*\)))|(\b(?:\d{1,2}:)?\d{1,2}:\d{2}\b)/g;
    let descTriedFor = '';
    function toSeconds(ts) { return ts.split(':').reduce((a, b) => a * 60 + (+b), 0); }
    function seekTo(sec) {
      const p = getPlayer();
      try { if (p && p.seekTo) { p.seekTo(sec, true); return; } } catch (e) { }
      const v = getVideo(); if (v) v.currentTime = sec;
    }
    const badTime = (ts, length) => ts.split(':').slice(1).some((n) => +n > 59) || (length > 0 && toSeconds(ts) >= length);
    function fillDescription(box, text, length) {
      let last = 0, m;
      TOKEN_RE.lastIndex = 0;
      while ((m = TOKEN_RE.exec(text))) {
        if (m[2] && badTime(m[2], length)) continue; // a clock time or a length, not a place in this video
        if (m.index > last) box.appendChild(d.createTextNode(text.slice(last, m.index)));
        const a = d.createElement('a');
        a.textContent = m[0];
        if (m[1]) { a.href = m[1]; a.target = '_blank'; a.rel = 'noopener noreferrer'; }
        else {
          const sec = toSeconds(m[2]);
          a.href = '#'; a.className = 'ytao-ts';
          // A timestamp leading a tracklist line makes the entire track a target. Keep inline links independent.
          if (!m.index || text[m.index - 1] === '\n') {
            const end = text.indexOf('\n', TOKEN_RE.lastIndex);
            const tail = text.slice(TOKEN_RE.lastIndex, end < 0 ? text.length : end);
            if (!/https?:\/\/|\b\d{1,2}:\d{2}\b/.test(tail)) {
              const name = d.createElement('span');
              name.textContent = tail;
              a.setAttribute('data-track', '');
              a.appendChild(name);
              TOKEN_RE.lastIndex += tail.length;
            }
          }
          a.addEventListener('click', (e) => { e.preventDefault(); e.stopPropagation(); seekTo(sec); });
        }
        box.appendChild(a);
        last = TOKEN_RE.lastIndex;
      }
      if (last < text.length) box.appendChild(d.createTextNode(text.slice(last)));
    }
    function renderDescription(vid) {
      if (!cfg.expandDesc || realHidden() || w.location.pathname !== '/watch') return;
      if (w.location.hostname.indexOf('m.') !== 0) {
        // desktop layout: expand YouTube's own description once per video
        if (descTriedFor === vid) return;
        const btn = d.querySelector('ytd-watch-metadata #description-inline-expander #expand, ytd-text-inline-expander#description-inline-expander #expand');
        if (btn && btn.getClientRects().length) { btn.click(); descTriedFor = vid; }
        return;
      }
      const existing = d.getElementById('ytao-desc');
      if (existing && existing.isConnected && existing.getAttribute('data-vid') === vid) return;
      if (existing && existing.getAttribute('data-vid') !== vid) existing.remove(); // old video's text must not linger (its timestamps would seek this one)
      const pr = playerResponse();
      const det = pr && pr.videoDetails;
      if (!det || det.videoId !== vid) return;
      let anchor = null;
      for (const sel of DESC_ANCHORS) { anchor = d.querySelector(sel); if (anchor) break; }
      if (!anchor) return;
      const box = existing || d.createElement('div');
      box.id = 'ytao-desc';
      box.setAttribute('data-vid', vid);
      box.textContent = '';
      const mf = pr.microformat && pr.microformat.playerMicroformatRenderer;
      const bits = [];
      if (det.viewCount && !isNaN(+det.viewCount)) bits.push((+det.viewCount).toLocaleString() + ' views');
      const dateStr = mf && (mf.publishDate || mf.uploadDate);
      if (dateStr && fmtDate(dateStr)) bits.push(fmtDate(dateStr));
      if (bits.length) {
        const meta = d.createElement('div');
        meta.className = 'ytao-desc-meta';
        meta.textContent = bits.join(' · ');
        box.appendChild(meta);
      }
      const body = d.createElement('div');
      body.className = 'ytao-desc-body';
      fillDescription(body, det.shortDescription || '', +det.lengthSeconds || 0);
      if (!body.childNodes.length) body.textContent = 'No description.';
      box.appendChild(body);
      anchor.insertAdjacentElement('afterend', box);
    }
    if (cfg.expandDesc) {
      d.addEventListener('yt-navigate-finish', () => w.setTimeout(() => renderDescription(currentVid()), 400), true);
      d.addEventListener('loadedmetadata', () => renderDescription(currentVid()), true);
    }

    // ---------------- Exact upload dates (DD/MM/YYYY) ----------------
    // Watch page: from the player's microformat (free). Feed cards: YouTube only sends "4 years ago",
    // so each card that scrolls into view gets one /player lookup, cached forever in localStorage.
    function fmtDate(iso) {
      const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso || '');
      return m ? m[3] + '/' + m[2] + '/' + m[1] : '';
    }
    // "4 yr ago", "7 days ago", "Streamed 2 years ago", "an hour ago", "3 wk ago" ...
    const REL_RE = /\b(?:\d+\s*|(?:an?|one)\s+)(?:s|secs?|seconds?|m|mins?|minutes?|h|hrs?|hours?|d|days?|w|wks?|weeks?|mo|mos|months?|y|yrs?|years?)\.?\s+ago\b/i;
    const DATE_CARD_SEL = 'ytm-rich-item-renderer, ytm-video-with-context-renderer, ytm-compact-video-renderer, ytm-grid-video-renderer, ytm-playlist-video-renderer, ytd-rich-item-renderer, ytd-video-renderer, ytd-grid-video-renderer, ytd-compact-video-renderer, yt-lockup-view-model';
    const DATE_STORE = 'ytao-dates-v1';
    const dateCache = Object.create(null);
    if (cfg.exactDates) {
      try {
        const raw = JSON.parse(w.localStorage.getItem(DATE_STORE) || '{}');
        for (const id of Object.keys(raw).slice(-4000)) {
          if (/^[\w-]{11}$/.test(id) && typeof raw[id] === 'string' && fmtDate(raw[id])) dateCache[id] = raw[id].slice(0, 10);
        }
      } catch (e) { }
    }
    let dateDirty = false, dateActive = 0, datePausedUntil = 0;
    const dateQueue = new Map(), datePending = new Set(), dateMisses = new Map();
    let resumeDates = () => { };
    state.datesFetched = 0;

    function saveDates() {
      if (!dateDirty) return;
      dateDirty = false;
      try {
        const keys = Object.keys(dateCache);
        if (keys.length > 4000) for (const k of keys.slice(0, keys.length - 3000)) delete dateCache[k]; // keep newest 3000
        w.localStorage.setItem(DATE_STORE, JSON.stringify(dateCache));
      } catch (e) { }
    }
    // replace the relative-time text inside an element's text nodes
    const TITLE_SEL = 'h1, h2, h3, h4, [role="heading"], .media-item-headline, .slim-video-information-title';
    const NOT_DATE_SEL = '#ytao-desc, #description-text, .metadata-snippet-container, .metadata-snippet-container-one-line, .metadata-snippet-text';
    function relativeNode(rootEl) {
      const tw = d.createTreeWalker(rootEl, 4 /* SHOW_TEXT */);
      let n;
      while ((n = tw.nextNode())) {
        const v = n.nodeValue;
        if (v && v.indexOf('ago') !== -1 && REL_RE.test(v)) {
          const hd = n.parentElement && n.parentElement.closest(TITLE_SEL);
          if (hd && rootEl.contains(hd)) continue; // a title like "I quit 3 months ago" is not a date
          if (n.parentElement && n.parentElement.closest(NOT_DATE_SEL)) continue; // nor is a description or snippet
          return n;
        }
      }
      return null;
    }
    const swapped = new w.WeakMap(); // card or box -> the byline already changed for this video
    function swapRelative(rootEl, dateText, vid) {
      if (!dateText) return;
      const was = swapped.get(rootEl);
      if (was && was.vid === vid && rootEl.contains(was.node) && was.node.nodeValue.includes(dateText)) return; // done: any other "ago" is ordinary text
      const n = relativeNode(rootEl);
      if (!n) return;
      n.nodeValue = n.nodeValue.replace(REL_RE, dateText);
      swapped.set(rootEl, { vid, node: n });
    }
    function cardVid(card) {
      const a = card.querySelector('a[href*="watch?v="]');
      const href = (a && a.getAttribute('href')) || '';
      if (/[?&]list=/.test(href)) return ''; // playlist / mix card: its link names the first video, not the card's date
      const m = /[?&]v=([\w-]{11})/.exec(href);
      return m ? m[1] : '';
    }
    function cfgGet(k) {
      try { if (w.ytcfg && typeof w.ytcfg.get === 'function') return w.ytcfg.get(k); } catch (e) { }
      try { return ((w.yt && w.yt.config_) || {})[k]; } catch (e) { return undefined; }
    }
    function pumpDates() {
      while (dateActive < 2 && dateQueue.size && now() >= datePausedUntil && !realHidden()) {
        const [vid, cards] = dateQueue.entries().next().value;
        dateQueue.delete(vid);
        if (dateCache[vid] || !nativeFetch || !cards.some((card) => card.isConnected && visibleCards.has(card)
            && cardVid(card) === vid && relativeNode(card))) continue;
        datePending.add(vid);
        dateActive++;
        const controller = new w.AbortController();
        const timeout = w.setTimeout(() => controller.abort(), 10000);
        const key = cfgGet('INNERTUBE_API_KEY');
        const ctx = cfgGet('INNERTUBE_CONTEXT') || { client: { clientName: 'MWEB', clientVersion: cfgGet('INNERTUBE_CLIENT_VERSION') || '2.20260101.00.00' } };
        Promise.resolve().then(() => nativeFetch('/youtubei/v1/player?prettyPrint=false' + (key ? '&key=' + encodeURIComponent(key) : ''), {
          method: 'POST', credentials: 'same-origin', signal: controller.signal,
          // Field mask: the server returns only the dates (~130 bytes instead of the whole player response,
          // measured 05/12/2026). Without it the same parse below still works on the full response.
          headers: { 'Content-Type': 'application/json', 'X-Goog-FieldMask': 'microformat.playerMicroformatRenderer(publishDate,uploadDate,liveBroadcastDetails)', 'X-Youtube-Client-Name': String(cfgGet('INNERTUBE_CONTEXT_CLIENT_NAME') || 2), 'X-Youtube-Client-Version': String(cfgGet('INNERTUBE_CLIENT_VERSION') || '') },
          body: JSON.stringify({ context: ctx, videoId: vid, contentCheckOk: true, racyCheckOk: true }),
        }))
          .then((r) => (r.ok ? r.json() : Promise.reject(r.status)))
          .then((j) => {
            const mf = j && j.microformat && j.microformat.playerMicroformatRenderer;
            const lb = mf && mf.liveBroadcastDetails;
            const iso = (lb && lb.isLiveNow && lb.startTimestamp) || (mf && (mf.publishDate || mf.uploadDate)) || '';
            if (/^\d{4}-\d{2}-\d{2}/.test(iso)) {
              dateCache[vid] = iso.slice(0, 10); dateDirty = true;
              state.datesFetched++; setAttr('datesfetched', state.datesFetched);
              if (!realHidden()) applyCardDates(vid);
            }
          })
          .catch((e) => { if (e === 429 || e === 403) { datePausedUntil = now() + 120000; w.setTimeout(pumpDates, 120500); log('date lookups paused (HTTP ' + e + ')'); } })
          .finally(() => {
            w.clearTimeout(timeout);
            dateActive--; datePending.delete(vid);
            if (!dateCache[vid]) {
              if (dateMisses.size >= 256) dateMisses.delete(dateMisses.keys().next().value);
              dateMisses.set(vid, now() + 120000);
            }
            if (dateQueue.size) w.setTimeout(pumpDates, 200);
          });
      }
    }
    // apply cached dates to every visible card that still shows relative time
    const visibleCards = new w.Set();
    function applyCardDates(only) {
      if (realHidden()) return;
      // Rebuild waiting work from the current viewport. In-flight requests are separate.
      if (!only) dateQueue.clear();
      for (const card of visibleCards) {
        if (!card.isConnected) { visibleCards.delete(card); continue; }
        const vid = cardVid(card);
        if (!vid || (only && only !== vid)) continue;
        // Adjacent badges can concatenate into "ago4K" in textContent. Match the individual byline node.
        if (!(card.textContent || '').includes('ago')) continue;
        if (dateCache[vid]) swapRelative(card, fmtDate(dateCache[vid]), vid);
        else if (!only && !datePending.has(vid) && !(dateMisses.get(vid) > now()) && relativeNode(card)) {
          if (!dateQueue.has(vid)) dateQueue.set(vid, []);
          dateQueue.get(vid).push(card);
        }
      }
      if (!only) pumpDates();
    }
    let io = null;
    const observedCards = new Set();
    function observeCards() {
      if (!cfg.exactDates || !w.IntersectionObserver) return;
      if (!io) {
        io = new w.IntersectionObserver((entries) => {
          for (const e of entries) { if (e.isIntersecting && e.target.isConnected) visibleCards.add(e.target); else visibleCards.delete(e.target); }
          applyCardDates();
        }, { rootMargin: '200px 0px' });
      }
      for (const c of observedCards) {
        if (c.isConnected) continue;
        io.unobserve(c);
        observedCards.delete(c);
        visibleCards.delete(c);
      }
      for (const c of d.querySelectorAll(DATE_CARD_SEL)) {
        if (observedCards.has(c)) continue;
        observedCards.add(c);
        io.observe(c);
      }
    }
    // watch page: the "4 yr ago" under the title, from the player's own data
    function watchPageDate(vid) {
      if (!cfg.exactDates || !vid) return;
      const pr = playerResponse();
      const det = pr && pr.videoDetails;
      if (!det || det.videoId !== vid) return;
      const mf = pr.microformat && pr.microformat.playerMicroformatRenderer;
      const iso = mf && (mf.publishDate || mf.uploadDate);
      if (!iso) return;
      if (dateCache[vid] !== iso.slice(0, 10)) { dateCache[vid] = iso.slice(0, 10); dateDirty = true; } // not every tick
      for (const box of d.querySelectorAll('ytm-slim-video-information-renderer, ytm-slim-video-metadata-section-renderer, ytd-watch-metadata #info-container, ytd-watch-metadata #info')) {
        swapRelative(box, fmtDate(iso), vid);
      }
    }
    if (cfg.exactDates) {
      let dq = false;
      const dateScan = () => { dq = false; if (!realHidden()) { observeCards(); applyCardDates(); } };
      const queueScan = () => { if (!dq) { dq = true; w.setTimeout(dateScan, 250); } };
      const start = () => {
        if (!w.IntersectionObserver) return;
        dateScan();
        try {
          new w.MutationObserver((records) => {
            if (dq || realHidden()) return;
            for (const r of records) {
              if (r.target.closest(DATE_CARD_SEL) || [...r.addedNodes, ...r.removedNodes].some((n) => n.nodeType === 1 && (n.matches(DATE_CARD_SEL) || n.querySelector(DATE_CARD_SEL)))) {
                queueScan(); break;
              }
            }
          }).observe(d.body || root, { childList: true, subtree: true, attributes: true, attributeFilter: ['href'] });
        } catch (e) { }
      };
      if (d.body) start(); else d.addEventListener('DOMContentLoaded', start, { once: true });
      resumeDates = () => { dateScan(); pumpDates(); };
      w.addEventListener('pagehide', saveDates);
      d.addEventListener('yt-navigate-finish', queueScan, true);
    }

    // ---------------- Per-video housekeeping ----------------
    let tinyFor = '', tickN = 0, navigation = 0;
    // What is actually playing: a media element with metadata but no picture track is audio-only,
    // whichever layer achieved it (strict flags never create a video SourceBuffer to stub).
    function avState() {
      const v = getVideo();
      if (!v || v.readyState < 1) return 'loading';
      return v.videoWidth > 0 ? 'video' : 'audio';
    }
    let syncBar = () => { };
    function updateAvAttrs(vid) {
      if (realHidden()) return;
      const av = vid ? avState() : 'loading';
      setAttr('av', av);
      const strip = !!vid && shouldStrip();
      const stripped = !!vid && ((state.stripVid === vid) || (av === 'audio' && strip));
      setAttr('strip', stripped ? '1' : '0');
      const compact = cfg.compactPlayer && cfg.audioOnly && !!vid && w.location.pathname === '/watch' && strip && av !== 'video';
      if (compact !== (root.getAttribute('data-ytao-compact') === '1')) {
        if (compact) root.setAttribute('data-ytao-compact', '1'); else root.removeAttribute('data-ytao-compact');
        raf(() => raf(() => { try { fixPlayerGap(); } catch (e) { log('gap fix failed', e); } }));
      }
      try { syncBar(); } catch (e) { }
    }
    // If YouTube reserves the old 16:9 height with a separate spacer (fixed player), pull the page up to close the gap.
    // A fixed (sticky) player leaves its old 16:9 height reserved by some spacer in the page flow.
    // Find what reserves it (an element as tall as the full player, or a matching padding-top) and shrink that.
    let gapFixed = '', pulledEl = null;
    function fixPlayerGap() {
      if (realHidden()) return;
      // the compact CSS applies in portrait only: in landscape undo everything
      const compact = root.getAttribute('data-ytao-compact') === '1' && (!w.matchMedia || w.matchMedia('(orientation: portrait)').matches);
      const pc = d.getElementById('player-container-id') || d.querySelector('.player-container');
      const info = d.querySelector('ytm-slim-video-information-renderer, ytm-slim-video-metadata-section-renderer, ytm-slim-video-action-bar-renderer');
      if (!compact) {
        for (const e of d.querySelectorAll('[data-ytao-spacer], [data-ytao-spacerpad]')) { e.removeAttribute('data-ytao-spacer'); e.removeAttribute('data-ytao-spacerpad'); }
        if (pulledEl) { pulledEl.style.removeProperty('margin-top'); pulledEl = null; }
        gapFixed = '';
        return;
      }
      if (!pc || !info || w.getComputedStyle(pc).position !== 'fixed') return; // in-flow player reflows by itself
      const pcRect = pc.getBoundingClientRect();
      const gap = (info.getBoundingClientRect().top + w.scrollY) - pcRect.bottom;
      if (gap < 24) return;                                   // nothing to close
      const key = currentVid() + ':' + Math.round(pcRect.width);
      if (gapFixed === key) return;                           // one attempt per video/width: never oscillate
      if (pulledEl) { pulledEl.style.removeProperty('margin-top'); pulledEl = null; return; } // layout changed: undo, re-measure next tick
      gapFixed = key;
      const reserved = gap + pcRect.height;                   // height the spacer is still reserving
      for (let el = info; el && el !== d.body && el !== root; el = el.parentElement) {
        // previous siblings at this level: a box as tall as the old player
        for (let sib = el.previousElementSibling; sib; sib = sib.previousElementSibling) {
          if (sib.contains(pc)) break;
          const h = sib.getBoundingClientRect().height;
          if (h > 0 && Math.abs(h - reserved) < 12) { sib.setAttribute('data-ytao-spacer', ''); log('compact player: shrank spacer <' + sib.tagName.toLowerCase() + '>'); return; }
          if (h > 4) break;
        }
        // or a padding-top on an ancestor
        const pt = parseFloat(w.getComputedStyle(el).paddingTop) || 0;
        if (pt > 24 && Math.abs(pt - reserved) < 12) { el.setAttribute('data-ytao-spacerpad', ''); log('compact player: shrank padding on <' + el.tagName.toLowerCase() + '>'); return; }
      }
      // last resort: pull the first block-level container up once
      let el = info;
      while (el.parentElement && el.parentElement !== d.body && !el.parentElement.contains(pc)) el = el.parentElement;
      while (el && w.getComputedStyle(el).display === 'inline' && el.firstElementChild) el = el.firstElementChild;
      if (!el || el.contains(pc)) return;
      el.style.setProperty('margin-top', (-(gap - 8)) + 'px', 'important');
      pulledEl = el;
      log('compact player: pulled content up ' + Math.round(gap - 8) + 'px');
    }
    const safeGap = () => { try { fixPlayerGap(); } catch (e) { } };
    w.addEventListener('resize', () => raf(safeGap));
    d.addEventListener('yt-navigate-finish', () => w.setTimeout(safeGap, 500), true);

    // ---------------- Auto-unmute (YouTube starts some videos muted without a tap) ----------------
    let unmutedFor = '', userMuted = false, heardFor = '', gestureAt = -Infinity;
    if (cfg.autoUnmute) {
      // You muted it: a tap or key, then sound that was playing goes silent. It then stays muted on later videos too,
      // until something unmutes it. YouTube muting a new video by itself does not count.
      for (const t of ['touchend', 'click', 'keydown']) w.addEventListener(t, (e) => { if (e.isTrusted) gestureAt = now(); }, true);
      // The video each source belongs to. The URL changes first, while the old source is still playing.
      const sourceVid = new w.WeakMap();
      for (const t of ['emptied', 'loadstart']) d.addEventListener(t, (e) => { sourceVid.delete(e.target); }, true);
      d.addEventListener('timeupdate', (e) => {
        const v = e.target;
        if (v.paused || !(v.currentTime > 0.5) || v !== getVideo()) return;
        if (!sourceVid.has(v)) sourceVid.set(v, currentVid());
        if (!v.muted) heardFor = sourceVid.get(v);
      }, true);
      d.addEventListener('volumechange', (e) => {
        const v = e.target;
        if (!isPlayerMedia(v)) return;
        if (!v.muted) userMuted = false;
        else if (!v.paused && heardFor && heardFor === currentVid() && now() - gestureAt < 1000
            && !(inAd && cfg.adSkip) && root.getAttribute('data-ytao-sbmute') !== '1') userMuted = true;
      }, true);
    }
    function unmuteOnce() { // call only inside a trusted gesture
      sawTap = true;
      if (!cfg.autoUnmute || userMuted || w.location.pathname !== '/watch') return;
      const v = getVideo();
      const vid = currentVid();
      if (inAd && cfg.adSkip) { // we muted the ad: give the video sound when it is over
        if (adMedia && mutedBefore && unmutedFor !== vid) { mutedBefore = false; unmuteAfterAd = true; unmutedFor = vid; }
        return;
      }
      if (!v || unmutedFor === vid || root.getAttribute('data-ytao-sbmute') === '1') return;
      if (!v.muted) { if (!v.paused) unmutedFor = vid; return; } // playing with sound: a later mute you choose sticks
      unmutedFor = vid; // once per video, so muting it yourself afterwards sticks
      const p = getPlayer();
      try { if (p && typeof p.unMute === 'function') p.unMute(); } catch (err) { }
      try { v.muted = false; } catch (err) { }
      log('auto-unmuted on first tap');
    }
    // A fresh page load may only autoplay muted (iOS wants a tap for sound). Until your first tap, unmute as soon as
    // it starts: the browser either keeps playing with sound (element already allowed) or pauses it (WebKit:
    // un-muted without a gesture -> playback pauses), so the first tap on play starts with sound. After a tap the
    // first-tap path above takes over (and a mute you chose is never undone). Once per video.
    let autoTriedFor = '', stopFor = '', stops = 0, openVid = '';
    function unmuteAutoplay(e) {
      const v = e.target;
      if (!v || v !== getVideo() || w.location.pathname !== '/watch') return;
      if (v.closest && v.closest('ytm-thumbnail-cover, .video-preview-shim')) return;
      const vid = currentVid();
      if (!vid) return;
      if (!openVid) openVid = vid; // the video this page opened with
      // No autoplay on page load: until your first tap, a watch page that starts by itself is paused (nothing plays
      // or downloads until you press play; your tap gives sound). Only the video the page opened with: the next
      // track always plays, however the first one was started.
      if (cfg.noAutoplay && !sawTap && vid === openVid) {
        if (stopFor !== vid) { stopFor = vid; stops = 0; }
        if (stops++ < 3) { // YouTube may retry; don't fight it forever
          markIntent(1000); // let the pause through the background guard (page opened in the background)
          const p = getPlayer();
          try { if (p && typeof p.pauseVideo === 'function') p.pauseVideo(); else v.pause(); } catch (err) { }
          setAttr('autoplay', vid + ' stopped (no autoplay): tap play');
          if (ld.lockedAt) ldLog('autoplay on open stopped ' + vid);
          log('autoplay on page load stopped');
          return;
        }
      }
      if (!cfg.autoUnmute || autoTriedFor === vid) return;
      autoTriedFor = vid;
      if (!v.muted) { setAttr('autounmute', vid + ' started with sound'); return; }
      if (sawTap || unmutedFor === vid || (inAd && cfg.adSkip) || root.getAttribute('data-ytao-sbmute') === '1') {
        setAttr('autounmute', vid + ' started muted' + (sawTap ? ' after a tap: left as is (first tap unmutes)' : ''));
        return;
      }
      if (realHidden()) { // locked: WebKit would pause it (un-muted without a gesture), so it stays muted
        setAttr('autounmute', vid + ' started muted while locked: left as is (tap to unmute)');
        if (ld.lockedAt) ldLog('muted autoplay left muted (locked)');
        return;
      }
      const p = getPlayer();
      try { if (p && typeof p.unMute === 'function') p.unMute(); } catch (err) { }
      try { v.muted = false; } catch (err) { }
      w.setTimeout(() => {
        const r = v.muted ? 'still muted: tap to unmute' : v.paused ? 'paused by the browser: tap play for sound' : 'playing with sound';
        if (r === 'playing with sound') unmutedFor = vid; // muting it yourself afterwards sticks
        setAttr('autounmute', vid + ' started muted, ' + r);
        if (ld.lockedAt) ldLog('muted autoplay -> ' + r);
        log('muted autoplay -> ' + r);
      }, 600);
    }
    if (cfg.autoUnmute) {
      const tryUnmute = (e) => { if (e.isTrusted && !e.target.closest?.('#ytao-panel, #ytao-pill')) unmuteOnce(); };
      d.addEventListener('touchend', tryUnmute, true);
      d.addEventListener('click', tryUnmute, true);
    }
    if (cfg.autoUnmute || cfg.noAutoplay) {
      if (!cfg.autoUnmute) {
        const tapped = (e) => { if (e.isTrusted) sawTap = true; };
        d.addEventListener('touchend', tapped, true);
        d.addEventListener('click', tapped, true);
      }
      // A hardware keyboard starts playback too
      d.addEventListener('keydown', (e) => {
        const t = e.target;
        if (!e.isTrusted || /^(Shift|Control|Alt|Meta|CapsLock|Tab|Escape)$/.test(e.key)) return;
        if (t && t.closest && t.closest('input, textarea, select, [contenteditable=""], [contenteditable="true"], #ytao-panel, #ytao-pill')) return;
        if (/^( |k|enter|mediaplaypause)$/i.test(e.key)) unmuteOnce(); else sawTap = true;
      }, true);
      d.addEventListener('playing', unmuteAutoplay, true);
    }

    // ---------------- Audio controls bar ----------------
    // YouTube's own overlay is unusable on the slim Audio-mode strip, so draw our own controls there.
    // Built only on standard media APIs (video element + player.seekTo/nextVideo), not YouTube's control markup.
    if (cfg.audioOnly && cfg.compactPlayer && cfg.audioBar && /^m\./.test(w.location.hostname)) {
      root.setAttribute('data-ytao-bar', '1');

      // ---- diagnostics: timeline of what happens to the video (shown under Details) ----
      const evlog = [], tStart = Date.now();
      const logEv = (msg) => {
        evlog.push(((Date.now() - tStart) / 1000).toFixed(1) + ' ' + msg);
        if (evlog.length > 16) evlog.shift();
        setAttr('evlog', evlog.join('\n'));
      };
      const vt = (v) => (v && typeof v.currentTime === 'number' ? v.currentTime.toFixed(1) : '?');
      for (const ev of ['loadstart', 'loadedmetadata', 'canplay', 'play', 'playing', 'pause', 'waiting', 'stalled', 'seeking', 'ended', 'emptied', 'error']) {
        d.addEventListener(ev, (e) => {
          const v = e.target; if (!v || (v.tagName !== 'VIDEO' && v.tagName !== 'AUDIO')) return;
          logEv((v === getVideo() ? '' : '[' + v.tagName.toLowerCase() + '] ') + ev + ' t=' + vt(v) + (ev === 'error' && v.error ? ' code=' + v.error.code : '') + (v.muted ? ' muted' : ''));
        }, true);
      }
      const SVGNS = 'http://www.w3.org/2000/svg';
      const icon = (path, flip) => {
        const svg = d.createElementNS(SVGNS, 'svg');
        svg.setAttribute('viewBox', '0 0 24 24'); svg.setAttribute('aria-hidden', 'true');
        const pa = d.createElementNS(SVGNS, 'path'); pa.setAttribute('d', path);
        if (flip) pa.setAttribute('transform', 'translate(24 0) scale(-1 1)'); // WebKit ignores transform on an outer <svg>
        svg.appendChild(pa);
        return svg;
      };
      const P = {
        prev: 'M6 6h2v12H6zM9.5 12L18 6v12z',
        next: 'M16 6h2v12h-2zM6 6l8.5 6L6 18z',
        play: 'M8 5v14l11-7z',
        pause: 'M6 5h4v14H6zM14 5h4v14h-4z',
        replay: 'M12 5V1L7 6l5 5V7c3.31 0 6 2.69 6 6s-2.69 6-6 6-6-2.69-6-6H4c0 4.42 3.58 8 8 8s8-3.58 8-8-3.58-8-8-8z',
      };
      const fmtT = (sec) => {
        sec = Math.max(0, Math.floor(sec || 0));
        const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), x = sec % 60;
        return (h ? h + ':' + String(m).padStart(2, '0') : String(m)) + ':' + String(x).padStart(2, '0');
      };
      const skipSecs = () => { const n = +root.getAttribute('data-ytao-skip'); return n === 15 || n === 30 ? n : 10; };
      // the player's content time first, matching durT() and player.seekTo() (the element's own clock can
      // include server-stitched ads); the element is the fallback
      const nowT = () => {
        try { const p = getPlayer(); const x = p && typeof p.getCurrentTime === 'function' ? p.getCurrentTime() : NaN; if (x >= 0 && isFinite(x)) return x; } catch (e) { }
        const v = getVideo(); return v ? v.currentTime || 0 : 0;
      };
      const durT = () => {
        try { const p = getPlayer(); const x = p && p.getDuration && p.getDuration(); if (x > 0 && isFinite(x)) return x; } catch (e) { }
        const v = getVideo(); return v && isFinite(v.duration) && v.duration > 0 ? v.duration : 0;
      };
      const seekTo = (t) => {
        const D = durT(); t = Math.max(0, D ? Math.min(t, D - 0.5) : t);
        const p = getPlayer();
        try { if (p && typeof p.seekTo === 'function') { p.seekTo(t, true); return; } } catch (e) { }
        const v = getVideo(); if (v) v.currentTime = t;
      };

      // chapters / tracklist from timestamps in the description (what YouTube's own chapters use)
      const TS_RE = /(^|[^\d:])((?:\d{1,2}:)?\d{1,2}:\d{2})(?![\d:])/;
      const RANGE_END = /^\s*(?:[-–—~]|to\b)\s*(?:\d{1,2}:)?\d{1,2}:\d{2}(?![\d:])/i; // "0:00 - 3:20 Song"
      function parseTracks(desc, length) {
        const found = [];
        for (const full of desc.split('\n')) {
          const m = TS_RE.exec(full); if (!m) continue;
          const parts = m[2].split(':').map(Number);
          if (parts.slice(1).some(n => n >= 60)) continue;
          const t = parts.reduce((a, b) => a * 60 + b, 0);
          if (length && t >= length) continue;
          const at = m.index + m[1].length;
          const line = full.slice(0, at) + m[2] + full.slice(at + m[2].length).replace(RANGE_END, '');
          const title = line.replace(/[\[(]\s*$/.test(line.slice(0, at)) ? new RegExp('[\\[(]\\s*' + m[2] + '\\s*[\\])]') : m[2], ' ')
            .replace(/^[\s\-–—:|.•>#\])]+|[\s\-–—:|•]+$/g, '').replace(/\s{2,}/g, ' ').trim();
          found.push({ t, title });
        }
        // A tracklist starts at 0:00 (YouTube requires that for chapters) or close to it. Without such a start the times
        // are more likely track lengths or clock times, so accept only a list that is in order, give or take a stray.
        let from = found.findIndex((x) => x.t === 0);
        if (from < 0) from = found.findIndex((x) => x.t <= 60);
        if (from < 0) {
          // Longest rising run (the earliest one when a list is repeated). Times outside it are strays.
          const run = found.slice(0, 300).map((x) => ({ x, n: 1, prev: null }));
          let best = null;
          run.forEach((r, i) => {
            for (let j = 0; j < i; j++) if (run[j].x.t < r.x.t && run[j].n >= r.n) { r.n = run[j].n + 1; r.prev = run[j]; }
            if (!best || r.n > best.n) best = r;
          });
          const list = [];
          for (let r = best; r; r = r.prev) list.unshift(r.x);
          const times = new Set(list.map((x) => x.t)), all = new Set(run.map((r) => r.x.t)).size;
          const strays = all - times.size;
          if (strays ? strays * 6 > all : list.length < 3 || (list.length === 3 && list[2].t < length / 2)) return [];
          return list;
        }
        const out = [];
        for (const x of found.slice(from)) if (!out.length || x.t > out[out.length - 1].t) out.push(x);
        return out.length >= 2 ? out : [];
      }
      let chapFor = '', chapters = [];
      function loadChapters(vid) {
        if (chapFor === vid) return chapters;
        chapFor = '';
        let desc = '', length = 0;
        try {
          const pr = playerResponse();
          const det = pr && pr.videoDetails;
          if (det && det.videoId === vid && typeof det.shortDescription === 'string') { desc = det.shortDescription; length = +det.lengthSeconds || 0; }
          else return (chapters = []);           // player response not ready for this video yet: retry later
        } catch (e) { return (chapters = []); }
        chapFor = vid;
        chapters = parseTracks(desc, length);
        return chapters;
      }
      const chapIdx = (t) => { let i = -1; for (let k = 0; k < chapters.length; k++) { if (chapters[k].t <= t + 0.5) i = k; else break; } return i; };

      const mk = (tag, cls) => { const e = d.createElement(tag); if (cls) e.className = cls; return e; };
      const bar = mk('div'); bar.setAttribute('role', 'group'); bar.setAttribute('aria-label', 'Audio player'); bar.dir = 'ltr'; bar.id = 'ytao-bar'; bar.hidden = true;
      const top = mk('div', 'ytao-b-top'), chEl = mk('span', 'ytao-b-ch'), timeEl = mk('span', 'ytao-b-time');
      chEl.setAttribute('role', 'status');
      top.appendChild(chEl); top.appendChild(timeEl);
      const scrub = mk('div', 'ytao-b-scrub'), track = mk('div', 'ytao-b-track'), fill = mk('div', 'ytao-b-fill'), marks = mk('div', 'ytao-b-marks'), knob = mk('div', 'ytao-b-thumb');
      track.appendChild(fill); track.appendChild(marks); track.appendChild(knob); scrub.appendChild(track);
      scrub.tabIndex = 0; scrub.setAttribute('aria-valuemin', '0');
      scrub.setAttribute('role', 'slider'); scrub.setAttribute('aria-label', 'Seek');
      const btns = mk('div', 'ytao-b-btns');
      const button = (cls, label, ico, num) => {
        const b = mk('button', 'ytao-b-btn ' + cls); b.type = 'button'; b.setAttribute('aria-label', label);
        b.appendChild(ico); if (num) { const n = mk('span', 'ytao-b-num'); b.appendChild(n); }
        btns.appendChild(b); return b;
      };
      const bPrev = button('ytao-b-prev', 'Previous track', icon(P.prev));
      const bBack = button('ytao-b-back', 'Back', icon(P.replay), true);
      const bPlay = button('ytao-b-play', 'Play', icon(P.play));
      const bFwd = button('ytao-b-fwd', 'Forward', icon(P.replay, true), true);
      const bNext = button('ytao-b-next', 'Next track', icon(P.next));
      bar.appendChild(top); bar.appendChild(scrub); bar.appendChild(btns);
      const setPlayIcon = (paused) => {
        const want = paused ? P.play : P.pause;
        const pa = bPlay.querySelector('path');
        if (pa.getAttribute('d') !== want) { pa.setAttribute('d', want); bPlay.setAttribute('aria-label', paused ? 'Play' : 'Pause'); }
      };

      // diagnostics (shown under "Details" in the panel)
      const bdbg = { taps: 0, last: '-', play: '-' };
      const vState = () => { const v = getVideo(); return v ? ('paused=' + v.paused + ' rs=' + v.readyState + ' ns=' + v.networkState + ' t=' + Math.round(v.currentTime || 0) + (v.error ? ' err=' + v.error.code : '') + (v.currentSrc ? ' src' : ' nosrc')) : 'no video'; };
      const dbg = () => setAttr('bardbg', 'taps ' + bdbg.taps + ' · last ' + bdbg.last + ' · play ' + bdbg.play + ' · ' + vState());

      let playAttempt = 0;
      let suppressFor = '';  // a play attempt failed: hand the strip back to YouTube until it plays again
      function handBack() {
        suppressFor = currentVid(); syncBar(); logEv('handed back to YouTube');
        // payload realm can't reach the userscript's toast(); write to the shared toast element directly
        try {
          let te = d.getElementById('ytao-toast');
          if (!te) { te = d.createElement('div'); te.id = 'ytao-toast'; root.appendChild(te); }
          te.textContent = 'Tap the player to start – these controls come back once it plays';
          te.style.opacity = '1'; w.setTimeout(() => { te.style.opacity = '0'; }, 3500);
        } catch (e) { }
      }
      const doPlay = () => {
        const attempt = ++playAttempt;
        const v = getVideo(), p = getPlayer();
        if (!v) { bdbg.play = 'no video'; handBack(); return; }
        const notes = [];
        if (v.paused) {
          // inside the touch gesture: start the media element directly (what iOS needs), then tell YouTube
          if (v.currentSrc || v.readyState > 0) {
            try { const pr = v.play(); notes.push('el'); if (pr && pr.then) pr.then(() => { bdbg.play = notes.join('+') + ' ok'; dbg(); }, (err) => { bdbg.play = notes.join('+') + ' rejected ' + ((err && err.name) || err); dbg(); }); } catch (e) { notes.push('el threw ' + e.name); }
          }
          try { if (p && typeof p.playVideo === 'function') { p.playVideo(); notes.push('api'); } } catch (e) { notes.push('api threw'); }
          bdbg.play = notes.join('+') + ' …';
          const vid = currentVid();
          w.setTimeout(() => {
            const v2 = getVideo();
            if (attempt === playAttempt && v2 === v && v2.paused && currentVid() === vid) handBack();
            dbg();
          }, 1500);
        } else {
          try { if (p && typeof p.pauseVideo === 'function') p.pauseVideo(); } catch (e) { }
          if (!v.paused) { try { v.pause(); } catch (e) { } }
        }
        w.setTimeout(() => { paint(); dbg(); }, 250);
      };
      const ACTIONS = {
        'ytao-b-play': doPlay,
        'ytao-b-back': () => seekTo(nowT() - skipSecs()),
        'ytao-b-fwd': () => seekTo(nowT() + skipSecs()),
        'ytao-b-prev': () => {
          const t = nowT();
          if (chapters.length) {
            const i = chapIdx(t);
            if (i >= 0 && t - chapters[i].t > 3) return seekTo(chapters[i].t);
            return seekTo(i > 0 ? chapters[i - 1].t : 0);
          }
          seekTo(0);
        },
        'ytao-b-next': () => {
          if (chapters.length) {
            const i = chapIdx(nowT());
            if (i + 1 < chapters.length) return seekTo(chapters[i + 1].t);
          }
          const p = getPlayer(); try { if (p && p.nextVideo) p.nextVideo(); } catch (e) { }
        },
      };
      const actionOf = (target) => {
        const btn = target && target.closest && target.closest('.ytao-b-btn');
        if (!btn) return null;
        for (const k in ACTIONS) if (btn.classList.contains(k)) return [k, ACTIONS[k]];
        return null;
      };
      const run = (pair) => { logEv('tap ' + pair[0].slice(7)); bdbg.taps++; bdbg.last = pair[0].slice(7); try { unmuteOnce(); } catch (err) { } try { pair[1](); } catch (err) { bdbg.last += ' failed'; log('bar action failed', err); } dbg(); };

      // scrubbing
      let dragT = null, dragRect = null;
      const tAt = (x) => { if (dragT === null) dragRect = track.getBoundingClientRect(); const r = dragRect; const f = Math.min(1, Math.max(0, (x - r.left) / (r.width || 1))); return f * durT(); };
      const pointX = (e) => { const t = (e.changedTouches && e.changedTouches[0]) || (e.touches && e.touches[0]) || e; return t.clientX; };

      // All input for the bar is handled at the very first stage of event dispatch (window, capture) and
      // then stopped, so none of YouTube's player/page handlers can swallow, re-route or cancel it.
      // Touch events drive everything on iPhone (they carry the user gesture play() needs); mouse/click is the desktop path.
      let touch = null, lastTouchEnd = 0;
      const inBar = (e) => !bar.hidden && e.target && e.target.nodeType === 1 && bar.contains(e.target) && !e.target.closest('#ytao-pill');
      const stop = (e) => { e.stopPropagation(); if (e.stopImmediatePropagation) e.stopImmediatePropagation(); };
      w.addEventListener('touchstart', (e) => {
        if (!inBar(e)) return;
        stop(e);
        const x = pointX(e), t0 = (e.changedTouches && e.changedTouches[0]) || {};
        touch = { x, y: t0.clientY, act: actionOf(e.target), scrub: !!e.target.closest('.ytao-b-scrub') };
        if (touch.scrub && durT()) { dragT = tAt(x); bar.classList.add('ytao-drag'); paint(); }
      }, { capture: true, passive: true });
      w.addEventListener('touchmove', (e) => {
        if (!touch) return;
        stop(e);
        if (touch.scrub && dragT !== null) { dragT = tAt(pointX(e)); paint(); }
      }, { capture: true, passive: true });
      w.addEventListener('touchend', (e) => {
        if (!touch) return;
        stop(e);
        const t0 = (e.changedTouches && e.changedTouches[0]) || {};
        const moved = Math.abs((t0.clientX || 0) - touch.x) + Math.abs((t0.clientY || 0) - touch.y);
        const tc = touch; touch = null;
        if (e.cancelable) e.preventDefault();    // no synthetic click afterwards, no double-tap zoom
        lastTouchEnd = Date.now();
        if (tc.scrub && dragT !== null) { const t = dragT; dragT = null; bar.classList.remove('ytao-drag'); seekTo(t); bdbg.taps++; bdbg.last = 'seek'; dbg(); paint(); return; }
        if (tc.act && moved <= 24) run(tc.act);   // runs synchronously inside the touch gesture
      }, { capture: true, passive: false });
      w.addEventListener('touchcancel', (e) => {
        if (!touch) return; stop(e); touch = null;
        if (dragT !== null) { dragT = null; bar.classList.remove('ytao-drag'); paint(); }
      }, true);
      // mouse / keyboard fallback (desktop, or if a browser never sends touch events)
      let mouseScrub = false;
      w.addEventListener('mousedown', (e) => {
        if (!inBar(e)) return; stop(e);
        if (Date.now() - lastTouchEnd < 800) return;
        if (e.target.closest('.ytao-b-scrub') && durT()) { mouseScrub = true; dragT = tAt(e.clientX); bar.classList.add('ytao-drag'); paint(); }
      }, true);
      w.addEventListener('mousemove', (e) => { if (!mouseScrub) return; stop(e); dragT = tAt(e.clientX); paint(); }, true);
      w.addEventListener('mouseup', (e) => {
        if (mouseScrub) { stop(e); mouseScrub = false; const t = dragT; dragT = null; bar.classList.remove('ytao-drag'); if (t !== null) seekTo(t); paint(); return; }
        if (inBar(e)) stop(e);
      }, true);
      w.addEventListener('click', (e) => {
        if (!inBar(e)) return; stop(e);
        if (e.detail && Date.now() - lastTouchEnd < 800) return;   // already handled on touchend
        const a = actionOf(e.target); if (a) run(a);
      }, true);
      for (const t of ['pointerdown', 'pointerup', 'pointermove', 'dblclick', 'contextmenu']) {
        w.addEventListener(t, (e) => { if (inBar(e)) stop(e); }, true);
      }

      w.addEventListener('keydown', (e) => {
        if (!inBar(e) || e.altKey || e.metaKey || e.ctrlKey) return;
        if (e.target === scrub) {
          const D = durT();
          if (!D) return;
          const t = nowT(), step = skipSecs();
          const seeks = { ArrowLeft: t - step, ArrowDown: t - step, ArrowRight: t + step, ArrowUp: t + step, Home: 0, End: D, PageDown: t - D / 10, PageUp: t + D / 10 };
          if (!Object.hasOwn(seeks, e.key)) return;
          stop(e); e.preventDefault(); seekTo(seeks[e.key]); paint();
        } else if (e.key === ' ' || e.key === 'Enter') stop(e);
      }, true);
      let marksKey = '', lastTime = '', lastCh = null, lastSkip = 0, lastProgress = -1;
      function paint() {
        if (bar.hidden || realHidden()) return;
        const D = durT(), t = dragT !== null ? dragT : nowT();
        const f = D ? Math.min(1, t / D) : 0;
        if (lastProgress !== f) {
          lastProgress = f;
          fill.style.transform = 'scaleX(' + f.toFixed(4) + ')';
          knob.style.left = (f * 100).toFixed(3) + '%';
        }
        const ts = fmtT(t) + ' / ' + (D ? fmtT(D) : '–:––');
        if (ts !== lastTime) {
          timeEl.textContent = ts; lastTime = ts;
          scrub.setAttribute('aria-valuetext', ts);
          scrub.setAttribute('aria-valuemax', String(Math.floor(D)));
          scrub.setAttribute('aria-valuenow', String(Math.floor(Math.min(t, D))));
          scrub.setAttribute('aria-disabled', String(!D));
        }
        const v = getVideo(); setPlayIcon(!v || v.paused);
        const i = chapters.length ? chapIdx(t) : -1;
        const trackName = i >= 0 ? (chapters[i].title || 'Track ' + (i + 1)) + '  ·  ' + (i + 1) + '/' + chapters.length : 'Audio only';
        // currentTime jumps to the target before there is anything to hear.
        const pending = v && dragT === null && !v.paused && !v.ended;
        const ch = pending && v.seeking ? 'Seeking…' : pending && v.readyState < 3 ? 'Buffering…' : trackName;
        if (ch !== lastCh) { chEl.textContent = ch; lastCh = ch; bPrev.setAttribute('aria-label', chapters.length ? 'Previous track' : 'Restart'); bNext.setAttribute('aria-label', i + 1 < chapters.length ? 'Next track' : 'Next video'); }
        const sk = skipSecs();
        if (sk !== lastSkip) { lastSkip = sk; for (const n of bar.querySelectorAll('.ytao-b-num')) n.textContent = String(sk); bBack.setAttribute('aria-label', 'Back ' + sk + ' seconds'); bFwd.setAttribute('aria-label', 'Forward ' + sk + ' seconds'); }
        const mk2 = chapFor + ':' + Math.round(D) + ':' + chapters.length;
        if (mk2 !== marksKey && D) {
          marksKey = mk2; marks.textContent = '';
          if (chapters.length <= 120) for (const c of chapters) {
            if (c.t <= 0 || c.t >= D) continue;
            const m = mk('i', 'ytao-b-mark'); m.style.left = (c.t / D * 100).toFixed(3) + '%'; marks.appendChild(m);
          }
        }
      }
      for (const t of ['timeupdate', 'play', 'pause', 'seeking', 'seeked', 'waiting', 'canplay', 'durationchange', 'loadedmetadata']) d.addEventListener(t, () => paint(), true);

      new w.MutationObserver(paint).observe(root, { attributes: true, attributeFilter: ['data-ytao-skip'] });

      // The bar is our own fixed overlay laid over the player strip (YouTube's DOM is never touched).
      // It appears only once playback has started, so YouTube's own tap-to-play/unmute stays reachable before that.
      let startedFor = '';
      // the player's own <video> (not inline previews elsewhere on the page)
      const isPlayerVideo = (v) => {
        if (!v || !v.isConnected || preview(v)) return false;
        if (v.tagName === 'AUDIO') return w.location.pathname === '/watch' && !!(v.currentSrc || v.src); // audio-only player element
        if (v.tagName !== 'VIDEO') return false;
        return !!(v.closest && v.closest('#movie_player, .html5-video-player, #player-container-id, .player-container, #player'));
      };
      const describe = (el) => {
        const bits = [];
        for (let n = el, i = 0; n && n.nodeType === 1 && i < 4; n = n.parentElement, i++) bits.push(n.tagName.toLowerCase() + (n.id ? '#' + n.id : '') + (typeof n.className === 'string' && n.className ? '.' + n.className.trim().split(/\s+/)[0] : ''));
        return bits.join('<');
      };
      d.addEventListener('playing', (e) => {
        if (!isPlayerVideo(e.target) || e.target !== getVideo()) { logEv('ignored playing: ' + describe(e.target)); return; }
        playAttempt++;
        const vid = currentVid();
        if (suppressFor === vid) suppressFor = '';
        if (vid && startedFor !== vid) startedFor = vid;
        try { syncBar(); } catch (e) { }
      }, true);
      const portrait = w.matchMedia ? w.matchMedia('(orientation: portrait)') : null;
      let thumbFor = '', posKey = '';
      const place = () => {
        if (bar.hidden || realHidden()) return;
        const pc = d.getElementById('player-container-id') || d.querySelector('.player-container');
        if (!pc) return;
        const r = pc.getBoundingClientRect();
        const k = Math.round(r.top) + ',' + Math.round(r.left) + ',' + Math.round(r.width) + ',' + Math.round(r.height);
        if (k === posKey) return;
        posKey = k;
        bar.style.top = Math.round(r.top) + 'px'; bar.style.left = Math.round(r.left) + 'px';
        bar.style.width = Math.round(r.width) + 'px'; bar.style.height = Math.round(r.height) + 'px';
      };
      let placeQ = false;
      const placeSoon = () => { if (placeQ || bar.hidden) return; placeQ = true; raf(() => { placeQ = false; place(); }); };
      w.addEventListener('scroll', placeSoon, { passive: true, capture: true });
      w.addEventListener('resize', placeSoon);
      syncBar = function () {
        if (realHidden()) return;
        const vid = currentVid();
        // mobile YouTube creates the player's <video> only when you tap its play button, so the bar
        // must never cover the player until that element exists and has actually played
        const v0 = getVideo();
        const hasVideo = isPlayerVideo(v0);
        if (vid && startedFor !== vid && hasVideo && !v0.paused && v0.readyState >= 2) startedFor = vid;
        const pc = d.getElementById('player-container-id') || d.querySelector('.player-container');
        const pr = pc && pc.getBoundingClientRect();
        const why = [];
        if (root.getAttribute('data-ytao-compact') !== '1') why.push('not compact');
        if (inAd) why.push('ad');
        if (portrait && !portrait.matches) why.push('landscape');
        if (!vid) why.push('no vid');
        if (!hasVideo) why.push(v0 ? 'video outside player' : 'no video');
        if (startedFor !== vid) why.push('not started');
        if (vid && suppressFor === vid) why.push('handed back');
        if (!pr) why.push('no player box'); else if (!(pr.height > 60 && pr.bottom > 0)) why.push('player box ' + Math.round(pr.height) + 'px');
        const want = !why.length;
        setAttr('barwhy', want ? 'shown' : why.join(', '));
        if (!want) {
          if (!bar.hidden) {
            bar.hidden = true; touch = null; mouseScrub = false; dragT = null; bar.classList.remove('ytao-drag');
            logEv('bar hidden');
          }
          root.removeAttribute('data-ytao-controls');
          return;
        }
        if (bar.parentNode !== root) root.appendChild(bar);
        if (thumbFor !== vid) { thumbFor = vid; bar.style.setProperty('--ytao-thumb', 'url("https://i.ytimg.com/vi/' + vid + '/hqdefault.jpg")'); }
        loadChapters(vid);
        if (bar.hidden) { bar.hidden = false; posKey = ''; logEv('bar shown'); }
        setAttr('controls', '1');
        place();
        paint();
      };
      if (portrait && portrait.addEventListener) portrait.addEventListener('change', () => { try { syncBar(); } catch (e) { } });
    }
    if (cfg.audioOnly) {
      for (const t of ['loadedmetadata', 'resize', 'emptied']) d.addEventListener(t, () => updateAvAttrs(currentVid()), true);
    }
    function onTick() {
      if (tick) return;
      const vid = currentVid();
      tick = vid ? { media: findMedia(), response: playerResponse(), data: playerVideoData() } : {};
      try { housekeeping(vid); } finally { tick = null; }
    }
    function housekeeping(vid) {
      tickN++;
      if (dateDirty && !realHidden() && tickN % 4 === 0) saveDates();
      if ((vid || inAd) && tickN % 2 === 1) { watchPlayerClass(); adTick(); }
      ldBeat();
      if (cfg.gapBridge) { try { bridgeCheck(); } catch (e) { } }
      if (vid !== state.lastVid) {
        if (ld.lockedAt) ldLog('page now on ' + vid);
        state.lastVid = vid;
        setAttr('navigation', ++navigation);
        tinyFor = '';
        state.src = '';
        setAttr('src', '');
        setAttr('afmt', '');
        const old = d.getElementById('ytao-desc');
        if (old && old.getAttribute('data-vid') !== vid) old.remove();
        setAttr('bypass', isBypassed(vid) ? '1' : '0');
      }
      if (realHidden()) {
        // Locked screen / background (perf budget): no layout reads, no DOM writes. Keep lock-screen metadata,
        // the quality floor and the "Continue watching?" sweep; a live-stream reload waits until visible
        // (a reloaded page can't start without a tap).
        if (!vid) return;
        hookYouThere(playerResponse());
        if (cfg.bgPlay) updateMetadata(vid);
        const hp = getPlayer();
        if (cfg.audioOnly && tinyFor !== vid && hp && typeof hp.setPlaybackQualityRange === 'function' && shouldStrip()) {
          try { hp.setPlaybackQualityRange('tiny', 'tiny'); tinyFor = vid; } catch (e) { }
        }
        if (tickN % 3 === 1) dismissStillWatching();
        return;
      }
      if (!vid && !root.hasAttribute('data-ytao-compact') && !root.hasAttribute('data-ytao-controls')
          && root.getAttribute('data-ytao-av') === 'loading' && !gapFixed && !pulledEl) return;
      try { updateAvAttrs(vid); } catch (e) { log('av update failed', e); }
      try { fixPlayerGap(); } catch (e) { }
      if (!vid) return;
      renderDescription(vid);
      watchPageDate(vid);

      // Live -> reload once without audio-only (only if we were going to strip it)
      if (cfg.audioOnly && !isShorts() && (!isBypassed(vid) || state.strictApplied)) {
        const vd = playerVideoData();
        let live = !!(vd && vd.video_id === vid && vd.isLive);
        if (!live) { const pr = playerResponse(); live = !!(pr && pr.videoDetails && pr.videoDetails.videoId === vid && pr.videoDetails.isLive); }
        if (live && reloadForLive(vid)) return;
      }

      hookYouThere(playerResponse());
      if (cfg.bgPlay) updateMetadata(vid);

      const p = getPlayer();
      if (p && !isShorts()) {
        try { p.style.setProperty('--ytao-thumb', 'url("https://i.ytimg.com/vi/' + vid + '/hqdefault.jpg")'); } catch (e) { }
      }
      if (cfg.audioOnly && shouldStrip() && tinyFor !== vid && p && typeof p.setPlaybackQualityRange === 'function') {
        try { p.setPlaybackQualityRange('tiny', 'tiny'); tinyFor = vid; } catch (e) { }
      }

      const v = getVideo();
      if (v) {
        const src = v.currentSrc || v.src || '';
        state.src = src.indexOf('blob:') === 0 ? 'mse' : /m3u8|mpegurl/i.test(src) ? 'hls' : src ? 'file' : '';
        setAttr('src', state.src);
      }
      // diagnostics + dialog sweep only every ~4.5 s (cheap tick otherwise)
      if (tickN % 3 === 1) {
        const af = audioFormat();
        if (af) { const id = parseInt(af, 10); setAttr('afmt', AFMT_NAMES[id] ? id + ' (' + AFMT_NAMES[id] + ')' : af); }
        setAttr('dropped', (state.droppedBytes / 1048576).toFixed(1));
        setAttr('clamp', state.clampHits);
        dismissStillWatching();
      }
    }
    if (realHidden()) { setAttr('hidden', '1'); state.hiddenSince = now(); ldVis(true, 'page loaded while locked'); }
    w.setInterval(onTick, 1500);
    d.addEventListener('yt-navigate-finish', () => w.setTimeout(onTick, 300), true);
    d.addEventListener('DOMContentLoaded', onTick, { once: true });

    setAttr('ok', '1');
    log('ready', JSON.stringify({ realm: cfg.realm, audioOnly: cfg.audioOnly, bypassed: startBypassed, mse: !!w.MediaSource, mms: !!w.ManagedMediaSource }));
  }

  // ---------------------------------------------------------------------------
  // Inject payload into the page realm
  // ---------------------------------------------------------------------------
  const cfg = {
    audioOnly: !!settings.audioOnly, strict: !!settings.strict, clamp: !!settings.clamp,
    forceMSE: !!settings.forceMSE, bgPlay: !!settings.bgPlay, noAutoPause: !!settings.noAutoPause,
    lockButtons: settings.lockButtons === 'seek' ? 'seek' : 'tracks', realm,
    audioQuality: ['auto', 'high', 'aac', 'saver'].indexOf(settings.audioQuality) !== -1 ? settings.audioQuality : 'auto',
    adPrune: !!settings.adPrune, adSkip: !!settings.adSkip,
    noShorts: !!settings.noShorts, declutter: !!settings.declutter, expandDesc: !!settings.expandDesc,
    videoCap: ['720', '480', '360'].indexOf(String(settings.videoCap)) !== -1 ? +settings.videoCap : 0,
    hideMembers: !!settings.hideMembers, exactDates: !!settings.exactDates,
    compactPlayer: !!settings.compactPlayer, autoUnmute: !!settings.autoUnmute, noAutoplay: !!settings.noAutoplay,
    audioBar: !!settings.audioBar, gapBridge: !!settings.gapBridge,
  };
  root.setAttribute('data-ytao-skip', String([10, 15, 30].indexOf(+settings.skipSecs) !== -1 ? +settings.skipSecs : 10));

  let injectedVia = 'failed';
  if (realm === 'page' && typeof unsafeWindow !== 'undefined') {
    try { ytaoPayload(unsafeWindow, cfg, selectMedia); injectedVia = 'page'; } catch (e) { console.warn('[ytao] page-mode run failed', e); }
  }
  if (root.getAttribute('data-ytao-ok') !== '1') {
    try {
      const code = '(' + ytaoPayload.toString() + ')(window,' + JSON.stringify(Object.assign({}, cfg, { realm: 'content->page' })) + ',' + selectMedia.toString() + ');';
      const el = GM_addElement('script', { textContent: code });
      if (el && el.remove) el.remove();
      injectedVia = 'content->page';
    } catch (e) { console.warn('[ytao] GM_addElement injection failed', e); }
  }
  const pageOK = () => root.getAttribute('data-ytao-ok') === '1';
  if (!pageOK()) console.warn('[ytao] payload did not reach the page realm (CSP?) - audio-only/background features inactive');

  // ---------------------------------------------------------------------------
  // CSS: thumbnail behind the (now empty) video area + floating pill
  // ---------------------------------------------------------------------------
  GM_addStyle(`
    html[data-ytao-strip="1"] .html5-video-player .html5-video-container {
      background: #000 var(--ytao-thumb) center / contain no-repeat !important;
    }
    html[data-ytao-strip="1"] .html5-video-player video.html5-main-video { opacity: 0 !important; }
    :root {
      --ytao-ph: 112px; --ytao-bg: #fff; --ytao-surface: #f0f1f4; --ytao-ink: #191a20;
      --ytao-muted: #595e6a; --ytao-line: #dedfe5; --ytao-accent: #bc143f; --ytao-on: #fff;
      --ytao-selected: #fff; --ytao-link: #175db7;
      --ytao-font: -apple-system, BlinkMacSystemFont, system-ui, sans-serif;
    }
    html[data-ytao-dark] {
      --ytao-bg: #17181d; --ytao-surface: #25262d; --ytao-ink: #fafafa; --ytao-muted: #b1b3bf;
      --ytao-line: #33353e; --ytao-accent: #ff637c; --ytao-on: #210710; --ytao-selected: #43454f; --ytao-link: #96caff;
    }
    #ytao-pill, #ytao-panel, #ytao-panel button {
      box-sizing: border-box; appearance: none; -webkit-appearance: none; -webkit-tap-highlight-color: transparent;
      user-select: none; -webkit-user-select: none; text-transform: none; letter-spacing: normal;
    }
    #ytao-pill[hidden], #ytao-panel[hidden], #ytao-panel [hidden], #ytao-bar[hidden] { display: none !important; }
    #ytao-pill, #ytao-panel button, #ytao-panel summary { cursor: pointer; min-height: 44px; }
    #ytao-pill:focus-visible, #ytao-panel :is(button, summary):focus-visible, #ytao-bar :focus-visible, #ytao-desc a:focus-visible {
      outline: 3px solid #439aff; outline-offset: -3px;
    }
    #ytao-pill svg, #ytao-panel svg {
      display: block; width: 20px; height: 20px; flex: none; fill: none; stroke: currentColor;
      stroke-width: 2; stroke-linecap: round; stroke-linejoin: round;
    }
    #ytao-pill {
      position: fixed; z-index: 2147483000; display: flex; align-items: center; gap: 8px; white-space: nowrap;
      padding: 0 16px 0 13px; border-radius: 999px; touch-action: none; font: 650 14px/1 var(--ytao-font);
      background: #1c1d23; color: white; border: 1px solid #ffffff42; box-shadow: 0 3px 12px #0005;
    }
    #ytao-pill svg, #ytao-panel .ytao-p-head > svg { color: #ff637c; stroke-width: 2.5; }
    #ytao-pill[data-state="loading"] svg { color: #babcc8; }
    #ytao-pill[data-state="warn"] svg { color: #ffbf63; }
    #ytao-pill svg:last-child, #ytao-pill[data-docked] :is(svg:first-child, span) { display: none; }
    #ytao-pill[data-docked] {
      position: static; width: 44px; height: 44px; margin: 0 -9px 0 -3px; padding: 0; justify-content: center;
      flex: none; border: 0; box-shadow: none; background: radial-gradient(circle, #ffffff18 52%, transparent 54%);
    }
    #ytao-pill[data-docked] svg:last-child { display: block; color: #fff; stroke-width: 1.8; }
    #ytao-panel {
      position: fixed; z-index: 2147483001; inset: auto calc(10px + env(safe-area-inset-right, 0px)) 106px calc(10px + env(safe-area-inset-left, 0px));
      width: auto; max-width: 462px; height: min(640px, 86vh); margin: 0 auto; padding: 0; display: flex; flex-direction: column;
      color: var(--ytao-ink); background: var(--ytao-bg); border: 1px solid var(--ytao-line);
      font: 400 14px/1.4 var(--ytao-font); border-radius: 24px; overflow: hidden; overscroll-behavior: contain;
      box-shadow: 0 12px 50px #0004; transition: transform .18s ease-out; text-align: left;
    }
    #ytao-panel::backdrop { background: rgb(0 0 0 / 62%); }
    #ytao-panel.ytao-busy { opacity: .72; pointer-events: none; }
    #ytao-panel button { font: 550 14px/1.25 var(--ytao-font); color: inherit; background: none; padding: 0; border: none; touch-action: manipulation; }
    #ytao-panel button:active { opacity: .75; }
    #ytao-panel .ytao-p-grab { flex: none; height: 5px; width: 38px; border-radius: 4px; background: var(--ytao-muted); opacity: .48; margin: 9px auto 0; touch-action: none; }
    #ytao-panel .ytao-p-head { flex: none; display: flex; align-items: center; gap: 10px; padding: 10px 12px 9px 20px; touch-action: none; }
    #ytao-panel .ytao-p-head > svg { width: 28px; height: 28px; color: var(--ytao-accent); }
    #ytao-panel .ytao-caption { flex: 1; min-width: 0; }
    #ytao-panel .ytao-p-title { outline: none; font-size: 21px; font-weight: 720; letter-spacing: -.5px; line-height: 1.25; }
    #ytao-panel .ytao-p-status { font-size: 12px; font-weight: 500; color: var(--ytao-muted); overflow: hidden; white-space: nowrap; text-overflow: ellipsis; margin-top: 2px; }
    #ytao-panel .ytao-p-link { padding: 0 5px; color: var(--ytao-accent); }
    #ytao-panel .ytao-p-close { display: grid; place-items: center; width: 44px; border-radius: 50%; background: var(--ytao-surface); }
    #ytao-panel .ytao-tabs { flex: none; display: flex; padding: 0 18px; gap: 14px; border-bottom: 1px solid var(--ytao-line); }
    #ytao-panel .ytao-tabs button { flex: 1 0 auto; border-bottom: 3px solid transparent; color: var(--ytao-muted); }
    #ytao-panel .ytao-tabs button[aria-pressed="true"] { color: var(--ytao-ink); border-color: var(--ytao-accent); font-weight: 700; }
    #ytao-panel .ytao-p-body, #ytao-diag { flex: 1; overflow-y: auto; overscroll-behavior: contain; padding: 0 18px 16px; }
    #ytao-panel .ytao-p-row { padding: 16px 0 0; }
    #ytao-panel .ytao-p-label { display: block; font-size: 15px; font-weight: 630; }
    #ytao-panel .ytao-p-note { font: 400 13px/1.4 var(--ytao-font); color: var(--ytao-muted); margin-top: 7px; }
    #ytao-panel .ytao-p-seg { display: flex; background: var(--ytao-surface); border-radius: 13px; padding: 3px; gap: 2px; margin-top: 7px; }
    #ytao-panel .ytao-p-seg button {
      display: flex; align-items: center; justify-content: center; gap: 7px; padding: 0 3px; flex: 1 1 0;
      color: var(--ytao-muted); border-radius: 10px; font-variant-numeric: tabular-nums;
    }
    #ytao-panel [data-key="sponsorBlock"] button[data-choice="sponsors"] { flex-grow: 1.35; }
    #ytao-panel .ytao-p-seg button[aria-pressed="true"] { background: var(--ytao-selected); color: var(--ytao-ink); font-weight: 700; box-shadow: 0 1px 4px #0002; }
    #ytao-panel [data-key="audioOnly"] button[aria-pressed="true"], #ytao-panel .ytao-p-apply { background: var(--ytao-accent); color: var(--ytao-on); font-weight: 700; }
    #ytao-panel .ytao-switch { display: grid; grid-template-columns: 1fr auto; column-gap: 12px; align-items: center; text-align: left; width: 100%; border-top: 1px solid var(--ytao-line); padding-top: 15px; }
    #ytao-panel .ytao-p-row:first-child .ytao-switch { border: 0; padding-top: 0; }
    #ytao-panel .ytao-switch .ytao-p-note { margin-top: 3px; grid-column: 1; }
    #ytao-panel .ytao-track { width: 46px; height: 28px; border-radius: 20px; background: #777b86; grid-column: 2; grid-row: 1 / span 2; }
    #ytao-panel .ytao-track::after { content: ""; display: block; width: 22px; height: 22px; margin: 3px; background: white; border-radius: 50%; box-shadow: 0 1px 3px #0003; }
    #ytao-panel [aria-checked="true"] .ytao-track { background: var(--ytao-accent); }
    #ytao-panel [aria-checked="true"] .ytao-track::after { transform: translateX(18px); background: var(--ytao-on); }
    #ytao-panel .ytao-p-foot { display: flex; flex: none; align-items: center; gap: 12px; padding: 12px 18px; border-top: 1px solid var(--ytao-line); }
    #ytao-panel .ytao-discard { flex: 1; }
    #ytao-panel .ytao-p-apply { flex: 2; border-radius: 12px; }
    #ytao-diag { user-select: text; -webkit-user-select: text; overflow-wrap: anywhere; }
    #ytao-diag details { border-top: 1px solid var(--ytao-line); }
    #ytao-diag summary { line-height: 44px; font-weight: 650; }
    #ytao-diag .ytao-report { font: 12px/1.55 ui-monospace, Menlo, monospace; white-space: pre-wrap; color: var(--ytao-muted); }
    #ytao-desc {
      margin: 12px 12px 18px; padding: 14px 16px; border-radius: 16px; background: var(--ytao-surface); color: var(--ytao-ink);
      font: 400 15px/1.55 var(--ytao-font); overflow-wrap: anywhere; -webkit-user-select: text; user-select: text;
    }
    #ytao-desc .ytao-desc-meta { font-weight: 650; font-size: 14px; padding-bottom: 10px; margin-bottom: 10px; border-bottom: 1px solid var(--ytao-line); }
    #ytao-desc .ytao-desc-body { white-space: pre-wrap; }
    #ytao-desc a { color: var(--ytao-link) !important; text-decoration: underline !important; text-underline-offset: 2px; }
    #ytao-desc a.ytao-ts { color: var(--ytao-accent) !important; font-weight: 650; font-variant-numeric: tabular-nums; text-decoration: none !important; }
    #ytao-desc a.ytao-ts[data-track] {
      display: inline-flex; width: 100%; gap: 6px; min-height: 44px; align-items: center; vertical-align: middle;
    }
    #ytao-desc a.ytao-ts[data-track] span { color: var(--ytao-ink); font-weight: 500; white-space: normal; }
    #ytao-desc a.ytao-ts[data-track]:active span { color: var(--ytao-accent); }
    #ytao-toast {
      position: fixed; z-index: 2147483002; left: 50%; bottom: calc(200px + env(safe-area-inset-bottom, 0px)); transform: translateX(-50%);
      font: 550 14px/1.4 var(--ytao-font); color: white; width: max-content; max-width: 80vw; text-align: center;
      background: #1c1d23; border-radius: 14px; padding: 10px 16px; pointer-events: none; opacity: 0;
    }
    @media (max-width: 355px), (max-height: 480px) {
      #ytao-panel .ytao-tabs { padding: 0 10px; gap: 4px; }
      #ytao-panel .ytao-p-head { gap: 4px; padding: 5px 8px 4px 14px; }
      #ytao-panel .ytao-p-head > svg { display: none; }
      #ytao-panel .ytao-p-body { padding: 0 12px 14px; }
      #ytao-panel button { font-size: 13px; }
    }
    @media (max-height: 480px) {
      #ytao-panel .ytao-p-grab, #ytao-panel .ytao-p-status { display: none; }
      #ytao-panel .ytao-p-foot { padding: 5px 12px; }
    }
    @media (max-height: 480px) and (min-width: 540px) {
      #ytao-panel {
        display: grid; max-width: 620px; grid-template-columns: 114px minmax(0, 1fr);
        grid-template-rows: auto minmax(0, 1fr); border-radius: 18px;
      }
      #ytao-panel .ytao-p-head { grid-column: 1 / -1; border-bottom: 1px solid var(--ytao-line); }
      #ytao-panel .ytao-tabs { flex-direction: column; gap: 0; border: 0; border-right: 1px solid var(--ytao-line); padding: 6px 0; overflow-y: auto; }
      #ytao-panel .ytao-tabs button { flex: none; border: 0; border-left: 3px solid transparent; }
      #ytao-panel .ytao-p-foot { position: absolute; right: 120px; top: 0; width: 210px; border: none; }
      #ytao-panel .ytao-p-body { padding: 0 16px 12px; }
      #ytao-panel #ytao-diag { grid-column: 1 / -1; }
    }
    @media (prefers-reduced-motion: reduce) { #ytao-panel, #ytao-bar .ytao-b-track { transition: none !important; } }
    /* Keep long watch titles and metadata readable alongside YouTube's own More control. */
    ytm-slim-video-metadata-section-renderer :is(.ytVideoMetadataViewModelTitle, .ytVideoMetadataViewModelTitle > span, .ytVideoSubtitleViewModelSubtitleContent) {
      white-space: normal !important; overflow-wrap: anywhere; mask-image: none !important; -webkit-mask-image: none !important;
      max-height: none !important; height: auto !important; -webkit-line-clamp: unset !important;
    }
    ytm-slim-video-metadata-section-renderer .ytVideoSubtitleViewModelSubtitleContent { flex-wrap: wrap !important; row-gap: 4px; }
    /* (1) compact player in Audio mode (portrait): thumbnail strip instead of a 16:9 black box */
    @media (orientation: portrait) {
      html[data-ytao-compact] .player-container .player-size,
      html[data-ytao-compact] ytm-watch .player-size,
      html[data-ytao-compact] #player.player-size {
        padding-bottom: 0 !important; height: var(--ytao-ph) !important; min-height: 0 !important;
      }
      html[data-ytao-compact] [data-ytao-spacer] { padding: 0 !important; height: var(--ytao-ph) !important; min-height: 0 !important; aspect-ratio: auto !important; }
      html[data-ytao-compact] [data-ytao-spacerpad] { padding-top: var(--ytao-ph) !important; }
      html[data-ytao-compact] .html5-video-player .html5-video-container {
        background: #000 var(--ytao-thumb) center / cover no-repeat !important;
      }
      html[data-ytao-compact] .html5-video-player .html5-video-container::after {
        content: ""; position: absolute; inset: 0; background: rgba(0,0,0,.35); pointer-events: none;
      }
    }
    /* Audio controls bar on the slim player strip */
    html[data-ytao-bar] { --ytao-ph: 144px; }
    #ytao-bar {
      position: fixed; top: 0; left: 0; width: 100%; height: var(--ytao-ph); z-index: 2147482000; box-sizing: border-box;
      display: flex; flex-direction: column; justify-content: center;
      padding: 0 calc(14px + env(safe-area-inset-right, 0px)) 6px calc(14px + env(safe-area-inset-left, 0px));
      color: #fff; font: 500 13px/1.25 -apple-system, BlinkMacSystemFont, system-ui, sans-serif;
      background: linear-gradient(110deg, #111117f5, #221921da 60%, #311d28db), var(--ytao-thumb, none) center / cover no-repeat, #121218;
      -webkit-user-select: none; user-select: none; -webkit-tap-highlight-color: transparent; touch-action: manipulation;
    }
    #ytao-bar .ytao-b-top { display: flex; gap: 10px; align-items: center; min-height: 44px; padding: 0 4px; font-weight: 650; }
    #ytao-bar .ytao-b-top::before {
      content: ""; flex: none; width: 18px; height: 16px;
      background: linear-gradient(#ff637c 0 0) 0 50% / 2px 6px, linear-gradient(#ff637c 0 0) 4px 50% / 2px 12px,
        linear-gradient(#ff637c 0 0) 8px 50% / 2px 16px, linear-gradient(#ff637c 0 0) 12px 50% / 2px 10px, linear-gradient(#ff637c 0 0) 16px 50% / 2px 6px;
      background-repeat: no-repeat;
    }
    #ytao-bar .ytao-b-ch { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: rgba(255,255,255,.85); }
    #ytao-bar .ytao-b-time { margin-left: auto; white-space: nowrap; font-variant-numeric: tabular-nums; font-weight: 600; }
    #ytao-bar .ytao-b-scrub { position: relative; flex: none; height: 44px; margin: 0 4px; touch-action: none; cursor: pointer; }
    #ytao-bar .ytao-b-track { position: absolute; left: 0; right: 0; top: 40%; height: 4px; margin-top: -2px; border-radius: 2px; background: rgba(255,255,255,.28); transition: height .1s, margin .1s; }
    #ytao-bar.ytao-drag .ytao-b-track { height: 8px; margin-top: -4px; }
    #ytao-bar .ytao-b-fill { position: absolute; inset: 0; border-radius: inherit; background: #ff637c; transform-origin: 0 50%; transform: scaleX(0); }
    #ytao-bar .ytao-b-mark { position: absolute; top: 0; bottom: 0; width: 2px; margin-left: -1px; background: rgba(0,0,0,.75); }
    #ytao-bar .ytao-b-thumb { position: absolute; top: 50%; left: 0; width: 16px; height: 16px; margin: -8px 0 0 -8px; border-radius: 50%; background: #ff637c; box-shadow: 0 0 0 4px #ff637c30; }
    #ytao-bar.ytao-drag .ytao-b-thumb { width: 22px; height: 22px; margin: -11px 0 0 -11px; }
    #ytao-bar .ytao-b-btns { display: flex; align-items: center; justify-content: space-between; }
    #ytao-bar .ytao-b-btn {
      -webkit-appearance: none; appearance: none; position: relative; display: flex; align-items: center; justify-content: center;
      width: 52px; height: 48px; padding: 0; margin: 0; border: 0; border-radius: 24px; background: transparent; color: #fff; cursor: pointer;
    }
    #ytao-bar .ytao-b-btn:active { background: rgba(255,255,255,.15); }
    #ytao-bar .ytao-b-btn svg { width: 28px; height: 28px; fill: currentColor; }
    #ytao-bar .ytao-b-back svg, #ytao-bar .ytao-b-fwd svg { width: 32px; height: 32px; }
    #ytao-bar .ytao-b-num { position: absolute; left: 0; right: 0; top: 50%; margin-top: -3px; font: 700 9px/1 -apple-system, system-ui, sans-serif; text-align: center; pointer-events: none; }
    #ytao-bar .ytao-b-play { width: 50px; height: 50px; border-radius: 50%; background: #ff637c; color: #210710; }
    #ytao-bar .ytao-b-play:active { background: #ddd; }
    /* (6) OLED black (only applied when YouTube is already in dark theme) */
    html[data-ytao-oled], html[data-ytao-oled] body {
      background: #000 !important;
      --yt-spec-base-background: #000 !important; --yt-spec-general-background-a: #000 !important;
      --yt-spec-general-background-b: #000 !important; --yt-spec-brand-background-solid: #000 !important;
      --yt-spec-brand-background-primary: #000 !important;
    }
    html[data-ytao-oled] :is(ytm-app, ytd-app, ytm-mobile-topbar-renderer, .mobile-topbar-header, ytm-pivot-bar-renderer,
      ytm-browse, ytm-watch, ytm-search, ytm-single-column-watch-next-results-renderer, ytm-section-list-renderer,
      ytm-item-section-renderer, ytm-rich-grid-renderer, .player-container) { background-color: #000 !important; }
    html[data-ytao-oled] #ytao-desc { background: rgba(255,255,255,.07); }
  `);

  // Feed / page ad cleanup (selectors from EasyList's YouTube section)
  if (settings.feedClean) {
    GM_addStyle(`
      ytd-ad-slot-renderer, ytd-in-feed-ad-layout-renderer, ytd-promoted-sparkles-web-renderer,
      ytd-rich-item-renderer:has(> #content > ytd-ad-slot-renderer),
      ytd-rich-item-renderer:has(ytd-ad-slot-renderer),
      #masthead-ad, ytd-search-pyv-renderer, ytd-merch-shelf-renderer, #shopping-timely-shelf,
      .ytp-featured-product, yt-overlay-product-sticker, #sticker-layer,
      .ytp-ad-overlay-container, .ytp-ad-image-overlay, .ytp-suggested-action > .ytp-suggested-action-badge,
      ad-slot-renderer, ytm-rich-item-renderer:has(> ad-slot-renderer), lazy-list > ad-slot-renderer,
      ytm-companion-slot[data-content-type] > ytm-companion-ad-renderer, ytm-companion-ad-renderer,
      ytm-promoted-sparkles-web-renderer, ytm-promoted-video-renderer,
      ytm-mealbar-promo-renderer, #mealbar-promo-renderer
      { display: none !important; }
    `);
  }

  // No Shorts, anywhere (selectors: gijsdev "Hide YouTube Shorts" list 2026-04, rybak mobile userstyle)
  if (settings.noShorts) {
    GM_addStyle(`
      [data-ytao-noshort],
      ytm-reel-shelf-renderer, ytd-reel-shelf-renderer,
      ytm-shorts-lockup-view-model, ytm-shorts-lockup-view-model-v2,
      ytm-rich-section-renderer:has(ytm-shorts-lockup-view-model, ytm-shorts-lockup-view-model-v2, .ShortsLockupViewModelHostEndpoint, a[href^="/shorts/"]),
      grid-shelf-view-model:has(ytm-shorts-lockup-view-model, ytm-shorts-lockup-view-model-v2, a[href^="/shorts/"]),
      ytm-rich-item-renderer:has(a[href^="/shorts/"]),
      ytm-video-with-context-renderer:has(ytm-thumbnail-overlay-time-status-renderer[data-style="SHORTS"]),
      ytm-video-with-context-renderer:has(a[href^="/shorts/"]),
      ytm-compact-video-renderer:has(a[href^="/shorts/"]),
      ytm-compact-video-renderer:has(ytm-thumbnail-overlay-time-status-renderer[data-style="SHORTS"]),
      ytm-pivot-bar-item-renderer:has(.pivot-shorts), ytm-pivot-bar-item-renderer:has(a[href="/shorts"]),
      yt-tab-shape[tab-title="Shorts"],
      ytm-chip-cloud-chip-renderer:has([aria-label="Shorts"]),
      ytd-rich-shelf-renderer[is-shorts], ytd-rich-section-renderer:has(ytd-rich-shelf-renderer[is-shorts]),
      ytd-rich-item-renderer:has(a[href^="/shorts/"]),
      ytd-video-renderer:has(ytd-thumbnail-overlay-time-status-renderer[overlay-style="SHORTS"]),
      ytd-video-renderer:has(a[href^="/shorts/"]), ytd-compact-video-renderer:has(a[href^="/shorts/"]),
      ytd-grid-video-renderer:has(a[href^="/shorts/"]), ytd-notification-renderer:has(a[href^="/shorts/"]),
      ytd-guide-entry-renderer:has(a[title="Shorts"]), ytd-mini-guide-entry-renderer:has(a[title="Shorts"])
      { display: none !important; }
    `);
  }

  // Compact multi-column feeds
  GM_addStyle(`
    [data-ytao-hide] { display: none !important; }
    html[data-ytao-grid="2"] { --ytao-cols: 2; --ytao-zoom: .95; }
    html[data-ytao-grid="3"] { --ytao-cols: 3; --ytao-zoom: .82; }
    html[data-ytao-grid="4"] { --ytao-cols: 4; --ytao-zoom: .72; }
    @media (orientation: landscape) and (min-width: 640px) {
      html[data-ytao-grid="2"] { --ytao-cols: 4; }
      html[data-ytao-grid="3"] { --ytao-cols: 5; }
      html[data-ytao-grid="4"] { --ytao-cols: 6; }
    }
    html[data-ytao-grid] [data-ytao-gridp] {
      display: grid !important;
      grid-template-columns: repeat(var(--ytao-cols), minmax(0, 1fr)) !important;
      column-gap: 8px !important; row-gap: 16px !important;
      padding-left: calc(10px + env(safe-area-inset-left, 0px)) !important; padding-right: calc(10px + env(safe-area-inset-right, 0px)) !important;
      box-sizing: border-box !important; width: auto !important; max-width: none !important;
      align-items: start !important;
      overflow-x: clip !important; /* 44 pt tap areas on edge cards must not widen the page */
    }
    html[data-ytao-grid] [data-ytao-gridp] > * { grid-column: 1 / -1; }
    html[data-ytao-grid] [data-ytao-gridrow] { display: contents !important; }
    html[data-ytao-grid] [data-ytao-gridp] [data-ytao-card] {
      grid-column: auto !important; width: auto !important; max-width: none !important; min-width: 0 !important;
      margin: 0 !important; padding: 0 !important; zoom: var(--ytao-zoom);
    }
    /* --- card internals: give the text the full card width --- */
    /* own stacking context: nothing inside a card can paint over the sticky player / header */
    html[data-ytao-grid] [data-ytao-card] { position: relative !important; z-index: 0 !important; }
    html[data-ytao-grid] [data-ytao-card] ytm-media-item { margin: 0 !important; padding: 0 !important; }
    html[data-ytao-grid] [data-ytao-card] :is(.details, .upper-details) {
      position: static !important; margin: 6px 0 0 !important; padding: 0 !important;
    }
    html[data-ytao-grid] [data-ytao-card] :is(.media-item-info, .media-item-metadata, [data-ytao-text]) {
      flex: 1 1 auto !important; width: 100% !important; min-width: 0 !important;
      margin-left: 0 !important; margin-right: 0 !important; padding-left: 0 !important; padding-right: 0 !important;
    }
    /* avatar column removed entirely (3-4 columns) */
    html[data-ytao-grid="3"] [data-ytao-card] :is(.media-channel, [data-ytao-avatar], ytm-channel-thumbnail-with-link-renderer),
    html[data-ytao-grid="4"] [data-ytao-card] :is(.media-channel, [data-ytao-avatar], ytm-channel-thumbnail-with-link-renderer),
    html[data-ytao-grid="3"] [data-ytao-card] :is(a[href^="/@"], a[href^="/channel/"]):has(img),
    html[data-ytao-grid="4"] [data-ytao-card] :is(a[href^="/@"], a[href^="/channel/"]):has(img) { display: none !important; }
    /* ⋮ menu floats on the thumbnail's top-right corner instead of eating a text column */
    html[data-ytao-grid] [data-ytao-card] :is(.media-item-menu, [data-ytao-menu]) {
      position: absolute !important; top: calc(22px / var(--ytao-zoom) - 13px) !important; right: calc(22px / var(--ytao-zoom) - 13px) !important; left: auto !important; bottom: auto !important;
      z-index: 1 !important; margin: 0 !important; padding: 0 !important; width: 26px !important; height: 26px !important;
      min-width: 0 !important; min-height: 0 !important; overflow: visible !important;
      display: flex !important; align-items: center !important; justify-content: center !important;
      background: rgba(0,0,0,.45) !important; border-radius: 999px !important; color: #fff !important;
    }
    /* Keep the entire tap target inside its card, even at four columns. */
    html[data-ytao-grid] [data-ytao-card] :is(.media-item-menu, [data-ytao-menu]) button {
      position: absolute !important; left: 50% !important; top: 50% !important; transform: translate(-50%, -50%) !important;
      width: calc(44px / var(--ytao-zoom)) !important; height: calc(44px / var(--ytao-zoom)) !important; border-radius: 50% !important;
    }
    /* shrink YouTube's 40-48px icon button inside it (the whole 26px circle stays tappable) */
    html[data-ytao-grid] [data-ytao-card] :is(.media-item-menu, [data-ytao-menu]) :is(ytm-menu-renderer, ytm-menu, yt-button-shape, c3-icon, yt-icon) {
      width: 26px !important; height: 26px !important; min-width: 0 !important; min-height: 0 !important;
      padding: 0 !important; margin: 0 !important; background: transparent !important; border: 0 !important;
      display: flex !important; align-items: center !important; justify-content: center !important; font-size: 16px !important;
    }
    html[data-ytao-grid] [data-ytao-card] :is(.media-item-menu, [data-ytao-menu]) :is(svg, .yt-icon-shape, yt-icon-shape, img) {
      width: 16px !important; height: 16px !important;
    }
    html[data-ytao-grid] [data-ytao-card] :is(.media-item-menu, [data-ytao-menu]) :is(button, svg) { color: #fff !important; fill: currentColor !important; }
    html[data-ytao-grid] [data-ytao-card] .media-item-thumbnail-container { border-radius: 10px !important; overflow: hidden; }
    html[data-ytao-grid] [data-ytao-card] .media-item-headline {
      font-size: calc(13px / var(--ytao-zoom)) !important; line-height: 1.32 !important; font-weight: 550 !important;
    }
    html[data-ytao-grid] [data-ytao-card] [class*="BadgeAndBylineRendererHost"] {
      font-size: calc(11.5px / var(--ytao-zoom)) !important; line-height: 1.35 !important;
    }
    /* title: 3 lines */
    html[data-ytao-grid] [data-ytao-card] :is(h3, h4, [role="heading"], .media-item-headline) {
      display: -webkit-box !important; -webkit-box-orient: vertical !important; -webkit-line-clamp: 3 !important;
      overflow: hidden !important; max-height: none !important; margin: 0 0 3px !important; white-space: normal !important;
    }
    /* channel · views · age: wrap naturally instead of being cut mid-word */
    html[data-ytao-grid] [data-ytao-card] :is(.media-item-byline, ytm-badge-and-byline-renderer, [class*="BadgeAndBylineRendererHost"]) {
      display: block !important; white-space: normal !important; max-height: none !important;
      overflow: visible !important; -webkit-line-clamp: unset !important; text-overflow: clip !important;
    }
    html[data-ytao-grid] [data-ytao-card] [class*="BadgeAndBylineRendererItem"],
    html[data-ytao-grid] [data-ytao-card] .media-item-byline > * {
      display: inline !important; white-space: normal !important; overflow: visible !important;
      text-overflow: clip !important; max-width: none !important; -webkit-line-clamp: unset !important;
    }
    html[data-ytao-grid] [data-ytao-card] [class*="BadgeAndBylineRendererItem"] .ytAttributedStringHost {
      font-size: calc(11.5px / var(--ytao-zoom)) !important; white-space: nowrap !important;
    }
    html[data-ytao-grid] [data-ytao-card] [class*="BadgeAndBylineRendererItem"] { display: inline-block !important; max-width: 100% !important; }
    /* channel name on its own line (1 line, ellipsis), "views • age" underneath */
    html[data-ytao-grid] [data-ytao-card] [class*="BadgeAndBylineRendererHost"] > [class*="BadgeAndBylineRendererItemByline"]:first-child {
      display: block !important; white-space: nowrap !important; overflow: hidden !important; text-overflow: ellipsis !important;
    }
    html[data-ytao-grid] [data-ytao-card] [class*="BadgeAndBylineRendererHost"] > [class*="BadgeAndBylineRendererItemByline"]:first-child + [class*="BadgeAndBylineRendererSeparator"] {
      display: none !important;
    }
  `);

  // ---------------------------------------------------------------------------
  // Helpers shared by menu + pill
  // ---------------------------------------------------------------------------
  const attr = (k) => root.getAttribute('data-ytao-' + k);
  const activeMedia = () => selectMedia(document);
  function reloadKeepTime() {
    try {
      const v = activeMedia();
      const u = new URL(location.href);
      if (v && u.pathname === '/watch' && u.searchParams.get('v') && attr('ad') !== '1' && attr('bypass') !== '1') {
        if (v.currentTime > 0) u.searchParams.set('t', Math.floor(v.currentTime) + 's');
        else if (v.readyState >= 1) u.searchParams.delete('t');
      }
      const next = u.toString();
      if (next === location.href) location.reload(); else location.replace(next);
    } catch (e) { location.reload(); }
  }
  function toggle(key, reload) {
    saveSettings({ [key]: !settings[key] });
    if (reload) reloadKeepTime();
  }
  const AQ_ORDER = choices.audioQuality;
  const AQ_LABEL = { auto: 'Auto (YouTube decides)', high: 'High (best Opus)', aac: 'AAC 128k', saver: 'Data saver (lowest)' };
  const SB_ORDER = choices.sponsorBlock;
  const SB_LABEL = { off: 'Off', sponsors: 'Sponsors only', recommended: 'Recommended', aggressive: 'Aggressive' };
  function cycle(key, order) {
    const i = order.indexOf(settings[key]);
    saveSettings({ [key]: order[(i + 1) % order.length] });
    reloadKeepTime();
  }
  function diagText() {
    const onoff = (b) => (b ? 'on' : 'off');
    const src = attr('src');
    const lines = [
      'YT Audio-Only (Orion) v' + version,
      'Injection:        ' + (pageOK() ? injectedVia + ' (VM realm: ' + realm + ')' : attr('ok') === '0' ? 'FAILED partway - some features inactive' : 'BLOCKED - page scripts not patched'),
      'Audio-only:       ' + (settings.audioOnly ? (attr('bypass') === '1' ? 'bypassed (live stream)' : 'on') : 'off'),
      'Stream APIs:      ' + (attr('msepresent') || '?') + ' | used: ' + (attr('mse') || 'none yet'),
      'Video element:    ' + (src === 'mse' ? 'MSE blob (strippable)' : src === 'hls' ? 'native HLS (NOT strippable - try "Force MSE")' : src === 'file' ? 'progressive file' : 'no video yet'),
      'Now playing:      ' + ({ audio: 'audio only (no picture track)', video: 'VIDEO track present', loading: 'not loaded yet' }[attr('av')] || '?'),
      'Video buffers:    stubs: ' + (attr('fake') || 0) + ' | discarded: ' + (attr('dropped') || 0) + ' MB',
      'Strict flags:     ' + (attr('strict') === '1' ? 'applied' : 'not applied') + ' | 144p clamp hits: ' + (attr('clamp') || 0),
      'Background guard: ' + onoff(settings.bgPlay) + ' | pauses blocked: ' + (attr('blocked') || 0) + ' | auto-resumes: ' + (attr('resumes') || 0),
      'Autoplay on open: ' + (settings.noAutoplay ? 'off' : 'on') + (attr('autoplay') ? ' | ' + attr('autoplay') : ''),
      'Gap bridge:       ' + (settings.gapBridge ? 'on | ' + (attr('bridge') || 'not started') : 'off') + ' (experimental)',
      'Auto-unmute:      ' + onoff(settings.autoUnmute) + (attr('autounmute') ? ' | last muted autoplay: ' + attr('autounmute') : ''),
      'Anti auto-pause:  ' + onoff(settings.noAutoPause) + ' | lock screen: ' + (settings.lockButtons === 'seek' ? '±10 s' : 'next/prev'),
      'Controls bar:     ' + (settings.audioBar ? (attr('barwhy') || '?') + ' | ' + (attr('bardbg') || 'no taps yet') : 'off'),
      'Audio quality:    ' + AQ_LABEL[settings.audioQuality] + ' | playing: ' + (attr('afmt') || 'unknown') + ' | responses tuned: ' + (attr('tuned') || 0),
      'Ads:              removal ' + onoff(settings.adPrune) + ' (' + (attr('pruned') || 0) + ' stripped) | auto-skip ' + onoff(settings.adSkip) + ' (' + (attr('skipped') || 0) + ' skipped) | feed ' + onoff(settings.feedClean),
      'SponsorBlock:     ' + SB_LABEL[settings.sponsorBlock] + ' | segments: ' + sb.count + ' | skipped: ' + sb.skipped + (sb.err ? ' | error: ' + sb.err : ''),
      'No Shorts:        ' + onoff(settings.noShorts) + ' | removed from data: ' + (attr('shortsdata') || 0) + ' | hidden on page: ' + layout.shortsHidden,
      'Members-only:     ' + onoff(settings.hideMembers) + ' | removed from data: ' + (attr('members') || 0) + ' | hidden on page: ' + (layout.membersHidden || 0),
      'Exact dates:      ' + onoff(settings.exactDates) + ' | looked up this session: ' + (attr('datesfetched') || 0),
      'Layout:           ' + (settings.gridCols > 1 ? settings.gridCols + ' columns (' + (settings.gridScope === 'all' ? 'everywhere' : 'feeds only') + ')' : 'YouTube default') + ' | grids found: ' + layout.gridBoxes + ' | declutter ' + onoff(settings.declutter) + ' (' + (attr('clutter') || 0) + ' shelves)',
      '',
      'Orion: Settings → Browsing → Enable Background Audio must be ON.',
    ];
    return lines.join('\n');
  }

  // ---------------------------------------------------------------------------
  // Layout: Shorts sweep/redirect + multi-column grid (DOM only, works in any realm)
  // ---------------------------------------------------------------------------
  const CARD_SEL = 'ytm-compact-playlist-renderer, ytm-rich-item-renderer, ytm-video-with-context-renderer, ytm-compact-video-renderer, ytm-grid-video-renderer, ytd-rich-item-renderer, ytd-video-renderer, ytd-grid-video-renderer';
  const ROW_SEL = 'ytd-rich-grid-row, ytm-rich-grid-row';
  const NEW_CARD_SEL = CARD_SEL.split(',').map((x) => x.trim() + ':not([data-ytao-card]):not([data-ytao-nested])').join(', ');
  const SHORTS_BOX = CARD_SEL + ', ytm-rich-section-renderer, ytd-rich-section-renderer, grid-shelf-view-model, ytm-reel-shelf-renderer, ytd-reel-shelf-renderer, ytm-shelf-renderer, ytd-shelf-renderer, ytd-notification-renderer, yt-lockup-view-model, ytm-shorts-lockup-view-model, ytm-shorts-lockup-view-model-v2';
  const SHORTS_LABELLED = 'ytm-pivot-bar-item-renderer, ytd-guide-entry-renderer, ytd-mini-guide-entry-renderer, yt-tab-shape, ytm-chip-cloud-chip-renderer, yt-chip-cloud-chip-renderer, chip-view-model, ytm-chip-view-model';
  const layout = { shortsHidden: 0, gridBoxes: 0 };

  function shortsId(href) {
    try {
      const u = new URL(href, location.href);
      const m = /(^|\.)youtube\.com$/.test(u.hostname) && /^\/shorts\/([\w-]{6,})\/?$/.exec(u.pathname); // other sites use /shorts/ too
      return m ? m[1] : '';
    } catch (e) { return ''; }
  }

  if (settings.noShorts) {
    // Tapping any leftover Shorts link opens it in the normal player instead
    document.addEventListener('click', (e) => {
      const a = e.target && e.target.closest ? e.target.closest('a[href*="/shorts/"]') : null;
      const id = a && shortsId(a.getAttribute('href'));
      if (!id) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      location.href = '/watch?v=' + id;
    }, true);
  }

  // YouTube recycles the same nodes while scrolling. A former badge or URL cannot
  // permanently hide the next video rendered in that position.
  function reconcileHidden(boxes, attribute, counter) {
    for (const box of document.querySelectorAll('[' + attribute + ']')) {
      if (!boxes.has(box)) box.removeAttribute(attribute);
    }
    for (const box of boxes) {
      if (box.hasAttribute(attribute)) continue;
      box.setAttribute(attribute, '');
      layout[counter]++;
    }
  }
  const SHORT_LINK = 'a[href^="/shorts/"], a[href*="youtube.com/shorts/"]';
  function sweepShorts() {
    const boxes = new Set();
    for (const a of document.querySelectorAll(SHORT_LINK)) boxes.add(a.closest(SHORTS_BOX) || a);
    for (const el of document.querySelectorAll(SHORTS_LABELLED)) {
      if ((el.textContent || '').trim() === 'Shorts') boxes.add(el);
    }
    reconcileHidden(boxes, 'data-ytao-noshort', 'shortsHidden');
    const id = location.pathname.indexOf('/shorts/') === 0 && shortsId(location.pathname);
    if (id) location.replace('/watch?v=' + id);
  }

  const MEMBER_BADGE = '.badge-style-type-members-only, [aria-label="Members only" i], [aria-label="Members first" i]';
  const BADGE_TEXT = 'ytm-badge, badge-shape, yt-badge-shape, .badge, ytm-badge-supported-renderer';
  const MEMBER_BOX = CARD_SEL + ', yt-lockup-view-model, ytm-playlist-video-renderer, ytd-playlist-video-renderer, ytd-playlist-panel-video-renderer';
  layout.membersHidden = 0;
  function sweepMembers() {
    const boxes = new Set();
    for (const b of document.querySelectorAll(MEMBER_BADGE + ', ' + BADGE_TEXT)) {
      if (!b.matches(MEMBER_BADGE) && !/^Members (only|first)$/i.test((b.textContent || '').trim())) continue;
      const box = b.closest(MEMBER_BOX);
      if (box) boxes.add(box);
    }
    reconcileHidden(boxes, 'data-ytao-hide', 'membersHidden');
  }

  function gridPage() {
    const p = location.pathname;
    if (p === '/' || p === '/feed/subscriptions' || /^\/(@|channel\/|c\/|user\/)/.test(p)) return true;
    return settings.gridScope === 'all' && (p === '/results' || p === '/watch' || p.indexOf('/feed/') === 0);
  }

  // Fallback tagging for card layouts that don't use ytm-media-item's class names
  const MENU_SEL = '.media-item-menu, ytm-menu-renderer, button[aria-label*="ction menu" i], button[aria-label^="More actions" i]';
  const AVATAR_SEL = '.media-channel, ytm-profile-icon, yt-avatar-shape, a[href^="/@"] img, a[href^="/channel/"] img';
  function tagCardParts(card) {
    if (card.hasAttribute('data-ytao-parts')) return;
    const menu = card.querySelector(MENU_SEL);
    if (!menu) return; // card not rendered yet - try again next pass
    const m = menu.closest('.media-item-menu') || menu.closest('ytm-menu-renderer') || menu;
    if (card.contains(m)) m.setAttribute('data-ytao-menu', '');
    const av = card.querySelector(AVATAR_SEL);
    if (av) {
      let el = av.closest('.media-channel') || av.closest('a') || av;
      while (el.parentElement && el.parentElement !== card && el.parentElement.children.length === 1) el = el.parentElement;
      if (el !== card) el.setAttribute('data-ytao-avatar', '');
    }
    const h = card.querySelector('h3, h4, [role="heading"]');
    if (h) {
      // text column = the heading's ancestor that sits beside the avatar/menu in the details row
      let t = h;
      while (t.parentElement && t.parentElement !== card && !t.parentElement.contains(m)) t = t.parentElement;
      if (t !== card) t.setAttribute('data-ytao-text', '');
    }
    card.setAttribute('data-ytao-parts', '');
  }

  function applyGrid() {
    const cols = Math.max(1, Math.min(4, parseInt(settings.gridCols, 10) || 1));
    const on = cols > 1 && gridPage();
    if (!on) { root.removeAttribute('data-ytao-grid'); return; }
    if (root.getAttribute('data-ytao-grid') !== String(cols)) root.setAttribute('data-ytao-grid', String(cols));
    for (const c of document.querySelectorAll('[data-ytao-card]:not([data-ytao-parts])')) tagCardParts(c);
    for (const c of document.querySelectorAll(NEW_CARD_SEL)) {
      const p = c.parentElement;
      if (!p) continue;
      if (p.closest(CARD_SEL)) { c.setAttribute('data-ytao-nested', ''); continue; } // nested inside another card
      if (!c.hasAttribute('data-ytao-card')) c.setAttribute('data-ytao-card', '');
      tagCardParts(c);
      const row = p.closest(ROW_SEL);
      if (row && row.parentElement) {
        if (!row.hasAttribute('data-ytao-gridrow')) row.setAttribute('data-ytao-gridrow', '');
        if (p !== row && !p.hasAttribute('data-ytao-gridrow')) p.setAttribute('data-ytao-gridrow', '');
        if (!row.parentElement.hasAttribute('data-ytao-gridp')) { row.parentElement.setAttribute('data-ytao-gridp', ''); layout.gridBoxes++; }
      } else if (!p.hasAttribute('data-ytao-gridp')) {
        p.setAttribute('data-ytao-gridp', ''); layout.gridBoxes++;
      }
    }
  }

  // OLED black: only when YouTube is in dark theme (light text), so light theme is never touched
  function applyOled() {
    let dark = false;
    if (document.body) {
      // Text colour decides, not attributes: mobile YouTube now sets darker-dark-theme on <html> in BOTH themes
      // (measured 05/12/2026; the theme itself follows the system via CSS), so the attribute alone turned
      // light-theme pages black with black text.
      const m = /rgba?\((\d+),\s*(\d+),\s*(\d+)/.exec(getComputedStyle(document.body).color || '');
      if (m) dark = (0.2126 * m[1] + 0.7152 * m[2] + 0.0722 * m[3]) / 255 > 0.6;
      else dark = root.hasAttribute('dark'); // desktop fallback
    }
    if (dark !== root.hasAttribute('data-ytao-dark')) root.toggleAttribute('data-ytao-dark', dark);
    dark = dark && settings.oledBlack;
    if (dark !== root.hasAttribute('data-ytao-oled')) { if (dark) root.setAttribute('data-ytao-oled', ''); else root.removeAttribute('data-ytao-oled'); }
  }

  let layoutQueued = false;
  function layoutPass() {
    layoutQueued = false;
    if (attr('hidden') === '1') return;
    try { if (settings.noShorts) sweepShorts(); } catch (e) { }
    try { if (settings.hideMembers) sweepMembers(); } catch (e) { }
    try { applyGrid(); } catch (e) { }
    try { applyOled(); } catch (e) { }
  }
  function queueLayout() {
    if (layoutQueued) return;
    layoutQueued = true;
    setTimeout(layoutPass, 120);
  }
  function startLayout() {
    layoutPass();
    // body only: our pill/bar/panel sit on <html> and change every second, which must not re-run this pass
    const relevant = [MEMBER_BOX, SHORTS_LABELLED, MEMBER_BADGE, BADGE_TEXT, SHORT_LINK, '[data-ytao-noshort]'].join(', ');
    try {
      new MutationObserver((records) => {
        if (layoutQueued || attr('hidden') === '1') return;
        for (const r of records) {
          const el = r.target.nodeType === 1 ? r.target : r.target.parentElement;
          if ((el && el.closest(relevant)) || Array.from(r.addedNodes).some((n) => n.nodeType === 1 && (n.matches(relevant) || n.querySelector(relevant)))) {
            queueLayout(); break;
          }
        }
      }).observe(document.body || root, { childList: true, subtree: true, characterData: true,
        attributes: true, attributeFilter: ['href', 'aria-label'] });
      const theme = new MutationObserver(queueLayout);
      for (const t of [root, document.body]) theme.observe(t, { attributes: true, attributeFilter: ['dark', 'class', 'style', 'darker-dark-theme'] });
      const scheme = window.matchMedia && matchMedia('(prefers-color-scheme: dark)');
      if (scheme && scheme.addEventListener) scheme.addEventListener('change', queueLayout);
    } catch (e) { }
    document.addEventListener('yt-navigate-finish', queueLayout, true);
    addEventListener('popstate', queueLayout);
    new MutationObserver(queueLayout).observe(root, { attributes: true, attributeFilter: ['data-ytao-hidden'] });
  }
  if (document.body) startLayout();
  else document.addEventListener('DOMContentLoaded', startLayout, { once: true });

  // ---------------------------------------------------------------------------
  // Toast
  // ---------------------------------------------------------------------------
  let toastEl = null, toastTimer = 0;
  function toast(msg) {
    if (!document.body) return;
    if (!toastEl) toastEl = document.getElementById('ytao-toast');
    if (!toastEl) { toastEl = document.createElement('div'); toastEl.id = 'ytao-toast'; root.appendChild(toastEl); }
    toastEl.setAttribute('role', 'status');
    toastEl.textContent = msg;
    toastEl.style.opacity = '1';
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { toastEl.style.opacity = '0'; }, 2500);
  }

  // ---------------------------------------------------------------------------
  // SponsorBlock - userscript realm; GM_xmlhttpRequest avoids CORS/CSP issues.
  // Uses the privacy-preserving hash-prefix endpoint (YouTube video ID never sent).
  // ---------------------------------------------------------------------------
  const SB_API = 'https://sponsor.ajay.app';
  const SB_CATS = {
    off: [],
    sponsors: ['sponsor'],
    recommended: ['sponsor', 'selfpromo', 'interaction', 'intro', 'outro', 'music_offtopic'],
    aggressive: ['sponsor', 'selfpromo', 'interaction', 'intro', 'outro', 'music_offtopic', 'preview', 'filler'],
  };
  const SB_NAMES = { sponsor: 'sponsor', selfpromo: 'self-promo', interaction: 'subscribe reminder', intro: 'intro', outro: 'outro', music_offtopic: 'non-music section', preview: 'preview/recap', filler: 'filler' };
  const sb = { generation: 0, vid: '', segs: [], count: 0, skipped: 0, err: '', done: new Set(), muting: null, cache: new Map(), lastT: 0, tries: 0, retryAt: 0 };

  function fetchSegments(url) {
    return new Promise((resolve, reject) => {
      if (typeof GM_xmlhttpRequest !== 'function') {
        fetch(url, { credentials: 'omit', referrerPolicy: 'no-referrer', redirect: 'error' })
          .then((r) => (r.status === 404 ? '[]' : r.ok ? r.text() : Promise.reject(new Error('HTTP ' + r.status))))
          .then(resolve, reject);
        return;
      }
      GM_xmlhttpRequest({
        method: 'GET', url, anonymous: true, timeout: 10000,
        onload: (r) => (r.status === 404 ? resolve('[]') : r.status >= 200 && r.status < 300 ? resolve(r.responseText || '') : reject(new Error('HTTP ' + r.status))),
        onerror: () => reject(new Error('request failed')),
        ontimeout: () => reject(new Error('timeout')),
      });
    });
  }
  async function sha256Prefix(s) {
    const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
    return Array.from(new Uint8Array(buf)).map((b) => b.toString(16).padStart(2, '0')).join('').slice(0, 5); // SponsorBlock API docs (29/11/2026): 5 recommended
  }
  function currentVidUS() {
    try {
      const u = new URL(location.href);
      const parts = u.pathname.split('/');
      if (parts[1] !== 'watch' && parts[1] !== 'live') return '';
      const id = parts[1] === 'live' ? parts[2] || '' : u.searchParams.get('v') || '';
      return /^[\w-]{1,64}$/.test(id) ? id : '';
    } catch (e) { return ''; }
  }
  function sbUnmute() {
    if (sb.muting) { try { if (!sb.muting.yours) sb.muting.v.muted = sb.muting.prev; } catch (e) { } sb.muting = null; }
    root.removeAttribute('data-ytao-sbmute');
  }
  async function sbLoad(vid) {
    const request = ++sb.generation;
    if (sb.vid !== vid) sb.tries = 0;
    sb.lastT = 0;
    sb.vid = vid; sb.segs = []; sb.count = 0; sb.err = ''; sb.done.clear(); sbUnmute();
    const cats = SB_CATS[settings.sponsorBlock] || [];
    if (!vid || !cats.length) return;
    if (sb.cache.has(vid)) { sb.segs = sb.cache.get(vid); sb.count = sb.segs.length; return; }
    try {
      const prefix = await sha256Prefix(vid);
      if (sb.generation !== request) return;
      const url = SB_API + '/api/skipSegments/' + prefix
        + '?categories=' + encodeURIComponent(JSON.stringify(cats))
        + '&actionTypes=' + encodeURIComponent(JSON.stringify(['skip', 'mute']));
      const raw = await fetchSegments(url);
      if (sb.generation !== request) return;
      if (typeof raw !== 'string' || raw.length > 2000000) throw new Error('invalid response');
      const arr = JSON.parse(raw || '[]');
      const hit = Array.isArray(arr) ? arr.find((x) => x && x.videoID === vid) : null;
      const segs = (hit && Array.isArray(hit.segments) ? hit.segments.slice(0, 500) : [])
        .filter((s) => s && cats.includes(s.category) && typeof s.UUID === 'string' && s.UUID.length > 0
          && Array.isArray(s.segment) && s.segment.length === 2 && s.segment.every(Number.isFinite)
          && s.segment[0] >= 0 && s.segment[1] - s.segment[0] >= 1 && (s.actionType === 'skip' || s.actionType === 'mute'))
        .map((s) => ({ start: +s.segment[0], end: +s.segment[1], uuid: s.UUID, cat: s.category, action: s.actionType }))
        .sort((a, b) => a.start - b.start);
      if (sb.generation !== request) return; // navigated away meanwhile
      if (sb.cache.size >= 64) sb.cache.delete(sb.cache.keys().next().value);
      sb.segs = segs; sb.count = segs.length; sb.cache.set(vid, segs);
    } catch (e) {
      if (sb.generation === request) { sb.err = String((e && e.message) || e).slice(0, 60); sb.tries++; sb.retryAt = Date.now() + 30000; }
    }
  }
  const fmtDur = (t) => { t = Math.round(t); return Math.floor(t / 60) + ':' + String(t % 60).padStart(2, '0'); };
  function sbCheck(v) {
    if (!v || !sb.segs.length || attr('ad') === '1') return;
    if (sb.muting && sb.muting.v !== v) sbUnmute();
    const t = v.currentTime;
    // Looped or replayed from the end. Seeking back to the start yourself plays the segment instead.
    const restarted = t < 2 && v.duration > 10 && sb.lastT > v.duration - 5;
    sb.lastT = t;
    let inMute = null;
    for (const s of sb.segs) {
      if (Number.isFinite(v.duration) && v.duration > 0 && s.end > v.duration + 1) continue;
      if (t < s.start - 1) { sb.done.delete(s.uuid); continue; } // rewound before it -> may skip again
      if (restarted && s.start <= 1) sb.done.delete(s.uuid); // nothing comes before a segment at 0:00
      if (t >= s.start && t < s.end - 0.3) {
        if (s.action === 'skip' && !sb.done.has(s.uuid)) {
          try { v.currentTime = isFinite(v.duration) && v.duration > 0 ? Math.min(s.end, v.duration - 0.1) : s.end; } catch (e) { continue; }
          sb.done.add(s.uuid);
          sb.lastT = s.end;
          if (sb.muting) sbUnmute();
          sb.skipped++;
          toast('Skipped ' + (SB_NAMES[s.cat] || s.cat) + ' (' + fmtDur(s.end - s.start) + ')');
          return;
        }
        if (s.action === 'mute') inMute = s;
      }
    }
    if (inMute && !sb.muting) { sb.muting = { v, prev: v.muted }; v.muted = true; root.setAttribute('data-ytao-sbmute', '1'); toast('Muting ' + (SB_NAMES[inMute.cat] || inMute.cat)); }
    else if (!inMute && sb.muting) sbUnmute();
  }
  if (settings.sponsorBlock !== 'off') {
    let sbUrl;
    const sbSync = () => {
      if (location.href === sbUrl) return;
      sbUrl = location.href;
      const vid = currentVidUS();
      if (vid !== sb.vid) sbLoad(vid);
    };
    // You changed the sound yourself during a muted segment: leave it alone when the segment ends
    document.addEventListener('volumechange', (e) => { if (sb.muting && e.target === sb.muting.v && !e.target.muted) sb.muting.yours = true; }, true);
    // Audio mode plays through an <audio> element (golden rule 4): accept both, but only the player's own
    // element (inline feed previews also fire timeupdate)
    document.addEventListener('timeupdate', (e) => {
      const el = e.target;
      if (!el || (el.tagName !== 'VIDEO' && el.tagName !== 'AUDIO')) return;
      if (el.closest && el.closest('ytm-thumbnail-cover, .video-preview-shim, ytm-inline-playback-renderer')) return;
      sbSync();
      if (sb.err && sb.tries < 4 && Date.now() >= sb.retryAt) sbLoad(sb.vid);
      if (sb.segs.length && el === activeMedia()) sbCheck(el);
    }, true);
    document.addEventListener('yt-navigate-finish', () => setTimeout(sbSync, 200), true);
    for (const ev of ['loadedmetadata', 'playing', 'popstate']) window.addEventListener(ev, sbSync, true);
    // The player can stop emitting timeupdate before a navigation or an ad.
    document.addEventListener('ytao-ad-start', sbUnmute);
    new MutationObserver(sbSync).observe(root, { attributes: true, attributeFilter: ['data-ytao-navigation'] });
    sbSync();
  }

  // ---------------------------------------------------------------------------
  // Violentmonkey menu
  // ---------------------------------------------------------------------------
  const st = (b) => (b ? 'ON' : 'OFF');
  try {
    GM_registerMenuCommand('🎧 Audio-only: ' + st(settings.audioOnly) + ' (toggle)', () => toggle('audioOnly', true));
    GM_registerMenuCommand('🌙 Background play guard: ' + st(settings.bgPlay), () => toggle('bgPlay', true));
    GM_registerMenuCommand('⏯ Block "Continue watching?": ' + st(settings.noAutoPause), () => toggle('noAutoPause', true));
    GM_registerMenuCommand('🔒 Lock-screen buttons: ' + (settings.lockButtons === 'seek' ? '±10 s' : 'Next/Prev'), () => {
      saveSettings({ lockButtons: settings.lockButtons === 'seek' ? 'tracks' : 'seek' }); reloadKeepTime();
    });
    GM_registerMenuCommand('🎚 Audio quality: ' + AQ_LABEL[settings.audioQuality] + ' (tap to cycle)', () => cycle('audioQuality', AQ_ORDER));
    GM_registerMenuCommand('📺 Video quality (Video mode): ' + (settings.videoCap === 'auto' ? 'Auto' : settings.videoCap + 'p') + ' (tap to cycle)', () => cycle('videoCap', ['auto', '720', '480', '360']));
    GM_registerMenuCommand('🚫 Ad removal: ' + st(settings.adPrune), () => toggle('adPrune', true));
    GM_registerMenuCommand('⏭ Ad auto-skip: ' + st(settings.adSkip), () => toggle('adSkip', true));
    GM_registerMenuCommand('🧽 Hide feed ads: ' + st(settings.feedClean), () => toggle('feedClean', true));
    GM_registerMenuCommand('⏩ SponsorBlock: ' + SB_LABEL[settings.sponsorBlock] + ' (tap to cycle)', () => cycle('sponsorBlock', SB_ORDER));
    GM_registerMenuCommand('🙅 Hide Shorts everywhere: ' + st(settings.noShorts), () => toggle('noShorts', true));
    GM_registerMenuCommand('▦ Feed columns: ' + (settings.gridCols > 1 ? settings.gridCols : 'YouTube default') + ' (tap to cycle)', () => cycle('gridCols', [1, 2, 3, 4]));
    GM_registerMenuCommand('▦ Columns apply to: ' + (settings.gridScope === 'all' ? 'Everywhere' : 'Feeds only'), () => cycle('gridScope', ['feeds', 'all']));
    GM_registerMenuCommand('🧹 Declutter feeds (Playables, posts, news): ' + st(settings.declutter), () => toggle('declutter', true));
    GM_registerMenuCommand('📝 Always show full description: ' + st(settings.expandDesc), () => toggle('expandDesc', true));
    GM_registerMenuCommand('👑 Hide members-only videos: ' + st(settings.hideMembers), () => toggle('hideMembers', true));
    GM_registerMenuCommand('📅 Exact upload dates (DD/MM/YYYY): ' + st(settings.exactDates), () => toggle('exactDates', true));
    GM_registerMenuCommand('📏 Compact player in Audio mode: ' + st(settings.compactPlayer), () => toggle('compactPlayer', true));
    GM_registerMenuCommand('⚫ OLED black: ' + st(settings.oledBlack), () => toggle('oledBlack', true));
    GM_registerMenuCommand('▶️ Autoplay when a page opens: ' + st(!settings.noAutoplay), () => toggle('noAutoplay', true));
    GM_registerMenuCommand('🔒 Locked-playlist gap bridge (experimental): ' + st(settings.gapBridge), () => toggle('gapBridge', true));
    GM_registerMenuCommand('🔊 Auto-unmute muted autoplay: ' + st(settings.autoUnmute), () => toggle('autoUnmute', true));
    GM_registerMenuCommand('⏯ Audio controls bar: ' + st(settings.audioBar), () => toggle('audioBar', true));
    GM_registerMenuCommand('⏩ Skip buttons: ' + settings.skipSecs + ' s', () => {
      const o = [10, 15, 30]; saveSettings({ skipSecs: o[(o.indexOf(+settings.skipSecs) + 1) % o.length] });
      root.setAttribute('data-ytao-skip', String(settings.skipSecs)); toast('Skip buttons: ' + settings.skipSecs + ' s');
    });
    GM_registerMenuCommand('⚙️ Strict audio-only stream request: ' + st(settings.strict), () => toggle('strict', true));
    GM_registerMenuCommand('⚙️ 144p video clamp (fallback): ' + st(settings.clamp), () => toggle('clamp', true));
    GM_registerMenuCommand('⚙️ Force MSE / hide native HLS: ' + st(settings.forceMSE), () => toggle('forceMSE', true));
    GM_registerMenuCommand('👁 Floating button: ' + (settings.showButton ? 'shown' : 'hidden'), () => {
      toggle('showButton', false); refreshPill();
    });
    GM_registerMenuCommand('🩺 Show diagnostics', () => showDiag(true));
    GM_registerMenuCommand('↺ Reset button position', () => { GM_setValue(POS_KEY, null); placePill(); });
    GM_registerMenuCommand('🧹 Clear live-stream bypass list', () => { try { sessionStorage.removeItem('ytao-live-bypass'); } catch (e) { } reloadKeepTime(); });
  } catch (e) { console.warn('[ytao] menu registration failed', e); }

  // ---------------------------------------------------------------------------
  // Floating button + expandable control panel
  //   tap = open/close panel · long-press = details · drag = move
  // ---------------------------------------------------------------------------
  let pill, panel, diag, draft, tabs, body, foot, title, status, apply, details, close;
  let restoreFocus = null, detailsOnly = false;
  const TOOLBAR_GUARD = 96;

  function el(tag, cls, text) {
    const node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text != null) node.textContent = text;
    return node;
  }
  function glyph(name) {
    const paths = {
      audio: 'M3 11v2m4-6v10M12 3v18m5-14v10m4-6v2',
      sliders: 'M3 7h4m4 0h10M3 17h10m4 0h4M7 7a2 2 0 104 0 2 2 0 10-4 0m6 10a2 2 0 104 0 2 2 0 10-4 0',
      video: 'M3 5h18v14H3z M10 9l5 3-5 3z',
      close: 'M6 6l12 12M6 18L18 6',
      warn: 'M12 4L2 21h20L12 4zM12 10v4m0 3v.1',
      headphones: 'M3 16v-4a9 9 0 0118 0v4M3 13h4v7H5a2 2 0 01-2-2zM21 13h-4v7h2a2 2 0 002-2z',
    };
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg'), path = document.createElementNS(ns, 'path');
    svg.setAttribute('viewBox', '0 0 24 24'); svg.setAttribute('aria-hidden', 'true');
    path.setAttribute('d', paths[name]); svg.appendChild(path);
    return svg;
  }
  function control(cls, label, action) {
    const b = el('button', cls, label);
    b.type = 'button';
    b.addEventListener('click', action);
    return b;
  }

  function setPillPos(r, b) {
    r = Math.max(0, Math.min(r, innerWidth - 60));
    b = Math.max(TOOLBAR_GUARD, Math.min(b, innerHeight - 50));
    pill.dataset.r = r; pill.dataset.b = b;
    pill.style.right = 'min(calc(' + r + 'px + env(safe-area-inset-right, 0px)), 100vw - var(--pill-width, 108px) - env(safe-area-inset-left, 0px))';
    pill.style.bottom = 'min(calc(' + b + 'px + env(safe-area-inset-bottom, 0px)), 100vh - 52px - env(safe-area-inset-top, 0px))';
  }
  // Dock to the player during playback, unless the listener has chosen a floating position.
  function dockPill() {
    const top = attr('controls') === '1' && !pill.hasAttribute('data-moved') && document.querySelector('#ytao-bar .ytao-b-top');
    const parent = top || root;
    if (pill.parentNode !== parent) parent.appendChild(pill);
    pill.toggleAttribute('data-docked', !!top);
  }
  function placePill() {
    if (!pill) return;
    const pos = safeGet(POS_KEY, null);
    pill.toggleAttribute('data-moved', Number.isFinite(pos?.right) && Number.isFinite(pos?.bottom));
    dockPill();
    setPillPos(Number.isFinite(pos?.right) ? pos.right : 12, Number.isFinite(pos?.bottom) ? pos.bottom : 140);
    if (!panel.hidden) placePanel();
  }
  function pillLabel() {
    if (!pageOK()) return ['Blocked', 'warn'];
    if (!settings.audioOnly) return ['Video', 'video'];
    if (attr('bypass') === '1') return ['Live video', 'video'];
    if (attr('src') === 'hls' || attr('av') === 'video') return ['Video active', 'warn'];
    return ['Audio', attr('av') === 'audio' || attr('strip') === '1' ? 'ok' : 'loading'];
  }
  function onWatchPage() {
    return location.pathname === '/watch' || location.pathname.startsWith('/live/');
  }
  function statusLine() {
    const [mode, state] = pillLabel();
    if (state === 'warn') return pageOK() ? 'Video stream still active' : 'Player script blocked';
    const af = attr('afmt');
    if (state === 'loading' || attr('av') === 'loading') return mode + ' mode';
    return mode + (af ? ' · ' + af.replace(/^\d+ \((.*)\)$/, '$1') : ' mode');
  }

  const SB_HINT = {
    off: 'No requests to SponsorBlock.',
    sponsors: 'Skip paid sponsorships only.',
    recommended: 'Skip sponsors, self-promotion, reminders, intros, outros and non-music sections.',
    aggressive: 'Also skip previews, recaps and filler.',
  };
  const ROWS = {
    Player: [
      ['audioOnly', 'Mode', [[true, 'Audio'], [false, 'Video']]],
      ['audioQuality', 'Audio quality', [['auto', 'Auto'], ['high', 'High'], ['aac', 'AAC'], ['saver', 'Saver']]],
      ['videoCap', 'Video quality limit', [['auto', 'Auto'], ['720', '720p'], ['480', '480p'], ['360', '360p']]],
      ['skipSecs', 'Skip interval', [[10, '10 s'], [15, '15 s'], [30, '30 s']]],
      ['sponsorBlock', 'SponsorBlock', [['off', 'Off'], ['sponsors', 'Sponsors'], ['recommended', 'Most'], ['aggressive', 'All']]],
      ['noAutoplay', 'Autoplay on open', null, 'Start when you open a video.'],
    ],
    Background: [
      ['bgPlay', 'Background play', null, 'Keep playing when you leave Orion or lock the screen.'],
      ['lockButtons', 'Lock screen buttons', [['tracks', 'Previous / next'], ['seek', 'Back / forward 10 s']]],
      ['autoUnmute', 'Auto-unmute', null, 'Restore sound on muted starts or on your first tap.'],
      ['noAutoPause', 'Keep listening', null, 'Dismiss “Continue watching?” prompts.'],
      ['gapBridge', 'Bridge playlist gaps', null, 'Experimental. Play silence between tracks while locked. May increase battery use.'],
    ],
    Layout: [
      ['gridCols', 'Feed columns', [[1, 'Default'], [2, '2'], [3, '3'], [4, '4']]],
      ['gridScope', 'Use columns in', [['feeds', 'Feeds only'], ['all', 'All lists']]],
      ['compactPlayer', 'Compact audio player'],
      ['audioBar', 'Audio controls', null, 'Show the seek bar and skip buttons after playback starts.'],
      ['expandDesc', 'Full description'],
      ['exactDates', 'Exact upload dates', null, 'Look up dates for feed items on YouTube.'],
      ['oledBlack', 'Pure black in dark mode'],
    ],
  };
  const draftChanges = () => (draft ? Object.keys(draft).filter((k) => draft[k] !== settings[k]) : []);
  function needsReload() {
    return draftChanges().some((k) => k !== 'skipSecs');
  }
  function updateChoices() {
    for (const row of body.children) {
      const k = row.dataset.key;
      row.hidden = (k === 'videoCap' && draft.audioOnly) ||
        (k === 'skipSecs' && !(draft.audioOnly && draft.audioBar && draft.compactPlayer)) ||
        (k === 'lockButtons' && !draft.bgPlay) || (k === 'gridScope' && draft.gridCols === 1) ||
        (k === 'audioBar' && !draft.compactPlayer);
      for (const b of row.querySelectorAll('button')) {
        if (b.hasAttribute('role')) b.setAttribute('aria-checked', String(k === 'noAutoplay' ? !draft[k] : draft[k]));
        else b.setAttribute('aria-pressed', String(b.dataset.choice === String(draft[k])));
      }
      if (k === 'sponsorBlock') row.querySelector('.ytao-p-note').textContent = SB_HINT[draft[k]];
    }
    const reload = needsReload();
    foot.hidden = !reload && draft.skipSecs === settings.skipSecs;
    apply.textContent = reload ? 'Apply & reload' : 'Apply';
    apply.title = reload ? 'Reload at the current playback position' : 'Save without reloading';
  }
  function selectSection(name) {
    for (const tab of tabs.children) tab.setAttribute('aria-pressed', String(tab.textContent === name));
    body.textContent = '';
    for (const [key, label, options, hint] of ROWS[name]) {
      const row = el('div', 'ytao-p-row');
      row.dataset.key = key;
      const l = el('span', 'ytao-p-label', label);
      l.id = 'ytao-label-' + key;
      if (options) {
        const seg = el('div', 'ytao-p-seg');
        seg.setAttribute('role', 'group'); seg.setAttribute('aria-labelledby', l.id);
        for (const [value, text] of options) {
          const b = control('', text, () => { draft[key] = value; updateChoices(); });
          b.dataset.choice = value;
          if (key === 'audioOnly') b.prepend(glyph(value ? 'headphones' : 'video'));
          seg.appendChild(b);
        }
        row.append(l, seg);
        if (key === 'sponsorBlock') {
          const hint = el('div', 'ytao-p-note');
          hint.setAttribute('aria-live', 'polite');
          row.appendChild(hint);
        }
      } else {
        const b = control('ytao-switch', '', () => { draft[key] = !draft[key]; updateChoices(); });
        b.setAttribute('role', 'switch'); b.setAttribute('aria-labelledby', l.id);
        b.append(l, el('span', 'ytao-track'));
        if (hint) {
          const note = el('span', 'ytao-p-note', hint);
          note.id = 'ytao-note-' + key; b.setAttribute('aria-describedby', note.id);
          b.appendChild(note);
        }
        row.appendChild(b);
      }
      body.appendChild(row);
    }
    body.scrollTop = 0;
    updateChoices();
  }
  function commitDraft() {
    const reload = needsReload();
    try { saveSettings(Object.fromEntries(draftChanges().map((k) => [k, draft[k]]))); } catch (e) { status.textContent = 'Could not save settings'; return; }
    root.setAttribute('data-ytao-skip', String(settings.skipSecs));
    if (reload) {
      panel.classList.add('ytao-busy'); apply.textContent = 'Reloading…'; reloadKeepTime();
    } else closePanel();
  }
  function renderPanel() {
    const head = el('div', 'ytao-p-head');
    const caption = el('div', 'ytao-caption');
    title = el('div', 'ytao-p-title', 'Playback'); title.id = 'ytao-title'; title.tabIndex = -1;
    status = el('div', 'ytao-p-status');
    caption.append(title, status);
    details = control('ytao-p-link', 'Details', () => showDiag(detailsOnly || diag.hidden));
    close = control('ytao-p-close', '', closePanel);
    close.setAttribute('aria-label', 'Close'); close.appendChild(glyph('close'));
    head.append(glyph('audio'), caption, details, close);
    tabs = el('div', 'ytao-tabs');
    tabs.setAttribute('role', 'group'); tabs.setAttribute('aria-label', 'Settings sections');
    for (const name of Object.keys(ROWS)) tabs.appendChild(control('', name, () => selectSection(name)));
    body = el('div', 'ytao-p-body');
    foot = el('div', 'ytao-p-foot');
    apply = control('ytao-p-apply', 'Apply', commitDraft);
    foot.append(control('ytao-discard', 'Discard', () => {
      draft = { ...settings }; updateChoices(); tabs.querySelector('[aria-pressed="true"]').focus();
    }), apply);
    panel.append(el('div', 'ytao-p-grab'), head, tabs, body, foot, diag);
  }
  function showDiag(show) {
    if (!diag) return;
    if (panel.hidden && show) { openPanel(); detailsOnly = true; }
    diag.hidden = !show; tabs.hidden = body.hidden = show;
    title.textContent = show ? 'Details' : 'Playback';
    details.textContent = show ? (detailsOnly ? 'Refresh' : 'Back') : 'Details';
    if (!show) { updateChoices(); return; }
    foot.hidden = true;
    diag.textContent = '';
    const addGroup = (name, text, open) => {
      const group = el('details'); group.open = open;
      group.append(el('summary', '', name), el('div', 'ytao-report', '\n' + text + '\n'));
      diag.appendChild(group);
    };
    const lock = attr('lockdiag');
    if (lock) addGroup('Locked screen', lock, true);
    addGroup('Player & settings', diagText(), !lock);
    if (attr('evlog')) addGroup('Playback timeline · seconds', attr('evlog'), false);
    diag.scrollTop = 0;
  }
  function placePanel() {
    const vv = window.visualViewport;
    const top = vv ? vv.offsetTop : 0;
    const bottom = vv ? vv.offsetTop + vv.height : innerHeight;
    const inset = innerHeight - bottom;
    const guard = inset >= 40 ? inset : TOOLBAR_GUARD;
    panel.style.bottom = (guard + 10) + 'px';
    panel.style.maxHeight = 'calc(' + Math.max(120, innerHeight - guard - top - 20) + 'px - env(safe-area-inset-top, 0px))';
  }
  const ghost = { until: 0, x: 0, y: 0 };
  function openPanel() {
    restoreFocus = pill.hidden ? document.activeElement : pill;
    draft = { ...settings };
    detailsOnly = false;
    selectSection('Player');
    showDiag(false);
    status.textContent = statusLine();
    placePanel();
    panel.hidden = false;
    pill.setAttribute('aria-expanded', 'true');
    if (panel.showModal) panel.showModal();
    else panel.setAttribute('open', '');
    title.focus({ preventScroll: true });
  }
  function closePanel() {
    if (!panel || panel.hidden) return;
    if (panel.close) panel.close(); else panel.removeAttribute('open');
    panel.hidden = true; diag.hidden = true; draft = null;
    pill.setAttribute('aria-expanded', 'false');
    if (restoreFocus?.isConnected) restoreFocus.focus({ preventScroll: true });
  }
  function refreshPill() {
    if (!pill || attr('hidden') === '1') return;
    const show = settings.showButton && onWatchPage();
    if (pill.hidden === show) pill.hidden = !show;
    if (!show && !detailsOnly && !draftChanges().length) { closePanel(); return; }
    const [t, state] = pillLabel();
    dockPill();
    if (pill.dataset.state !== state || pill.textContent !== t) {
      pill.dataset.state = state;
      pill.replaceChildren(glyph(state === 'warn' ? 'warn' : state === 'video' ? 'video' : 'audio'), el('span', '', t), glyph('sliders'));
      pill.setAttribute('aria-label', t + ' · Playback settings');
    }
    if (!panel.hidden && status.textContent !== statusLine()) status.textContent = statusLine();
  }

  function buildUI() {
    if (pill || !document.body) return;
    pill = el('button'); pill.type = 'button'; pill.id = 'ytao-pill';
    pill.setAttribute('aria-haspopup', 'dialog'); pill.setAttribute('aria-controls', 'ytao-panel');
    pill.setAttribute('aria-label', 'Audio-only controls');
    pill.setAttribute('aria-expanded', 'false');
    panel = el('dialog'); panel.id = 'ytao-panel'; panel.hidden = true; panel.dir = 'ltr';
    panel.setAttribute('aria-labelledby', 'ytao-title');
    panel.addEventListener('cancel', (e) => { e.preventDefault(); if (!diag.hidden && !detailsOnly) showDiag(false); else closePanel(); });
    panel.addEventListener('click', (e) => {
      if (e.target !== panel) return;
      const r = panel.getBoundingClientRect();
      if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) closePanel();
    });
    diag = el('div'); diag.id = 'ytao-diag'; diag.hidden = true;
    renderPanel();
    for (const t of ['click', 'touchstart', 'touchend', 'pointerdown', 'pointerup']) {
      panel.addEventListener(t, (e) => e.stopPropagation()); // keep taps away from YouTube underneath
    }
    root.appendChild(panel);
    root.appendChild(pill);
    // swipe the sheet down to dismiss (grab bar / header area)
    let swY = null;
    panel.addEventListener('pointerdown', (e) => {
      const t = e.target;
      if (!t || !(t.closest('.ytao-p-head') || t.closest('.ytao-p-grab')) || t.closest('button')) return;
      swY = e.clientY;
      panel.style.transition = 'none';
      try { panel.setPointerCapture(e.pointerId); } catch (err) { }
    });
    panel.addEventListener('pointermove', (e) => {
      if (swY === null) return;
      const dy = Math.max(0, e.clientY - swY);
      panel.style.transform = 'translateY(' + dy + 'px)';
    });
    const swEnd = (e) => {
      if (swY === null) return;
      const dy = e.clientY - swY;
      swY = null;
      panel.style.transition = '';
      panel.style.transform = '';
      if (e.type === 'pointerup' && dy > 70) closePanel();
    };
    panel.addEventListener('pointerup', swEnd);
    // The tap that opens the panel is followed by its own click at the same spot, which would hit whatever row now
    // sits under the pill (e.g. Details). Swallow only that one.
    panel.addEventListener('click', (e) => {
      if (e.isTrusted && Date.now() < ghost.until && Math.abs(e.clientX - ghost.x) < 24 && Math.abs(e.clientY - ghost.y) < 24) {
        ghost.until = 0; e.stopPropagation(); e.preventDefault();
      }
    }, true);
    panel.addEventListener('pointercancel', swEnd);
    placePill();
    refreshPill();

    let sx = 0, sy = 0, sr = 0, sbm = 0, dragging = false, down = false, lpTimer = 0, longPressed = false;
    pill.addEventListener('pointerdown', (e) => {
      down = true; dragging = false; longPressed = false;
      sx = e.clientX; sy = e.clientY;
      sr = +pill.dataset.r; sbm = +pill.dataset.b;
      try { pill.setPointerCapture(e.pointerId); } catch (err) { }
      clearTimeout(lpTimer);
      lpTimer = setTimeout(() => { if (down && !dragging) { longPressed = true; showDiag(diag.hidden); } }, 600);
      e.preventDefault(); e.stopPropagation();
    });
    pill.addEventListener('pointermove', (e) => {
      if (!down || pill.hasAttribute('data-docked')) return;
      const dx = e.clientX - sx, dy = e.clientY - sy;
      if (!dragging && Math.hypot(dx, dy) > 8) { dragging = true; clearTimeout(lpTimer); }
      if (dragging) {
        setPillPos(Math.min(sr - dx, innerWidth - pill.offsetWidth), Math.min(sbm - dy, innerHeight - pill.offsetHeight));
        if (!panel.hidden) placePanel();
      }
      e.preventDefault(); e.stopPropagation();
    });
    const end = (e) => {
      if (!down) return;
      down = false; clearTimeout(lpTimer);
      if (dragging) { pill.setAttribute('data-moved', ''); GM_setValue(POS_KEY, { right: +pill.dataset.r, bottom: +pill.dataset.b }); }
      else if (!longPressed && e.type === 'pointerup') {
        if (panel.hidden) { Object.assign(ghost, { until: Date.now() + 600, x: e.clientX, y: e.clientY }); openPanel(); } else closePanel();
      }
      e.preventDefault(); e.stopPropagation();
    };
    pill.addEventListener('pointerup', end);
    pill.addEventListener('pointercancel', end);
    pill.addEventListener('click', (e) => {
      if (!e.detail && panel.hidden) openPanel();
      longPressed = dragging = false;
    });
    for (const t of ['click', 'touchstart', 'touchend']) pill.addEventListener(t, (e) => e.stopPropagation());
    // Outside-tap fallback on engines without modal dialogs.
    document.addEventListener('pointerdown', (e) => {
      if (panel.hidden) return;
      const t = e.target;
      if (t && (panel.contains(t) || pill.contains(t) || diag.contains(t))) return;
      closePanel();
    }, true);
    // A playlist can move on by itself: keep the panel open while it holds choices you have not applied
    document.addEventListener('yt-navigate-finish', () => { if (!draftChanges().length) closePanel(); }, true);

    const refresh = new MutationObserver(refreshPill);
    refresh.observe(root, { attributes: true, attributeFilter: ['av', 'src', 'strip', 'bypass', 'afmt', 'hidden', 'controls'].map((k) => 'data-ytao-' + k) });
    for (const ev of ['yt-navigate-finish', 'popstate', 'pageshow']) window.addEventListener(ev, refreshPill, true);
    if (window.ResizeObserver) new ResizeObserver(() => {
      if (!pill.hidden && !pill.hasAttribute('data-docked')) pill.style.setProperty('--pill-width', pill.offsetWidth + 'px');
    }).observe(pill);
    document.addEventListener('loadedmetadata', () => setTimeout(refreshPill, 50), true);
    let pillQ = false;
    addEventListener('resize', () => { if (pillQ) return; pillQ = true; requestAnimationFrame(() => { pillQ = false; placePill(); }); });
    if (window.visualViewport) {
      // the browser toolbar sliding in/out changes the visible area without a window resize
      let vvq = false;
      window.visualViewport.addEventListener('resize', () => {
        if (vvq || !panel || panel.hidden) return; vvq = true;
        requestAnimationFrame(() => { vvq = false; placePanel(); });
      });
    }
  }

  if (document.body) buildUI();
  else document.addEventListener('DOMContentLoaded', buildUI, { once: true });
})();
