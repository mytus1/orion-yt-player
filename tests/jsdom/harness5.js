// v1.4 tests: expandable panel + video quality cap
const fs = require('fs');
const { JSDOM, VirtualConsole } = require('jsdom');
const SRC = fs.readFileSync(process.argv[2], 'utf8');
const MODE = process.argv[3] || 'panel';
let pass = 0, fail = 0;
const ok = (c, m) => { if (c) { pass++; console.log('  PASS', m); } else { fail++; console.log('  FAIL', m); } };
const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));

function setup(url, settings) {
  const vc = new VirtualConsole(); const logs = [];
  vc.on('jsdomError', (e) => logs.push('JSDOMERR ' + e.message));
  const dom = new JSDOM(`<!doctype html><html><head></head><body><div id="movie_player"><video></video></div><div id="elsewhere">page</div></body></html>`, { url, runScripts: 'dangerously', pretendToBeVisual: true /* document.hidden=false like a page in front */, virtualConsole: vc });
  const w = dom.window;
  w.eval(`window.ManagedMediaSource = class extends EventTarget { addSourceBuffer(t){ const s = new EventTarget(); s.t = t; return s; } static isTypeSupported(){ return true; } };
    HTMLMediaElement.prototype.pause = function(){}; HTMLMediaElement.prototype.play = function(){ return Promise.resolve(); };
    HTMLMediaElement.prototype.canPlayType = function(){ return 'maybe'; };`);
  const store = { settings: settings || {} };
  Object.assign(w, {
    GM_getValue: (k, d) => (k in store ? store[k] : d), GM_setValue: (k, v) => { store[k] = v; }, GM_registerMenuCommand: () => {},
    GM_addStyle: (css) => { const s = w.document.createElement('style'); s.textContent = css; w.document.documentElement.appendChild(s); return s; },
    GM_addElement: (t, a) => { const e = w.document.createElement(t); Object.assign(e, a); w.document.documentElement.appendChild(e); return e; },
    GM_info: { injectInto: 'page', script: { version: 't' } }, GM_xmlhttpRequest: (o) => setTimeout(() => o.onload({ status: 404, responseText: '' }), 1),
  });
  w.unsafeWindow = w;
  w.eval(SRC);
  return { w, store, logs };
}
const pdown = (w, el) => el.dispatchEvent(new w.MouseEvent('pointerdown', { bubbles: true, cancelable: true, clientX: 10, clientY: 10 }));
const pup = (w, el) => el.dispatchEvent(new w.MouseEvent('pointerup', { bubbles: true, cancelable: true, clientX: 10, clientY: 10 }));

(async () => {
  console.log('\n== ' + MODE);
  if (MODE === 'panel') {
    const { w, store, logs } = setup('https://m.youtube.com/watch?v=pan1');
    await tick(300);
    const d = w.document, pill = d.getElementById('ytao-pill'), panel = d.getElementById('ytao-panel');
    ok(pill && panel && panel.hidden, 'panel exists, starts collapsed');
    pdown(w, pill); pup(w, pill); await tick(20);
    ok(!panel.hidden && pill.getAttribute('aria-expanded') === 'true', 'tap button -> panel expands');
    const row = (key) => panel.querySelector('[data-key="' + key + '"]');
    const choice = (key, value) => row(key).querySelector('[data-choice="' + value + '"]');
    const pressed = (key) => row(key).querySelector('[aria-pressed="true"]').textContent;
    const tab = (name) => [...panel.querySelectorAll('.ytao-tabs button')].find((b) => b.textContent === name).click();
    const apply = panel.querySelector('.ytao-p-apply'), footer = apply.parentNode;
    ok(pressed('audioOnly') === 'Audio' && pressed('audioQuality') === 'Auto' && pressed('sponsorBlock') === 'Most', 'active settings shown');
    ok(row('videoCap').hidden && !row('skipSecs').hidden, 'Audio shows skip interval and hides the video cap');
    choice('audioQuality', 'saver').click();
    ok(pressed('audioQuality') === 'Saver' && store.settings.audioQuality === undefined, 'new quality stays in the draft');
    ok(!footer.hidden && apply.textContent === 'Apply & reload', 'reload cost explicit');
    choice('audioQuality', 'auto').click();
    ok(footer.hidden, 'undoing the last change clears Apply');
    choice('sponsorBlock', 'aggressive').click();
    tab('Background');
    ok(row('gapBridge').querySelector('button').getAttribute('aria-checked') === 'false', 'gap bridge defaults off');
    row('gapBridge').querySelector('button').click();
    tab('Player');
    ok(pressed('sponsorBlock') === 'All', 'draft survives section changes');
    panel.querySelector('.ytao-p-link').click();
    ok(!d.getElementById('ytao-diag').hidden && d.getElementById('ytao-diag').textContent.includes('Gap bridge:       off'), 'Details reports running settings');
    panel.querySelector('.ytao-p-link').click();
    panel.querySelector('.ytao-discard').click();
    ok(footer.hidden && pressed('sponsorBlock') === 'Most', 'discard resets the draft');
    choice('audioQuality', 'high').click();
    pdown(w, d.getElementById('elsewhere'));
    ok(panel.hidden && pill.getAttribute('aria-expanded') === 'false' && !store.settings.audioQuality, 'outside dismissal cancels changes');
    pill.click();
    ok(!panel.hidden && pressed('audioQuality') === 'Auto', 'keyboard click reopens with saved preferences');
    choice('skipSecs', 30).click();
    ok(apply.textContent === 'Apply', 'interval can be applied without reloading');
    apply.click();
    ok(panel.hidden && store.settings.skipSecs === 30 && d.documentElement.dataset.ytaoSkip === '30', 'live interval saved and sent to the player');
    pill.click();
    choice('audioOnly', false).click();
    ok(!row('videoCap').hidden && row('skipSecs').hidden, 'Video mode reveals the video cap');
    choice('videoCap', '480').click();
    ok(store.settings.audioOnly && !logs.some((l) => /navigation/i.test(l)), 'no premature mode change or reload');
    apply.click(); await tick(50);
    ok(!store.settings.audioOnly && store.settings.videoCap === '480' && logs.some((l) => /navigation/i.test(l)), 'Apply saves all draft settings and reloads');
    ok(panel.classList.contains('ytao-busy'), 'busy while reloading');
  }

  if (MODE === 'cap') {
    // Video mode with 480p cap
    const { w } = setup('https://m.youtube.com/watch?v=cap1', { audioOnly: false, videoCap: '480' });
    await tick(50);
    const MMS = w.ManagedMediaSource;
    ok(MMS.isTypeSupported('video/mp4; codecs="avc1"; width=1280; height=720') === false, 'cap 480: 720p reported unsupported');
    ok(MMS.isTypeSupported('video/mp4; codecs="avc1"; width=854; height=480') === true, 'cap 480: 480p allowed');
    ok(!new MMS().addSourceBuffer('video/mp4').__ytaoFake, 'Video mode: real video buffer (not stubbed)');
    const pr = w.JSON.parse(JSON.stringify({ videoDetails: { videoId: 'cap1' }, streamingData: { adaptiveFormats: [
      { itag: 137, mimeType: 'video/mp4; codecs="avc1"', width: 1920, height: 1080 },
      { itag: 136, mimeType: 'video/mp4; codecs="avc1"', width: 1280, height: 720 },
      { itag: 135, mimeType: 'video/mp4; codecs="avc1"', width: 854, height: 480 },
      { itag: 134, mimeType: 'video/mp4; codecs="avc1"', width: 640, height: 360 },
      { itag: 140, mimeType: 'audio/mp4; codecs="mp4a.40.2"', bitrate: 130000 } ] } }));
    const it = pr.streamingData.adaptiveFormats.map((f) => f.itag).join();
    ok(it === '135,134,140', 'cap 480: formats above 480p removed, lower kept for adaptation -> ' + it);
    // Auto cap = untouched
    const b = setup('https://m.youtube.com/watch?v=cap2', { audioOnly: false });
    await tick(50);
    ok(b.w.ManagedMediaSource.isTypeSupported('video/mp4; codecs="avc1"; width=1920; height=1080') === true, 'cap Auto: 1080p allowed');
    // audio-only mode ignores the cap (144p clamp applies instead)
    const c = setup('https://m.youtube.com/watch?v=cap3', { videoCap: '720' });
    await tick(50);
    ok(c.w.ManagedMediaSource.isTypeSupported('video/mp4; codecs="avc1"; width=640; height=360') === false, 'Audio mode: 144p clamp still wins over cap');
  }
  console.log(`== ${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error('HARNESS CRASH', e); process.exit(2); });
