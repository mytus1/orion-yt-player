# Changelog

Entries before 1.6 are reconstructed from earlier development notes. This repository starts at 1.8.2 and does not contain earlier files.

## 1.8.2

Unreleased. Fixes from an end-to-end review, each with a regression check. Not yet tested on a device.

- **Locked playback.** Keep following the audio after it pauses or ends while an older video element remains on the page. Automatic resume, the lock-screen state and the timeline previously ignored it. Undo a system pause even right after you press Play. On desktop, a hover preview no longer changes the player's lock-screen state.
- **Locked screen report.** Keep the timeline across reloads in the same tab and record pages that load while locked. Report stalls after Next, starts that needed your Play, silent starts and the end of a playlist separately. Stop counting cancelled frame jobs.
- **Gap bridge.** Pressing Next no longer turns it off.
- **Pause, mute and keyboard.** A closed “Continue watching?” dialog can no longer restart playback. Your mute now carries over to later videos. Play from a hardware keyboard is no longer treated as autoplay.
- **Ads.** Never seek the requested video to its end when the ad state lags. Hide the compact bar during ads with auto-skip off, where it covered YouTube's Skip button. Pressing Play during an ad gives the video sound afterwards.
- **Live.** Reload when you return to a known live stream from an audio-only page. Play ended streams from `/live/` links as audio. Skip a needless reload for active ones.
- **Tracklists and descriptions.** Ignore clock times, track lengths and times past the end. Keep tracks that follow a stray time. Keep brackets in links. Replace only the byline with the exact date.
- **Feeds.** A video title such as “Breaking news” or “Members only” no longer hides that video or its shelf. Keep channels and playlists beside a removed Short. Leave `/shorts/` links to other sites alone.
- **SponsorBlock.** Skip an opening segment again when a video loops or replays. Retry failed lookups. Keep a sound change you make during a muted segment.
- **Settings.** Save only what changed, so an older tab cannot undo newer choices. Keep the sheet open on track changes while it holds unapplied choices. Report a page script that fails partway.
- **Audio formats.** Keep every language when a quality is selected. Keep the smallest video format playable when there is no 144p version.
- **Namespace.** Changed to `orion-yt-player`. Remove the earlier copy first. Settings start from their defaults.
- **Releases.** Publish only from `main`, after the full suite passes, with dated notes. Extend the pre-push check to more kinds of private data and let `--install` update an earlier copy.

## 1.8.1

Unreleased. See the [review and live test results](docs/review-1.8.md).

- Reduce feed parsing work, preserve ordinary videos in mixed shelves and remove empty rows. Recheck cards when YouTube reuses them.
- Follow the playing audio when a paused video remains. Show seeking and buffering states. Clear old descriptions and format information after navigation.
- Limit automatic resume to one attempt per lock. Restore the previous mute state across ad and segment transitions. Skip inactivity events when paused and narrow automatic dialog confirmation.
- Expire stalled date requests and drop waiting work for cards that leave the viewport. Verify ordered feed results and test real playback progression after a chapter change.

## 1.8.0
Development baseline for the 1.8 series.

- The player now has a 44-point seek area, a docked settings button, keyboard seeking and labeled controls. Custom floating positions still work. Tracklist lines become full-row links where possible.
- Player, Background and Layout sections replace the long settings list. Changes stay in a draft until applied. Changing only the skip interval needs no reload. Closing or discarding restores saved choices. Details puts the lock timeline first when available.
- Light and dark settings follow the page. Long titles and subtitles can wrap. The grid includes compact playlist results and keeps menu targets inside cards. Date matching supports compact times and adjacent badges.
- Reuse player reads during a single housekeeping pass, skip redundant writes, retire five recurring timers and remove the two extra media wrappers used for caller tracing. Keep the lock diagnostics.
- SponsorBlock no longer reports segment views. Request anonymous lookups, check returned categories and time ranges locally and bound the session cache. Ignore preview media. Date lookups pause while hidden and back off on empty responses.
- A browser child process that exits unsuccessfully or returns invalid output now fails the suite. New checks cover controls, narrow layouts, background date behavior and SponsorBlock. The build verifies the archive before replacing it.
- The live playlist harness checks that playback started before testing a simulated lock. See [the review](docs/review-1.8.md) for results and limitations.

## 1.7.10

- Recognize Media Session play commands as user intent. Apply the initial autoplay block only to the opening video. Preserve a muted start while locked.
- Log remote controls, player replacements, rejected play attempts and background pauses in the lock-screen timeline.
- Add the experimental gap bridge, off by default. Device confirmation remains pending.

## 1.7.9

- Pause automatic playback on first load by default. Improve sound on muted starts and preserve deliberate mute choices.
- Prevent a second click after opening settings.

## 1.7.8

- Add a lock-screen event timeline and simulated playlist tests.
- The namespace changed in this version. When upgrading from an older namespace, disable the previous installation to avoid running two copies.

## 1.7.7

- Correct light-theme detection, audio selection, skip handling, feed dates, grid layout and description cleanup during navigation.
- Reduce background layout work and use the five-character SponsorBlock hash prefix.

## Earlier milestones

| Versions | Changes |
| --- | --- |
| 1.7.0–1.7.6 | Compact controls, description chapters, skip intervals, delayed overlay, media diagnostics and support for separate audio elements |
| 1.6.x | Bottom sheet, toolbar clearance, landscape safe areas, OLED theme and first-tap sound |
| 1.5.x | Members-only filtering, exact upload dates and compact card menus |
| 1.4.0 | Mode and quality settings, lock-screen controls and SponsorBlock preferences |
| 1.2.x–1.3 | Shorts filtering and redirects, multi-column feeds, shelf cleanup and expanded descriptions |
| 1.1.0 | Audio quality, ad handling and SponsorBlock |
| 1.0 | Audio-only streaming, background play, Media Session, live fallback and floating button |
