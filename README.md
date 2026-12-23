# YouTube Audio-Only + Background Play for Orion

A single Violentmonkey userscript for listening to mobile YouTube on iPhone. It requests an audio-only stream, adds a compact player with track and seek controls, and supports lock-screen playback. Live streams use video. If YouTube sends a video stream anyway, the script can limit or discard it. Discarded data still counts toward your data usage.

**Development build 1.8.2** includes the compact controls and settings below. [Resume development here](HANDOFF.md).

## Install

1. Install Violentmonkey in Orion and turn on **Enable Background Audio** in Orion’s browsing settings.
2. Already have an earlier copy? Remove it in Violentmonkey first. The namespace changed in this build, so the old copy would stay installed beside it. Settings start from their defaults.
3. Open [the userscript](src/youtube-audio-only-orion.user.js) file in Orion and tap **Install**, or import the zip from `scripts/build-zip.sh` through **Violentmonkey → Settings → Backup → Import from zip**. Choose one method.

## Listen

- Open a video and press YouTube’s own play button. In portrait audio mode, the player switches to the compact controls after playback starts. Drag the timeline or use the arrow keys to seek. The player shows **Seeking…** or **Buffering…** while waiting for audio. Previous and next follow timestamps in the description when available.
- Tap **Audio** before playback or the **sliders** in the active player. If you already dragged the floating button, it keeps your placement. Use **Reset button position** in the Violentmonkey menu to restore docking.
- **Player** controls mode, quality, skip interval, SponsorBlock and autoplay. **Background** contains lock-screen and sound settings. **Layout** controls the player, description, dates, feed columns and OLED theme. All settings are also accessible from the Violentmonkey menu.
- **Apply** saves a skip interval immediately. **Apply & reload** saves other changes together and requests the current playback position. You may need to tap Play again. Closing the sheet drops unsaved changes.
- Long-press the settings button or open **Details** for a diagnostic snapshot. After a playlist interruption, check **Locked screen** first. The experimental **Bridge playlist gaps** option plays silence while locked and can use extra battery. It defaults to off.

## Data and privacy

SponsorBlock uses a five-character hash prefix to request candidate segments from `sponsor.ajay.app`. Matching and skipping happen locally. The service can still see the network request. Choose **SponsorBlock → Off** to disable it. Exact dates use YouTube’s own player data plus cached YouTube lookups for nearby feed items. Disable **Layout → Exact upload dates** to avoid the extra lookups. Diagnostics can contain video IDs, titles and times. The locked-screen timeline stays in the browser tab's session storage. Review screenshots before sharing.

The default feed has three columns. The script also filters Shorts, members-only cards, selected clutter and ads. YouTube changes its player and page structure, so results can vary.

## Develop

[Setup and code map](AGENTS.md) · [Open checks](BACKLOG.md) · [Screenshots and measurements](docs/review-1.8.md) · [Changelog](CHANGELOG.md)

Run `scripts/build-zip.sh` from a checkout to create the importable archive in `dist/`.
