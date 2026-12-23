"""Behaviour that needs trusted taps, trusted keys or a real page load.
Usage: python3 gesture_test.py <script.user.js> <tag>
"""
import json, os, sys
from playwright.sync_api import sync_playwright
SCRIPT = open(sys.argv[1]).read()
HTML = '''<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head><body>
<div id="player-container-id"><div id="movie_player" class="html5-video-player" style="height:200px"></div></div>
<h2 style="height:80px">Title</h2><input id="q"><div style="height:900px"></div></body></html>'''
GM = '''window.GM_getValue=(k,d)=>{const v=sessionStorage.getItem('gm-'+k);return v===null?d:JSON.parse(v)}; window.GM_setValue=(k,v)=>sessionStorage.setItem('gm-'+k,JSON.stringify(v));
window.__menu=[]; window.GM_registerMenuCommand=(label,run)=>__menu.push({label,run});
window.GM_addStyle=(css)=>{const s=document.createElement('style');s.textContent=css;document.documentElement.appendChild(s);return s;};
window.GM_addElement=(t,a)=>{const e=document.createElement(t);Object.assign(e,a);document.documentElement.appendChild(e);return e;};
window.GM_info={injectInto:'page',script:{version:'t'}}; window.GM_xmlhttpRequest=()=>{}; window.unsafeWindow=window;'''
# YouTube's part: a player whose element keeps state, plus its "m" and "k" shortcuts
PLAYER = '''(opts) => { const mp = document.getElementById('movie_player'), a = document.createElement('audio');
  a.className = 'html5-main-video'; let paused = true, t = opts.t || 0; const id = () => new URL(location.href).searchParams.get('v');
  Object.defineProperties(a, { currentSrc: { get: () => 'blob:x' }, paused: { get: () => paused }, readyState: { get: () => 4 },
    duration: { get: () => 300 }, currentTime: { get: () => t, set: (x) => { t = x; } } });
  a.play = () => { if (paused) { paused = false; a.dispatchEvent(new Event('play')); a.dispatchEvent(new Event('playing')); } return Promise.resolve(); };
  a.pause = () => { if (!paused) { paused = true; a.dispatchEvent(new Event('pause')); } };
  window.__stops = 0;
  Object.assign(mp, { playVideo: a.play, pauseVideo: () => { window.__stops++; a.pause(); }, unMute: () => { a.muted = false; }, getDuration: () => 300, getCurrentTime: () => t,
    getVideoData: () => ({ video_id: id(), title: 'T', isLive: !!opts.live }), getPlayerResponse: () => ({ videoDetails: { videoId: id(), isLive: !!opts.live, lengthSeconds: '300', shortDescription: '' } }) });
  addEventListener('keydown', (e) => { if (e.target.id === 'q') return; if (e.key === 'm') a.muted = !a.muted; if (e.key === 'k') { if (paused) a.play(); else a.pause(); } });
  mp.appendChild(a); window.__a = a; window.__load = () => { a.dispatchEvent(new Event('emptied')); a.dispatchEvent(new Event('loadstart')); }; }'''
res = {}
with sync_playwright() as p:
    b = p.chromium.launch(**({"channel": os.environ["PW_CHANNEL"]} if os.environ.get("PW_CHANNEL") else {}))
    errs = []
    def page(url, opts=None):
        ctx = b.new_context(viewport={"width": 402, "height": 874}, has_touch=True, is_mobile=True)
        pg = ctx.new_page()
        pg.on("pageerror", lambda e: errs.append(str(e)[:200]))
        pg.loads = []
        def serve(r):
            if r.request.is_navigation_request(): pg.loads.append(r.request.url)
            r.fulfill(status=200, content_type="text/html", body=HTML)
        pg.route("**/*", lambda r: r.abort())
        pg.route(lambda u: u.startswith("https://m.youtube.com"), serve)
        pg.add_init_script(GM + "\nwindow.__S=" + json.dumps(SCRIPT) + ";(function(){const go=()=>(0,eval)(window.__S); if(document.documentElement) go(); else new MutationObserver((m,o)=>{ if(document.documentElement){o.disconnect(); go();} }).observe(document,{childList:true}); })();"
            + "\naddEventListener('DOMContentLoaded',()=>{ window.ytcfg = { data_: { PLAYER_CONFIG: {} }, d() { return this.data_; }, set() {} }; (" + PLAYER + ")(" + json.dumps(opts or {}) + "); });")
        pg.goto(url)
        pg.wait_for_function("window.__a")
        return pg
    tap = lambda pg: (pg.touchscreen.tap(60, 230), pg.wait_for_timeout(100))
    muted = lambda pg: pg.evaluate("__a.muted")
    play = lambda pg, id_, mute: pg.evaluate("([id, m]) => { __a.pause(); history.pushState({}, '', '/watch?v=' + id); __load(); __a.currentTime = 0; if (m !== null) __a.muted = m; __a.play(); }", [id_, mute])
    sound = lambda pg: (pg.evaluate("() => { __a.currentTime = 5; __a.dispatchEvent(new Event('timeupdate')); }"), pg.wait_for_timeout(50))

    pg = page("https://m.youtube.com/watch?v=gesture0001")
    tap(pg); play(pg, "gesture0002", True); tap(pg); res['first_tap'] = muted(pg)
    sound(pg); pg.keyboard.press('m'); pg.wait_for_timeout(100)      # your mute
    play(pg, "gesture0003", None); tap(pg); res['mute_kept'] = muted(pg)
    pg.keyboard.press('m'); pg.wait_for_timeout(100); play(pg, "gesture0004", None); tap(pg); res['unmuted_again'] = muted(pg)
    sound(pg); tap(pg); play(pg, "gesture0005", True)                  # a tap on a card, then YouTube starts muted
    before = muted(pg); tap(pg); res['card_mute'] = [before, muted(pg)]

    sound(pg); tap(pg)                                                 # same, but the old video is still playing when YouTube mutes it
    pg.evaluate("() => { history.pushState({}, '', '/watch?v=gesture0006'); __a.dispatchEvent(new Event('timeupdate')); __a.muted = true; }"); pg.wait_for_timeout(50)
    pg.evaluate("() => { __a.pause(); __load(); __a.currentTime = 0; __a.play(); }"); tap(pg); res['late_mute'] = muted(pg)

    pg = page("https://m.youtube.com/watch?v=keyboard001")
    pg.evaluate("__a.muted = true"); pg.keyboard.press('k'); pg.wait_for_timeout(200)
    res['keyboard'] = pg.evaluate("({ paused: __a.paused, muted: __a.muted, stops: __stops })")
    pg = page("https://m.youtube.com/watch?v=keyboard002")
    pg.evaluate("document.getElementById('q').focus()"); pg.keyboard.press('k'); pg.evaluate("__a.play()"); pg.wait_for_timeout(100)
    res['typing_stops'] = pg.evaluate("__stops")

    pg = page("https://m.youtube.com/watch?v=live0000001", {"live": True})
    pg.wait_for_timeout(4500)
    res['live'] = {'loads': len(pg.loads), **pg.evaluate("({ strict: document.documentElement.getAttribute('data-ytao-strict'), bypass: document.documentElement.getAttribute('data-ytao-bypass') })")}

    for key, ad in (('apply', False), ('apply_ad', True)):
        pg = page("https://m.youtube.com/watch?v=apply000001", {"t": 61})
        tap(pg); pg.evaluate("__a.play()")
        if ad: pg.evaluate("document.getElementById('movie_player').classList.add('ad-showing')"); pg.wait_for_timeout(50)
        with pg.expect_navigation(): pg.evaluate("setTimeout(() => __menu.find((m) => /Audio quality/.test(m.label)).run(), 0)")
        res[key] = pg.url
    pg = page("https://m.youtube.com/shorts/abcdefghijk")
    res['shorts'] = pg.url
    res['errors'] = errs
    b.close()
print(json.dumps(res, indent=1))
