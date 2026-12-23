# Working on Orion Audio

Start with [HANDOFF.md](HANDOFF.md) for the active branch, verification status and next test. Run `git status -sb` before editing. Keep existing work intact. Treat everything committed as public, even while the repository is private. Keep local paths, personal data, raw diagnostics and browsing history out of commits. Invent every title, channel and video ID in test data and screenshots. Never copy them from a real feed. Write dates in UTC.

## Setup

Use a full Git clone, Bash, Node.js LTS with npm, and Python 3.12 or newer. From the repository root on Linux or macOS, run the following once.

```sh
python3 -m venv .venv
.venv/bin/python -m pip install -r tests/requirements.txt
.venv/bin/python -m playwright install chromium
npm ci --prefix tests/jsdom
```

On a minimal Linux host, Playwright may also need system libraries. CI uses `playwright install --with-deps chromium`. For a new development clone, review and run `python3 scripts/pre-push.py --install` before committing. This sets the clone's project identity and installs a local check. Use `TZ=UTC git commit`. Existing custom hooks require manual integration. Inspect screenshots visually before staging.

## Verify

```sh
SKIP_BROWSER=1 scripts/test.sh
PATH="$PWD/.venv/bin:$PATH" scripts/test.sh
scripts/build-zip.sh
```

The first command runs syntax and jsdom checks. The second includes them and adds Chromium. Expect `ALL GREEN`. Use `PW_CHANNEL=chrome` to select an installed Chrome and `TEST_JOBS=4` to run four browser files at once. The build verifies both entries in the import archive under `dist/`. Never commit generated packages, dependency trees or test output.

## Code map

The shipped code is [one userscript](src/youtube-audio-only-orion.user.js). Search by symbol. Add a regression case for each behavior change.

| Area | Entry points | Tests |
| --- | --- | --- |
| Audio mode, live fallback, ads, quality | `ytaoPayload`, `shouldStrip`, `tuneFormats`, `adTick` | harness.js, harness2 and harness5 |
| Background audio and lock screen | `ldVis`, Media Session handlers, `bridgeCheck`, `onTick` | harness8, harness9, hidden, autoplay, gesture and bridge browser tests |
| Controls and tracklists | `renderDescription`, `loadChapters`, `syncBar`, `paint` | harness4 and browser bar tests |
| Settings, grid and theme | `ROWS`, `placePanel`, `applyGrid`, `applyOled` | harnesses 3 and 5, controls and OLED browser tests |
| Feed, dates and segments | `videoReason`, `walkFeed`, `pumpDates`, `sbLoad`, `sbCheck` | harnesses 2, 3, 6 and 7, perf.js |

- The page payload runs directly or is serialized for content-mode injection. Pass dependencies explicitly, as with `selectMedia`. Keep GM APIs in the userscript realm. Use DOM methods and text nodes for page content.
- Use `getVideo()` or `activeMedia()` to act on the player, and `isPlayerMedia()` to accept its events. Audio can play outside the player beside a stale video. Ignore inline previews. Let YouTube handle the initial play gesture. The compact bar requires portrait mobile audio playback and hides during ads.
- Keep the audio-only fallback layers and live bypass intact. Avoid new polling loops. Reuse player reads only within a housekeeping pass. Skip hidden layout work and offscreen date requests.
- Keep settings backward compatible and preserve the script name and namespace (`orion-yt-player`). For a version change, update `@version` and the matching changelog heading. CI uses that section for release notes.

## Publishing

Commit and push only when requested. Use a feature branch and PR for review. Verify playback changes in Orion on iOS before merging. Keep releases separate from branch backups. Only tag an approved release after fast-forwarding the reviewed branch to main. A matching version tag on main triggers the suite and then publication. The changelog section must no longer say “Unreleased”.
