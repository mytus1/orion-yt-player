# Resume here · 1.8.2

This is an unreleased test build on `main`. The repository starts from this version, without earlier history, tags or releases.

## First session

Clone the repository and inspect it with `git status -sb`. On an existing checkout, pull with `--ff-only` when it is clean. Follow [AGENTS.md](AGENTS.md) for setup, checks and code navigation. No chat history is required.

**Last verified** — 567 assertions across 54 jsdom cases and 113 Chromium checks passed on 1.8.2, after an end-to-end review. The [changelog](CHANGELOG.md) lists its fixes. The install archive matched the source. These checks do not exercise Orion on iOS.

**Not done yet** — 1.8.2 has not run on an iPhone. Pushes to `main` run the suite in GitHub Actions. Changelog entries for 1.8.1 and 1.8.2 stay “Unreleased” until the device test passes. [BACKLOG.md](BACKLOG.md) lists what needs the real site.

## Next decision

**Does a locked iPhone advance to the next track by itself?** Desktop tests reproduced and addressed a play-intent bug. They cannot establish whether iOS keeps the audio session alive between tracks.

1. Remove any earlier copy and install [the userscript](src/youtube-audio-only-orion.user.js). Confirm version 1.8.2 in the manager and enable background audio in Orion.
2. Leave **Background → Bridge playlist gaps** off. Start a playlist using external controls. Wait a few seconds and lock the screen. Let a track end by itself without touching any control. Check sound, title and artwork across the transition. Only then test Next and a deliberate pause.
3. After unlocking, open **Details → Locked screen** and save the report before anything else, whether or not it stalled. Read the event lines as well as the verdict. Compare with Bridge on, then return it to off. Record the environment and redacted event order in [BACKLOG.md](BACKLOG.md).

Keep Bridge experimental pending device evidence. Check long seeks separately. The [review](docs/review-1.8.md) distinguishes fixture results, live Chromium observations and inconclusive cases. Update this handoff when the branch, build or next decision changes.
