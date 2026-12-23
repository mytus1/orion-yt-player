"""Responsive controls, keyboard operation and draft settings in a local watch page."""
import json
import os
import sys
from pathlib import Path
from playwright.sync_api import sync_playwright

script = Path(sys.argv[1]).read_text()
tag = sys.argv[2]
html = """<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1">
<style>body{margin:0;color:#171717;background:#fff;font-family:Arial,sans-serif}
#player-container-id{position:fixed;top:48px;width:100%}
.player-size{padding-bottom:56.25%} .html5-video-container{position:absolute;inset:0}
ytm-slim-video-metadata-section-renderer{display:block;padding:210px 12px 8px}
.ytVideoMetadataViewModelTitle, .ytVideoMetadataViewModelTitle span{white-space:nowrap;overflow:hidden}
h2{margin:0;font:600 18px/1.3 Arial}
</style></head><body><div id="player-container-id" class="player-container"><div class="player-size">
<div id="movie_player" class="html5-video-player"><div class="html5-video-container"><audio></audio></div></div>
</div></div><ytm-slim-video-metadata-section-renderer>
<h2 class="ytVideoMetadataViewModelTitle"><span>A long title that needs more than a single line on a phone screen</span></h2>
</ytm-slim-video-metadata-section-renderer></body></html>"""
setup = """window.unsafeWindow=window;
window.GM_info={injectInto:'page',script:{version:'test'}};
window.GM_getValue=(key,def)=>def;
window.GM_setValue=(key,val)=>window[key]=val;
window.GM_addStyle=css=>{const e=document.createElement('style');e.textContent=css;document.head.append(e)};
window.GM_registerMenuCommand=window.GM_xmlhttpRequest=()=>{};
const player=document.querySelector('#movie_player'), media=document.querySelector('audio');
window.clockTime=67;
player.getDuration=()=>3600;
player.getCurrentTime=()=>window.clockTime;
player.seekTo=t=>{window.clockTime=t};
player.getPlayerResponse=()=>({videoDetails:{videoId:'controls001',shortDescription:'00:00 Opening\\n04:12 Interlude\\n42:01 Finale'}});
Object.defineProperties(media,{currentSrc:{value:'blob:mock'},readyState:{get:()=>window.ready ?? 4},seeking:{get:()=>!!window.seeking},paused:{value:false}});
"""
result = {'errors': [], 'sizes': []}
with sync_playwright() as pw:
    browser = pw.chromium.launch(**({'channel': os.environ['PW_CHANNEL']} if os.environ.get('PW_CHANNEL') else {}))
    pg = browser.new_page(viewport={'width': 402, 'height': 874}, is_mobile=True, has_touch=True)
    pg.on('pageerror', lambda error: result['errors'].append(str(error)))
    pg.route('**/*', lambda route: route.fulfill(content_type='text/html', body=html)
             if route.request.resource_type == 'document' else route.abort())
    pg.goto('https://m.youtube.com/watch?v=controls001')
    pg.evaluate("() => {" + setup + script + "\nmedia.dispatchEvent(new Event('loadedmetadata')); media.dispatchEvent(new Event('playing')); }")
    pill = pg.locator('#ytao-pill')
    panel = pg.locator('#ytao-panel')
    slider = pg.get_by_role('slider')
    pg.locator('#ytao-bar #ytao-pill').wait_for(timeout=3000)
    result['docked'] = pill.bounding_box()['height'] >= 44
    result['slider_height'] = slider.bounding_box()['height']
    result['title_wrap'] = pg.locator('h2').evaluate('e => e.scrollWidth <= e.clientWidth && e.clientHeight > 30')
    slider.press('ArrowRight')
    result['seek'] = [pg.evaluate('clockTime'), slider.get_attribute('aria-valuenow'), slider.get_attribute('aria-valuemax')]
    result['progress'] = pg.evaluate('''() => {
        const a = document.querySelector('audio'), label = document.querySelector('#ytao-bar [role=status]');
        return [['seeking', true, 1], ['waiting', false, 2], ['canplay', false, 4]].map(([event, seeking, ready]) => {
            window.ready = ready; window.seeking = seeking;
            a.dispatchEvent(new Event(event));
            return label.textContent;
        });
    }''')
    slider.press('Home')
    result['home'] = pg.evaluate('clockTime')
    pill.press('Enter')
    result['opened'] = panel.is_visible()
    panel.get_by_role('button', name='15 s').tap()
    panel.get_by_role('button', name='Apply', exact=True).tap()
    slider.press('ArrowRight')
    result['interval'] = pg.evaluate('clockTime')
    pg.locator('h2').tap()
    result['track_height'] = pg.locator('a.ytao-ts').first.bounding_box()['height']
    pg.screenshot(path=f'{tag}-playing.png')
    pill.tap()
    panel.locator('.ytao-p-link').tap()
    result['report'] = pg.locator('#ytao-diag').is_visible()
    pg.keyboard.press('Escape')
    result['back'] = panel.is_visible() and not pg.locator('#ytao-diag').is_visible()
    pg.keyboard.press('Escape')
    result['focus'] = pg.evaluate("document.activeElement.id")
    pill.tap()
    pg.screenshot(path=f'{tag}-light.png')
    for width, height in [(402, 874), (320, 568), (874, 402), (568, 320)]:
        pg.set_viewport_size({'width': width, 'height': height})
        pg.wait_for_timeout(150)
        panel.get_by_role('button', name='Player', exact=True).tap()
        panel.get_by_role('button', name='High', exact=True).tap()
        ok = True
        for section in ['Player', 'Layout', 'Background']:
            panel.get_by_role('button', name=section, exact=True).tap()
            ok &= panel.evaluate("""p=>{
              const r=p.getBoundingClientRect(), b=p.querySelector('.ytao-p-body');
              const apply=p.querySelector('.ytao-p-apply'), a=apply.getBoundingClientRect();
              return r.top>=0 && r.bottom<=innerHeight-96 && r.left>=0 && r.right<=innerWidth
                && b.clientHeight>=95 && b.scrollWidth<=b.clientWidth && p.scrollWidth<=p.clientWidth
                && document.elementFromPoint(a.x+10,a.y+10)===apply
                && [...p.querySelectorAll('button')].filter(x=>x.getClientRects().length)
                  .every(x=>x.offsetWidth>=44 && x.offsetHeight>=44 && x.scrollWidth<=x.clientWidth+1)
            }""")
        pg.screenshot(path=f'{tag}-background-{width}.png')
        result['sizes'].append(bool(ok))
        panel.locator('.ytao-discard').tap()
    pg.touchscreen.tap(10, 8)
    result['dismissed'] = not panel.is_visible()
    browser.close()
print(json.dumps(result))
