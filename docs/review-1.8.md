# 1.8 player and runtime review

See [the handoff](../HANDOFF.md) for the active test plan and [the changelog](../CHANGELOG.md) for individual changes.

## Player and settings

![Compact player during playback](screenshots/v180-player.png)

YouTube keeps the initial Play gesture. After playback starts, the settings button docks inside the 144-pixel portrait player, freeing the description and recommendations. A manually positioned button stays put. The seek target is 44 pixels high. Tracklist lines become full-row links when there is no competing link.

Separate Player, Background and Layout sections keep settings reachable in short windows. Apply saves the draft together, and changes to the skip interval alone require no reload. Details shows the lock timeline first when available.

| Player | Background |
| --- | --- |
| ![Player settings in dark mode](screenshots/v180-settings.png) | ![Background settings in light mode](screenshots/v180-background.png) |

![Side navigation in short landscape windows](screenshots/v180-landscape.png)

These [light](screenshots/v180-light.png) and dark screenshots use fixtures. Chromium checks cover 402 × 874 and 320 × 568 in both orientations, keyboard seeking, focus return, target sizes and overflow.

## Measurements

With defaults enabled, 1.7.10 used seven recurring timers. Version 1.8.0 used two. Over ten seconds, the fixture recorded 36 → 7 player response reads while idle and 35 → 7 during simulated playback. SponsorBlock segment reports fell from one per skip to zero. Lookups still contact the service when enabled.

The feed benchmark compared 600 synthetic cards with six menu actions each. Every parse retained the expected 514 videos in order. Each run rotated the order of three parsers, discarded nine warmups and measured 33 rounds.

| Median milliseconds | Native JSON | 1.8.0 with filter | 1.8.1 with filter |
| --- | ---: | ---: | ---: |
| First run | 3.33 | 11.82 | 4.65 |
| Second run | 3.31 | 11.92 | 5.08 |
| Third run | 3.61 | 12.62 | 4.75 |

The median of the three filtered results fell by about 60%. This measures one synthetic parse and filter operation. It does not establish a reduction in battery use, overall memory, media traffic or page load times. Some shelf checks still serialize the shelf. The script still monitors DOM changes and performs periodic player housekeeping.

## Live mobile YouTube

These logged-out Chromium checks used an iPhone user agent, a 402 × 874 viewport, touch input and stand-in userscript APIs. Results combine the 1.8.0 run with targeted 1.8.1 retests. A simulated lock with Bridge off advanced to the next track after 4.9 seconds and updated the Media Session title. Actual iOS behavior remains open.

| Check | Observation |
| --- | --- |
| Theme | Light and dark search and watch samples passed. The lowest measured contrast among sampled text was 15.37 to 1. |
| Shorts | The final comparison counted 26 visible matching elements in the unscripted search and zero across three filtered searches and four channel views. A direct Short opened the regular watch page. The corrected search screenshot showed a filled grid. |
| Chapters | On a 63-minute mix with 38 timestamps, the first Next tap sought to exactly 10 seconds and audio advanced. A second tap reached the next track, sampled at 52.8 seconds. |
| Related video | A tap changed to the selected video. Its description and controls followed. Audio was unmuted and playing at 5.1 seconds in the final sample. |
| Exact dates | 13 of 14 visible cards had dates initially and 13 of 13 after scrolling. The script made 53 player requests with 8,331 response-body bytes total. This excludes headers, uploads and connection costs. Turning off exact dates avoids this extra traffic. |
| Ads | Inconclusive. Only hidden ad containers appeared without the script. Simulated ads and volume restoration passed locally. |
| Long seek | Inconclusive. On a 59-minute mix, both the script's audio element and unmodified YouTube's video element reached 1,786 seconds but remained in a seeking state for 15 seconds. A successful chapter jump on another mix does not resolve this case. |

## Reproduction

The [setup guide](../AGENTS.md) covers local dependencies. Run the following from the repository root. The Node checks use fixtures. The remaining checks contact YouTube and write ignored reports under `tests/live/out/`.

```sh
script=src/youtube-audio-only-orion.user.js
node tests/jsdom/perf.js "$script" path/to/another-version.user.js
node tests/jsdom/harness4.js "$script" perf
.venv/bin/python tests/live/live_probe.py "$script" --engine chromium
.venv/bin/python tests/live/live_scenarios.py "$script" --engine chromium
.venv/bin/python tests/live/live_scenarios.py "$script" --only djset --mix-id VIDEO_ID
.venv/bin/python tests/live/live_scenarios.py "$script" --only seek
.venv/bin/python tests/live/live_locked_playlist.py "$script"
```

The scenario runner returns 0 for a pass, 1 for a failure or execution error and 2 for an inconclusive result. The midpoint seek comparison is opt-in. Confirm the clock advances after a seek. Merely reaching the target can hide a stall.
