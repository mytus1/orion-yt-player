// Regressions found by the 1.8.2 end-to-end review.
//   node harness9.js <script.user.js> media | intent | bridge-next | dialog | ads | lock-log | lock-verdict | lock-work
//                                     | live | formats | feeds | tracks | text | sponsor | settings | failure
const fs = require('fs');
const nodeCrypto = require('crypto');
const { JSDOM, VirtualConsole } = require('jsdom');
const SRC = fs.readFileSync(process.argv[2], 'utf8');
const MODE = process.argv[3];
let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log('  PASS', m); } else { fail++; console.log('  FAIL', m); } };
const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));
async function until(check, ms = 4000) { for (const end = Date.now() + ms; Date.now() < end; await tick(20)) if (check()) return true; return !!check(); }

// Media elements here keep real state: play() and pause() change `paused` and fire events, as a browser does.
function setup(url, { settings = {}, body, session, locked = false, before, segments } = {}) {
  const vc = new VirtualConsole(), logs = [];
  vc.on('jsdomError', (e) => logs.push('JSDOMERR ' + e.message));
  for (const t of ['log', 'warn']) vc.on(t, (...a) => logs.push(a.join(' ')));
  const w = new JSDOM(`<!doctype html><html><head><title>Song - YouTube</title></head><body>${body || PLAYER('<audio class="html5-main-video" id="a" src="blob:a"></audio>')}</body></html>`,
    { url, runScripts: 'dangerously', pretendToBeVisual: true, virtualConsole: vc }).window;
  if (!w.crypto || !w.crypto.subtle) Object.defineProperty(w, 'crypto', { value: nodeCrypto.webcrypto, configurable: true });
  w.TextEncoder = w.TextEncoder || TextEncoder;
  w.__locked = locked; w.__clock = 0; w.__raf = new Map(); w.__requests = [];
  Object.defineProperty(w.Document.prototype, 'hidden', { configurable: true, get() { return w.__locked; } });
  const realNow = w.Date.now.bind(w.Date); w.Date.now = () => realNow() + w.__clock;
  let frame = 0;
  w.requestAnimationFrame = (cb) => { w.__raf.set(++frame, cb); return frame; };
  w.cancelAnimationFrame = (id) => { w.__raf.delete(id); };
  w.eval(`{ const P = HTMLMediaElement.prototype, fire = (el, t) => el.dispatchEvent(new Event(t));
    for (const [k, initial] of [['paused', true], ['ended', false], ['currentTime', 0], ['duration', NaN], ['readyState', 4], ['error', null]])
      Object.defineProperty(P, k, { configurable: true, get() { return '__' + k in this ? this['__' + k] : initial; }, set(v) { this['__' + k] = v; } });
    P.canPlayType = () => 'maybe';
    P.pause = function () { this.__pauses = (this.__pauses || 0) + 1; if (!this.paused) { this.__paused = true; fire(this, 'pause'); } };
    P.play = function () { this.__plays = (this.__plays || 0) + 1;
      if (window.__refuse) return Promise.reject(Object.assign(new Error('x'), { name: 'NotAllowedError' }));
      this.__ended = false; this.__paused = false; fire(this, 'play'); fire(this, 'playing'); return Promise.resolve(); }; }
    window.ManagedMediaSource = class extends EventTarget { addSourceBuffer(t) { const s = new EventTarget(); s.t = t; s.buffered = { length: 0 }; return s; } removeSourceBuffer() {} static isTypeSupported() { return true; } };
    class MediaSession { constructor() { this.h = {}; this.metadata = null; } setActionHandler(a, f) { this.h[a] = f; } setPositionState(s) { this.pos = s; } }
    window.MediaSession = MediaSession; Object.defineProperty(navigator, 'mediaSession', { value: new MediaSession() });
    window.MediaMetadata = class { constructor(o) { Object.assign(this, o); } };
    URL.createObjectURL = () => 'blob:bridge';
    window.IntersectionObserver = class { constructor(cb) { this.cb = cb; } observe(el) { setTimeout(() => this.cb([{ target: el, isIntersecting: true }]), 0); } unobserve() {} };`);
  const store = { settings };
  Object.assign(w, {
    GM_getValue: (k, d) => (k in store ? store[k] : d), GM_setValue: (k, v) => { store[k] = v; },
    GM_registerMenuCommand: (label, run) => { (w.__menu = w.__menu || []).push({ label, run }); },
    GM_addStyle: (css) => { const s = w.document.createElement('style'); s.textContent = css; w.document.documentElement.appendChild(s); return s; },
    GM_addElement: (t, a) => { const e = w.document.createElement(t); Object.assign(e, a); w.document.documentElement.appendChild(e); return e; },
    GM_info: { injectInto: 'page', script: { version: 't' } },
    GM_xmlhttpRequest: (o) => { w.__requests.push(o.url); setTimeout(() => { const r = segments && segments(); if (r === 'fail') o.ontimeout(); else o.onload({ status: r ? 200 : 404, responseText: r ? JSON.stringify(r) : '' }); }, 1); },
  });
  w.unsafeWindow = w;
  for (const [k, v] of Object.entries(session || {})) w.sessionStorage.setItem(k, v);
  if (before) before(w);
  w.eval(SRC);
  const d = w.document, $ = (s) => d.querySelector(s), p = $('#movie_player');
  return { w, d, $, p, store, logs, attr: (k) => d.documentElement.getAttribute('data-ytao-' + k) || '',
    reloads: () => logs.filter((l) => /navigation/i.test(l)).length,
    lock: (on) => { w.__locked = on; d.dispatchEvent(new w.Event('visibilitychange')); },
    fire: (el, t) => el.dispatchEvent(new w.Event(t)),
    end: (el) => { el.paused = true; el.ended = true; el.dispatchEvent(new w.Event('ended')); },
    // iOS or YouTube pausing the element without calling pause()
    systemPause: (el) => { el.paused = true; el.dispatchEvent(new w.Event('pause')); },
    button: (a) => w.navigator.mediaSession.h[a]({ action: a }) };
}
const PLAYER = (media) => `<div id="player-container-id"><div id="movie_player" class="html5-video-player">${media}</div></div>`;
const WATCH = 'https://m.youtube.com/watch?v=track000001&list=PLx';
const details = (over) => ({ videoDetails: { videoId: 'track000001', lengthSeconds: '200', shortDescription: '', ...over } });
const video = (itag, width, height) => ({ itag, mimeType: 'video/mp4; codecs="avc1"', width, height });
const CFG = `var ytcfg = { d() { return ytcfg.data_ || (ytcfg.data_ = {}); }, set(o) { Object.assign(ytcfg.d(), o); } }; ytcfg.set({ PLAYER_CONFIG: {} });`;

const MODES = {
  // An older <video> keeps its source while an <audio> plays. When the audio stops, its events must still count.
  async media() {
    for (const swapped of [false, true]) {
      const name = swapped ? 'swapped from video: ' : 'stale video: ';
      const s = setup(WATCH, { body: PLAYER('<video class="html5-main-video" id="v" src="blob:old"></video>') + '<audio id="a" class="html5-main-video" src="blob:a"></audio>' });
      const a = s.$('#a'), v = s.$('#v');
      s.p.pauseVideo = () => a.pause(); s.p.playVideo = () => { a.play().catch(() => {}); };
      s.button('play'); a.pause();
      if (swapped) { v.play(); v.pause(); }
      a.play();
      s.w.__clock += 5000; s.lock(true);
      s.systemPause(a); await tick(480);
      ok(!a.paused && s.attr('resumes') === '1', name + 'a system pause right after locking is resumed');
      a.__pauses = 0; a.pause();
      ok(!a.paused && s.attr('blocked') === '1', name + 'YouTube cannot pause it in the background');
      s.button('pause');
      ok(a.paused && s.w.navigator.mediaSession.playbackState === 'paused', name + 'your pause sticks and the lock screen shows it');
      delete s.p.playVideo; const before = v.__plays || 0; s.button('play');
      ok(!a.paused && (v.__plays || 0) === before, name + 'Play continues the audio, not the old video');
      s.end(a); s.fire(a, 'emptied'); a.ended = false; s.fire(a, 'loadstart');
      s.w.__refuse = true; a.play().catch(() => {}); await tick(10);
      s.lock(false);
      const t = s.attr('lockdiag');
      ok(/^Last lock: track ended .* did NOT start until unlock/.test(t) && /ended t=/.test(t) && /loadstart t=/.test(t) && /play\(\) rejected: NotAllowedError/.test(t), name + 'a stall is reported in full');
      ok(v.paused && !(v.__plays > (swapped ? 1 : 0)), name + 'the old video is never started');
    }
    // Next: YouTube pauses the audio but keeps its source, and loads the next track in the player's video element
    let n = setup(WATCH, { body: PLAYER('<video class="html5-main-video" id="v"></video>') + '<audio id="a" class="html5-main-video" src="blob:a"></audio>' });
    let na = n.$('#a'), nv = n.$('#v');
    na.play(); na.pause(); nv.src = 'blob:n'; n.fire(nv, 'loadstart'); na.__plays = 0; n.button('play');
    ok(!nv.paused && na.paused && !na.__plays, 'Play after Next starts the new track, not the previous one');
    nv.pause(); n.fire(na, 'loadstart'); na.play(); na.pause(); nv.__plays = 0; n.button('play');
    ok(!na.paused && !nv.__plays, 'and a pause later stays on whichever played last');
    // desktop: a hover preview outside the player plays, then keeps its source
    n = setup('https://www.youtube.com/watch?v=track000001', { body: PLAYER('<video class="html5-main-video" id="a" src="blob:a"></video>') + '<div id="inline"><video class="html5-main-video" id="p" src="blob:p"></video></div>' });
    na = n.$('#a'); nv = n.$('#p'); n.p.pauseVideo = () => na.pause(); n.button('play'); nv.play(); nv.pause(); n.button('pause');
    ok(na.paused && n.w.navigator.mediaSession.playbackState === 'paused', 'a hover preview does not hide your pause');
    nv.play(); nv.pause(); n.fire(nv, 'loadstart'); nv.__plays = 0;
    ok(n.w.navigator.mediaSession.playbackState === 'paused', 'nor does one that plays after it');
    n.button('play'); ok(!na.paused && !nv.__plays, 'nor does Play start the preview');
    // an ad in its own element, whose source stays after it ends
    n = setup(WATCH, { settings: { adSkip: false }, body: PLAYER('<video class="html5-main-video" id="a" src="blob:a"></video><video class="html5-main-video" id="ad"></video>') });
    na = n.$('#a'); nv = n.$('#ad'); na.play(); na.pause(); n.p.classList.add('ad-showing'); nv.src = 'blob:ad'; n.fire(nv, 'loadstart'); nv.play(); n.end(nv); n.p.classList.remove('ad-showing'); await tick(10);
    nv.__plays = 0; n.button('play'); ok(!na.paused && !nv.__plays, 'Play after an ad resumes your video, not the ad');
    const s = setup(WATCH, { body: '<ytm-inline-playback-renderer><video class="html5-main-video" id="preview" src="blob:p"></video></ytm-inline-playback-renderer>' + PLAYER('<audio id="a" src="blob:a"></audio>') });
    s.button('play'); s.$('#a').play(); s.$('#preview').play();
    s.$('#preview').currentTime = 5; s.$('#a').currentTime = 42;
    s.w.__clock += 2000; s.$('#a').duration = 100; s.fire(s.$('#a'), 'timeupdate');
    ok((s.w.navigator.mediaSession.pos || {}).position === 42 && !s.$('#preview').hasAttribute('data-ytao-played'), 'a playing feed preview is never taken for the player');
  },

  async intent() {
    const s = setup(WATCH), a = s.$('#a');
    s.p.playVideo = () => a.play(); s.p.pauseVideo = () => a.pause();
    s.button('play'); s.w.__clock += 500; s.lock(true);
    s.systemPause(a); await tick(480);
    ok(!a.paused, 'play, lock at once: a system pause is still undone');
    s.lock(false); s.w.__clock += 5000; s.lock(true);
    s.button('pause'); await tick(480);
    ok(a.paused, 'a deliberate pause right after locking sticks');
  },

  async 'bridge-next'() {
    const s = setup(WATCH, { settings: { gapBridge: true } }), a = s.$('#a');
    s.p.playVideo = () => a.play(); s.p.pauseVideo = () => a.pause();
    s.p.nextVideo = () => { a.pause(); s.fire(a, 'emptied'); s.fire(a, 'loadstart'); };
    s.button('play'); await tick(20); s.w.__clock += 5000; s.lock(true); await tick(20);
    ok(/ON now/.test(s.attr('bridge')), 'bridge on while locked');
    s.button('nexttrack'); await tick(20);
    ok(a.paused && /ON now/.test(s.attr('bridge')), 'Next: YouTube pausing the old track leaves the bridge on');
    s.button('play'); s.button('pause'); await tick(20);
    ok(/last stop: you paused/.test(s.attr('bridge')), 'your pause still stops it');
  },

  async dialog() {
    const body = (attrs) => PLAYER('<audio id="a" src="blob:a"></audio>') + `<tp-yt-paper-dialog ${attrs}><yt-confirm-dialog-renderer>Video paused. Continue watching?<button id="yes">Yes</button></yt-confirm-dialog-renderer></tp-yt-paper-dialog>`;
    for (const [attrs, want] of [['style="display:none"', 0], ['aria-hidden="true"', 0], ['', 1]]) {
      const s = setup('https://www.youtube.com/watch?v=track000001', { body: body(attrs), settings: { noAutoplay: false } });
      let clicks = 0; s.$('#yes').addEventListener('click', () => { clicks++; s.$('tp-yt-paper-dialog').remove(); });
      s.$('#a').play(); s.w.__clock += 5000; s.$('#a').pause();
      await until(() => clicks, want ? 6000 : 1700);
      ok(clicks === want && s.$('#a').paused === !want, want ? 'an open dialog is confirmed' : 'a closed dialog (' + attrs + ') cannot undo your pause');
    }
  },

  async ads() {
    const ad = (s, on) => { s.p.classList.toggle('ad-showing', on); };
    for (const was of [false, true]) {
      const s = setup(WATCH, { body: PLAYER('<audio id="a" src="blob:a"></audio><button class="ytp-skip-ad-button"></button>') }), a = s.$('#a');
      let skips = 0; s.$('button').addEventListener('click', () => skips++);
      s.p.getPlayerResponse = () => details();
      a.play(); a.muted = was;
      a.duration = 15; ad(s, true); s.fire(a, 'loadedmetadata');
      ok(s.attr('ad') === '1' && a.muted && a.currentTime === 15 && skips > 0, 'ad muted, skipped and its Skip button pressed');
      a.duration = 200.4; a.currentTime = 0; s.fire(a, 'loadedmetadata');
      ok(a.currentTime === 0, 'the ad class outlasting the ad does not skip your track');
      ad(s, false); await tick(10);
      ok(s.attr('ad') === '0' && a.muted === was, 'after the ad: ' + (was ? 'your mute is kept' : 'sound is back'));
    }
    const s = setup(WATCH), a = s.$('#a');
    s.p.getPlayerResponse = () => details(); s.p.playVideo = () => a.play(); let unmuted = 0; s.p.unMute = () => unmuted++;
    a.muted = true; a.duration = 15; ad(s, true); s.fire(a, 'loadedmetadata');
    s.button('play'); ok(a.muted, 'pressing play during an ad does not unmute the ad');
    ad(s, false); await tick(10);
    ok(!a.muted && unmuted === 1, 'but the video has sound afterwards');
  },

  async 'lock-log'() {
    let s = setup(WATCH), a = s.$('#a');
    s.button('play'); a.play(); s.lock(true); s.end(a);
    const saved = { 'ytao-lockdiag': s.w.sessionStorage.getItem('ytao-lockdiag') };
    s = setup(WATCH, { session: saved });
    ok(/^Last lock: track ended .* did NOT start before the page reloaded/.test(s.attr('lockdiag')) && /ended t=/.test(s.attr('lockdiag')) && /page loaded again/.test(s.attr('lockdiag')), 'the timeline and a pending stall survive a reload');
    s = setup(WATCH); a = s.$('#a'); s.button('play'); s.lock(true); s.end(a); s.lock(false);
    s = setup(WATCH, { session: { 'ytao-lockdiag': s.w.sessionStorage.getItem('ytao-lockdiag') } });
    ok(/did NOT start until unlock/.test(s.attr('lockdiag').split('\n')[0]), 'a reload after unlocking keeps the verdict');
    s = setup(WATCH, { session: { 'ytao-lockdiag': '{"log":"x"' } });
    ok(s.attr('lockdiag') === '' && s.attr('ok') === '1', 'a damaged saved timeline is ignored');
    s = setup(WATCH, { locked: true }); a = s.$('#a');
    s.button('play'); s.end(a); s.lock(false);
    ok(/page loaded while locked/.test(s.attr('lockdiag')) && /^Last lock: track ended/.test(s.attr('lockdiag')), 'a page loaded while locked is logged');
    s = setup(WATCH); a = s.$('#a'); s.button('play'); s.lock(true);
    for (let i = 0; i < 20; i++) { s.fire(a, 'waiting'); s.fire(a, 'stalled'); }
    ok(/ locked \| playing/.test(s.attr('lockdiag')), 'the opening line survives a long timeline');
    const ids = [1, 2, 3].map(() => s.w.requestAnimationFrame(() => {}));
    s.w.cancelAnimationFrame(ids[0]); const run = s.w.__raf.get(ids[1]); s.w.__raf.delete(ids[1]); run(1);
    s.lock(false);
    ok(/ 1 frame jobs were waiting/.test(s.attr('lockdiag')), 'cancelled and finished frame jobs are not counted');
  },

  async 'lock-verdict'() {
    const run = (act) => { const s = setup(WATCH), a = s.$('#a'); s.p.playVideo = () => a.play(); s.p.nextVideo = () => {}; s.button('play'); s.w.__clock += 5000; s.lock(true); act(s, a); s.lock(false); return s.attr('lockdiag').split('\n')[0]; };
    let t = run((s, a) => { s.end(a); s.w.__clock += 45000; s.button('play'); });
    ok(/started while locked, but only when you pressed Play, 45\.\d s after the previous ended/.test(t), 'your own Play is not reported as an automatic start -> ' + t);
    t = run((s) => { s.button('nexttrack'); });
    ok(/^Last lock: you pressed Next .*next track did NOT start until unlock/.test(t), 'a stall after Next gets a verdict -> ' + t);
    t = run((s, a) => { s.button('nexttrack'); s.w.__clock += 2000; a.play(); });
    ok(/started while locked, 2\.\d s after you pressed Next/.test(t), 'a start after Next -> ' + t);
    t = run((s, a) => { s.end(a); a.muted = true; a.play(); });
    ok(/\(MUTED\)$/.test(t), 'a silent start says so -> ' + t);
    t = run((s, a) => { s.p.getPlaylist = () => ['x', 'y']; s.p.getPlaylistIndex = () => 1; s.end(a); });
    ok(/^Last lock: the last track of the playlist ended/.test(t) && !/NOT/.test(t) && /if the playlist repeats/.test(t), 'the end of the playlist is not a stall -> ' + t);
  },

  // What must keep working while the phone is locked
  async 'lock-work'() {
    const s = setup(WATCH), a = s.$('#a'), ms = s.w.navigator.mediaSession;
    let quality = '', previous = 0; const seeks = [];
    Object.assign(s.p, { getVideoData: () => ({ video_id: s.w.location.search.slice(3, 14), title: 'Second', author: 'B' }), setPlaybackQualityRange: (q) => { quality = q; },
      getCurrentTime: () => a.currentTime, seekTo: (t) => { seeks.push(t); a.currentTime = t; }, previousVideo: () => previous++, playVideo: () => a.play() });
    s.button('play'); s.lock(true);
    s.w.history.pushState({}, '', '/watch?v=track000002'); quality = '';
    const dlg = s.d.createElement('div'); dlg.setAttribute('role', 'dialog'); dlg.innerHTML = 'Still watching?<button>Yes</button>';
    let yes = 0; dlg.querySelector('button').addEventListener('click', () => { yes++; dlg.remove(); }); s.d.body.append(dlg);
    ok(await until(() => ms.metadata && ms.metadata.title === 'Second' && /track000002/.test(ms.metadata.artwork[0].src)), 'locked: title and artwork follow the track');
    ok(await until(() => quality === 'tiny'), 'locked: smallest stream requested for the next track');
    ok(await until(() => yes === 1, 6000), 'locked: "Still watching?" is confirmed');
    a.duration = 200; a.currentTime = 42; s.w.__clock += 2000; s.fire(a, 'timeupdate');
    ok(ms.pos && ms.pos.position === 42 && ms.pos.duration === 200, 'lock-screen position updated');
    s.button('previoustrack'); ok(seeks.join() === '0' && !previous, 'Previous restarts a track that is under way');
    s.button('previoustrack'); ok(previous === 1, 'Previous at the start goes back a track');
    const k = setup(WATCH, { settings: { lockButtons: 'seek' } }), h = k.w.navigator.mediaSession.h;
    ok(typeof h.seekforward === 'function' && !h.nexttrack, '±10 s lock-screen buttons replace Next/Previous');
  },

  async live() {
    const LIVE = 'https://m.youtube.com/watch?v=live0000001', bypass = { 'ytao-live-bypass': '["live0000001"]' };
    const real = (s) => !new s.w.ManagedMediaSource().addSourceBuffer('video/mp4; codecs="avc1"').__ytaoFake;
    const strict = (s) => s.w.ytcfg.d().PLAYER_CONFIG.deviceIsAudioOnly === true;
    const respond = (s, id, more) => s.w.eval('var ytInitialPlayerResponse = ' + JSON.stringify({ videoDetails: { videoId: id, ...more }, streamingData: { adaptiveFormats: [video(137, 1920, 1080), video(160, 256, 144)] } }));
    const start = (url, o) => { const s = setup(url, o); s.w.eval(CFG); return s; };
    let s = start(LIVE); respond(s, 'live0000001', { isLive: true });
    ok(s.reloads() === 1 && /live0000001/.test(s.w.sessionStorage.getItem('ytao-live-bypass')), 'a live stream reloads as normal video');
    s = start(LIVE, { session: bypass }); respond(s, 'live0000001', { isLive: true }); s.p.getVideoData = () => ({ video_id: 'live0000001', isLive: true }); await tick(1700);
    ok(s.reloads() === 0 && real(s) && !strict(s), 'the reloaded page plays the picture and does not reload again');
    s = start(WATCH, { session: bypass });
    s.w.history.pushState({}, '', '/watch?v=live0000001'); s.p.getVideoData = () => ({ video_id: 'live0000001', isLive: true });
    ok(await until(() => s.reloads() > 0), 'returning to a known live stream from an audio-only page reloads');
    s = start('https://m.youtube.com/live/live0000001'); respond(s, 'live0000001', { isLive: true }); await tick(1700);
    ok(s.reloads() === 0 && real(s) && !strict(s), '/live/ link to a live stream plays without a reload');
    s = start('https://m.youtube.com/live/live0000001');
    ok(real(s), '/live/ link: picture kept while it is not known whether the stream has ended');
    respond(s, 'live0000001', { isLiveContent: true });
    ok(!real(s) && s.w.ytInitialPlayerResponse.streamingData.adaptiveFormats.length === 1, '/live/ link to an ended stream is audio-only');
    s = start('https://www.youtube.com/@channel/live'); respond(s, 'live0000001', { isLive: true });
    ok(real(s) && !strict(s), "a channel's /live page keeps its picture");
  },

  async formats() {
    const audio = (itag, bitrate, id) => ({ itag, mimeType: 'audio/mp4; codecs="mp4a"', bitrate, audioTrack: { id } });
    const s = setup(WATCH, { settings: { audioQuality: 'saver' } });
    const parse = (list) => s.w.JSON.parse(JSON.stringify({ videoDetails: { videoId: 'track000001' }, streamingData: { adaptiveFormats: list } })).streamingData.adaptiveFormats.map((f) => f.itag + (f.audioTrack ? f.audioTrack.id : '')).join();
    ok(parse([audio(140, 130000, 'en'), audio(251, 140000, 'en'), audio(139, 48000, 'fr'), audio(140, 130000, 'fr')]) === '140en,139fr', 'data saver keeps every language');
    const MMS = s.w.ManagedMediaSource, can = (w, h) => MMS.isTypeSupported(`video/mp4; codecs="avc1"; width=${w}; height=${h}`);
    ok(parse([video(137, 1920, 1080), video(134, 640, 360)]) === '134' && can(640, 360) && !can(1920, 1080), 'no 144p version: the smallest one stays playable');
    parse([video(134, 640, 360), video(160, 256, 144)]); ok(!can(640, 360), 'otherwise 144p is the limit');
    ok(!new MMS().addSourceBuffer('video/mp4; codecs="avc1.42E01E, mp4a.40.2"').__ytaoFake, 'a buffer that carries sound stays real');
    const sb = new MMS().addSourceBuffer('video/mp4; codecs="avc1"'), seen = [];
    for (const t of ['updatestart', 'update', 'updateend', 'abort']) sb.addEventListener(t, () => seen.push(t + ':' + sb.updating));
    sb.appendBuffer(new Uint8Array(4)); sb.abort(); sb.appendBuffer(new Uint8Array(4)); await tick(5);
    ok(seen.join() === 'updatestart:true,updatestart:true,update:false,updateend:false', 'abort cancels the append it interrupted');
    seen.length = 0; sb.appendBuffer(new Uint8Array(4)); sb.abort(); await tick(5);
    ok(seen.join() === 'updatestart:true,abort:false,updateend:false', 'abort reports back');
  },

  async feeds() {
    const s = setup('https://m.youtube.com/'), parse = (o) => JSON.stringify(s.w.JSON.parse(JSON.stringify(o)));
    const v = (id, title, more) => ({ videoWithContextRenderer: { videoId: id, headline: { runs: [{ text: title }] }, ...more } });
    const shelf = (title, ...items) => ({ contents: [{ shelfRenderer: { title: { runs: [{ text: title }] }, content: { verticalListRenderer: { items } } } }] });
    ok(/pub/.test(parse({ contents: [v('pub', 'Members Only')] })), 'a public video called "Members Only" stays');
    for (const t of ['Breaking news', 'Members only videos']) {
      ok(/one/.test(parse(shelf('For you', v('one', 'Hi'), v('two', t)))), `a video called "${t}" does not remove its shelf`);
      ok(!/one/.test(parse(shelf(t, v('one', 'Hi')))), `the "${t}" shelf itself is removed`);
    }
    const short = v('short', 'x', { navigationEndpoint: { reelWatchEndpoint: {} } });
    const mixed = parse(shelf('Results', { compactChannelRenderer: { channelId: 'C' } }, { compactPlaylistRenderer: { playlistId: 'P' } }, short));
    ok(/"C"/.test(mixed) && /"P"/.test(mixed) && !/short"/.test(mixed), 'channels and playlists stay when a Short is removed beside them');
    ok(!/shelfRenderer/.test(parse(shelf('Results', short))), 'a shelf of only Shorts still goes');
    const link = (href) => { const a = s.d.createElement('a'); a.href = href; s.d.body.append(a); const e = new s.w.MouseEvent('click', { bubbles: true, cancelable: true }); a.addEventListener('click', (x) => x.preventDefault()); let stopped = true; s.d.body.addEventListener('click', () => { stopped = false; }, { once: true }); a.dispatchEvent(e); return stopped; };
    ok(!link('https://shop.example/shorts/mens-running') && !link('https://shop.example/?u=youtube.com/shorts/abcdefghijk'), "another site's /shorts/ link is left alone");
    ok(link('/shorts/abcdefghijk') && link('https://youtube.com/shorts/abcdefghijk?feature=share'), 'YouTube Shorts links are redirected');
  },

  async tracks() {
    const bar = async (desc, length, settings) => {
      const s = setup(WATCH, { settings }), a = s.$('#a'); let next = 0, t = 1; const seeks = [];
      s.$('#player-container-id').getBoundingClientRect = () => ({ top: 0, left: 0, width: 400, height: 144, bottom: 144 });
      Object.assign(s.p, { getPlayerResponse: () => details({ lengthSeconds: String(length), shortDescription: desc }), getDuration: () => length, getCurrentTime: () => t, seekTo: (x) => { seeks.push(x); t = x; }, nextVideo: () => next++ });
      a.duration = length; s.button('play'); a.play();
      await until(() => s.attr('controls') === '1');
      return { s, a, label: () => s.$('.ytao-b-ch').textContent, next() { s.$('.ytao-b-next').click(); return next ? 'next video' : seeks.pop(); } };
    };
    let b = await bar('Premiere at 7:30 pm\n0:00 Intro\n3:20 Song A\n6:10 Song B\n9:00 Song C', 900);
    ok(/^Intro .* 1\/4$/.test(b.label()) && b.next() === 200, 'a clock time above the tracklist does not hide the first tracks -> ' + b.label());
    b = await bar('1. Alpha 3:45\n2. Beta 4:20\n3. Gamma 2:50', 300);
    ok(b.label() === 'Audio only' && b.next() === 'next video', 'track lengths are not chapters');
    b = await bar('Doors 18:30\nShow 20:15', 240);
    ok(b.next() === 'next video', 'clock times past the end are not chapters');
    b = await bar('0:00 - 3:20 Alpha\n[3:20 – 6:00] Beta', 400);
    ok(/^Alpha /.test(b.label()), 'time ranges leave a clean title -> ' + b.label());
    b = await bar('1:30 A\n4:00 B\n8:00 C\n12:00 D', 1000);
    ok(b.next() === 90, 'an ordered list that starts late still works');
    const SIX = '1:30 A\n5:20 B\n9:10 C\n13:00 D\n17:40 E\n22:00 F';
    for (const [name, desc, length, want] of [
      ['three tracks without a 0:00', '2:10 A\n7:45 B\n12:00 C', 1000, '1/3'], ['a clock time below', SIX + '\n\nEvery Friday 20:00', 3000, '1/6'],
      ['a time quoted above', 'Best drop at 9:10!\n' + SIX, 3000, '1/6'], ['the list twice', SIX + '\n\n' + SIX.replace(/$/gm, 'j'), 3000, '1/6'],
      ['three rising track lengths', '1. A 3:45\n2. B 4:20\n3. C 5:10', 795, ''], ['five track lengths', 'A 3:45\nB 4:20\nC 2:50\nD 5:10\nE 3:55', 1200, '']]) {
      b = await bar(desc, length); const to = b.next();
      const got = to === 'next video' ? '' : ((await until(() => /1\/\d/.test(b.label()), 1500), b.label()).match(/1\/\d+/) || ['?'])[0];
      ok(got === want, name + (want ? ': still a tracklist' : ': not a tracklist') + ' -> ' + (got || 'none'));
    }
    for (const adSkip of [true, false]) {
      b = await bar('', 300, { adSkip });
      ok(!b.s.$('#ytao-bar').hidden, 'bar shown');
      b.s.p.classList.add('ad-showing'); await tick(20);
      if (adSkip) b.s.fire(b.a, 'loadedmetadata');
      ok(b.s.$('#ytao-bar').hidden && /ad/.test(b.s.attr('barwhy')) && b.a.muted === adSkip, 'bar hidden during an ad, auto-skip ' + (adSkip ? 'on' : 'off'));
      b.s.p.classList.remove('ad-showing'); await tick(20);
      ok(!b.s.$('#ytao-bar').hidden, 'and back afterwards');
    }
  },

  async text() {
    const desc = 'See https://en.wikipedia.org/wiki/Foo_(band), (https://a.example/x) or https://b.example/y.\nDoors 19:30, odd 1:75, chorus 1:05\nWe met 3 years ago';
    const s = setup('https://m.youtube.com/watch?v=track000001', { body: PLAYER('<audio id="a" src="blob:a"></audio>') +
      '<ytm-slim-video-metadata-section-renderer><h2>T</h2><span id="by">4 years ago</span><ytm-slim-video-action-bar-renderer></ytm-slim-video-action-bar-renderer></ytm-slim-video-metadata-section-renderer>' });
    s.p.getPlayerResponse = () => ({ ...details({ shortDescription: desc }), microformat: { playerMicroformatRenderer: { publishDate: '2022-03-05T00:00:00Z' } } });
    await until(() => s.$('#ytao-desc')); await tick(3200);
    const links = [...s.d.querySelectorAll('.ytao-desc-body a')].map((a) => a.className ? a.textContent : a.getAttribute('href')).join(' ');
    ok(links === 'https://en.wikipedia.org/wiki/Foo_(band) https://a.example/x https://b.example/y 1:05', 'links keep their brackets, impossible times are plain text -> ' + links);
    ok(s.$('.ytao-desc-body').textContent === desc && s.$('#by').textContent === '05/03/2022', 'the byline gets the date, the description keeps its words');
    const c = setup('https://www.youtube.com/results?search_query=x', { body: ['aaaaaaaaaaa', 'bbbbbbbbbbb'].map((id) => `<ytd-video-renderer id="${id}"><a href="/watch?v=${id}"><h3>t</h3></a><span class="by">2 years ago</span><p class="more">Rome, 10 years ago</p><div class="metadata-snippet-container">met 10 years ago</div></ytd-video-renderer>`).join(''),
      before: (w) => w.localStorage.setItem('ytao-dates-v1', '{"aaaaaaaaaaa":"2022-03-05"}') });
    await until(() => c.$('.by').textContent === '05/03/2022');
    c.d.dispatchEvent(new c.w.Event('yt-navigate-finish')); await tick(400);
    ok(c.$('.by').textContent === '05/03/2022' && c.$('.more').textContent === 'Rome, 10 years ago' && /10 years ago/.test(c.$('.metadata-snippet-container').textContent), 'a second pass leaves other text in the card alone');
    c.$('.by').textContent = '2 years ago'; c.d.dispatchEvent(new c.w.Event('yt-navigate-finish'));
    ok(await until(() => c.$('.by').textContent === '05/03/2022'), 'a byline YouTube writes again is changed again');
  },

  async sponsor() {
    const seg = (a, b, action = 'skip') => ({ category: 'sponsor', UUID: a + '-' + b, segment: [a, b], actionType: action });
    const answer = (...segments) => () => [{ videoID: 'track000001', segments }];
    const play = async (s) => { await until(() => /segments: [1-9]/.test(report(s))); const a = s.$('#a'); a.duration = 600; a.play(); return { a, at: (t) => { a.currentTime = t; s.fire(a, 'timeupdate'); return a.currentTime; } }; };
    const report = (s) => { s.w.__menu.find((m) => /diagnostics/.test(m.label)).run(); return s.$('#ytao-diag').textContent; };
    let s = setup(WATCH, { segments: answer(seg(0, 20), seg(100, 120)) }), { a, at } = await play(s);
    ok(at(0.2) === 20 && at(20.3) === 20.3 && at(5) === 5, 'opening segment skipped once, rewinding into it plays it');
    ok(at(100.5) === 120 && at(599) === 599 && at(0.2) === 20 && at(30) === 30 && at(100.5) === 120, 'a loop or replay skips both segments again');
    ok(at(0) === 0 && at(3) === 3, 'seeking back to the start plays the opening you skipped');
    s = setup(WATCH, { segments: answer(seg(10, 20, 'mute')) }); ({ a, at } = await play(s));
    at(12); const during = a.muted; at(25); ok(during && !a.muted, 'mute segment: silent, then sound again');
    a.muted = true; at(12); at(25); ok(a.muted, 'your own mute is kept after the segment');
    at(5); at(12); a.muted = false; await tick(5); at(13); a.muted = true; await tick(5); at(25);
    ok(a.muted, 'a change you make during the segment is kept');
    let calls = 0;
    s = setup(WATCH, { segments: () => (++calls === 1 ? 'fail' : answer(seg(100, 120))()) }); a = s.$('#a'); a.duration = 600; a.play();
    await until(() => calls === 1); await tick(20); s.fire(a, 'timeupdate'); await tick(20); const early = calls;
    s.w.__clock += 31000; s.fire(a, 'timeupdate'); await until(() => /segments: 1/.test(report(s)));
    a.currentTime = 101; s.fire(a, 'timeupdate');
    ok(early === 1 && calls === 2 && a.currentTime === 120, 'a failed lookup is tried again after 30 s');
  },

  async settings() {
    const s = setup(WATCH), menu = (re) => s.w.__menu.find((m) => re.test(m.label)).run();
    await until(() => s.$('#ytao-pill'));
    s.store.settings = { sponsorBlock: 'off', skipSecs: 30 }; // saved by another tab meanwhile
    menu(/Skip buttons/);
    ok(s.store.settings.sponsorBlock === 'off' && s.store.settings.skipSecs === 15, 'the menu saves only what it changed');
    s.store.settings = { sponsorBlock: 'off', gridCols: 1 };
    s.$('#ytao-pill').click(); s.$('[data-key="skipSecs"] [data-choice="30"]').click(); s.$('.ytao-p-apply').click();
    ok(s.store.settings.sponsorBlock === 'off' && s.store.settings.gridCols === 1 && s.store.settings.skipSecs === 30, 'the panel saves only what you changed');
    const nav = () => s.d.dispatchEvent(new s.w.Event('yt-navigate-finish')), panel = s.$('#ytao-panel');
    s.$('#ytao-pill').click(); nav(); ok(panel.hidden, 'the next track closes an untouched panel');
    s.$('#ytao-pill').click(); s.$('[data-key="skipSecs"] [data-choice="10"]').click(); nav();
    ok(!panel.hidden && s.$('[data-key="skipSecs"] [aria-pressed="true"]').textContent === '10 s'.slice(0, s.$('[data-key="skipSecs"] [aria-pressed="true"]').textContent.length), 'but keeps one with unapplied choices');
    const h = setup('https://m.youtube.com/', { settings: { showButton: false } });
    await until(() => h.$('#ytao-pill')); h.w.__menu.find((m) => /Floating button/.test(m.label)).run();
    ok(h.store.settings.showButton === true && h.$('#ytao-pill').hidden, 'turning the button on does not show it on the home feed');
  },

  async failure() {
    const s = setup(WATCH, { before: (w) => { const real = w.setInterval; w.setInterval = (f, ms) => { if (ms === 1500) throw new Error('injected'); return real(f, ms); }; } });
    await until(() => s.$('#ytao-pill'));
    ok(s.attr('ok') === '0' && /Blocked/.test(s.$('#ytao-pill').textContent), 'a payload that failed partway is not reported as working');
    s.w.__menu.find((m) => /diagnostics/.test(m.label)).run();
    ok(/FAILED partway/.test(s.$('#ytao-diag').textContent), 'Details says so');
    const short = setup('https://m.youtube.com/shorts/abcdefghijk');
    ok(short.reloads() >= 1 && short.attr('ok') === '', 'a /shorts/ address is redirected before anything else runs');
    const later = setup('https://m.youtube.com/'); later.w.history.pushState({}, '', '/shorts/abcdefghijk');
    later.d.dispatchEvent(new later.w.Event('yt-navigate-finish'));
    ok(await until(() => later.reloads() >= 1), 'and when YouTube navigates to one');
  },
};

(async () => {
  console.log('\n== ' + MODE);
  if (!Object.hasOwn(MODES, MODE)) throw new Error('unknown mode ' + MODE);
  await MODES[MODE]();
  console.log(`== ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error('HARNESS CRASH', e); process.exit(2); });
