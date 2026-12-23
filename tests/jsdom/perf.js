// node perf.js current.user.js [previous.user.js]
// Rotate the order to share warm-up and scheduling costs. Only correctness gates CI.
const fs = require('node:fs');
const { performance } = require('node:perf_hooks');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');

function setup(file) {
  const { window: w } = new JSDOM('<!doctype html><html><head></head><body></body></html>', {
    url: 'https://m.youtube.com/', runScripts: 'dangerously',
  });
  const noop = () => {};
  Object.assign(w, {
    GM_getValue: (k, d) => d, GM_setValue: noop, GM_registerMenuCommand: noop,
    GM_addStyle: noop, GM_addElement: noop, GM_xmlhttpRequest: noop,
    GM_info: { injectInto: 'page', script: { version: 'test' } }, unsafeWindow: w,
  });
  w.eval(fs.readFileSync(file, 'utf8'));
  return w;
}

function item(i) {
  const videoId = 'v' + i;
  const videoWithContextRenderer = {
    videoId, title: { runs: [{ text: 'A fairly long video title number ' + i }] },
    thumbnail: { thumbnails: [{ url: 'https://i.ytimg.com/vi/x/hq.jpg', width: 480, height: 360 }] },
    navigationEndpoint: i % 7 === 0 ? { reelWatchEndpoint: { videoId: 's' + i } } : { watchEndpoint: { videoId } },
    menu: { items: new Array(6).fill({ menuServiceItemRenderer: { text: { runs: [{ text: 'x' }] } } }) },
  };
  return { richItemRenderer: { content: { videoWithContextRenderer } } };
}
const cards = Array.from({ length: 600 }, (_, i) => item(i));
const txt = JSON.stringify({ contents: { grid: { contents: cards } } });
const id = x => x.richItemRenderer.content.videoWithContextRenderer.videoId;
const expected = cards.filter((_, i) => i % 7 !== 0).map(id);
const current = setup(process.argv[2]);
const previous = process.argv[3] && setup(process.argv[3]);
const parsers = [JSON.parse, current.JSON.parse];
if (previous) parsers.push(previous.JSON.parse);
const times = parsers.map(() => []);
try {
  for (let round = 0; round < 42; round++) {
    for (let i = 0; i < parsers.length; i++) {
      const index = (round + i) % parsers.length;
      const parse = parsers[index];
      const start = performance.now();
      const result = parse(txt);
      if (round >= 9) times[index].push(performance.now() - start);
      if (index) assert.deepEqual(Array.from(result.contents.grid.contents, id), expected);
    }
  }
  const labels = ['native', 'current', 'previous'];
  const summary = times.map((samples, i) => labels[i] + ' ' + samples.sort((a, b) => a - b)[16].toFixed(2) + ' ms');
  console.log('feed', Buffer.byteLength(txt), 'bytes |', summary.join(' | '), '| retained', expected.length, '/', cards.length);
} finally {
  current.close();
  if (previous) previous.close();
}
