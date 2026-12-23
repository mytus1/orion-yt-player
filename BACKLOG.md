# Open verification and follow-up

## Locked playlist transition

Run the [device comparison](HANDOFF.md#next-decision) first. Use the event order in **Details → Locked screen** to choose the next investigation. These are hypotheses.

| Observation | Inspect next |
| --- | --- |
| A pause command immediately precedes the stall | Check external controls and preserve deliberate pauses. |
| Autoplay protection stops a later track | Check `sawTap`, `openVid` and Media Session intent. |
| No timer ran until unlock | Compare Bridge off and on for possible iOS suspension. |
| Play rejected with NotAllowedError | Check audio-session state and whether the player switched media elements. |
| Timers ran but frame callbacks waited with no media load | Compare scheduler events before and after unlock. |
| Load started and then stalled or errored | Inspect the media error, network state and any intervening ad. |

Background references include [WebKit audio session handling](https://github.com/WebKit/WebKit/blob/main/Source/WebCore/platform/audio/cocoa/MediaSessionManagerCocoa.mm), [WebKit issue 261554](https://bugs.webkit.org/show_bug.cgi?id=261554) and [Orion issue 12181](https://orionfeedback.org/d/12181-auto-play-next-video-on-youtube-broken-ios). Check the target OS before assuming any particular implementation.

## Remaining device checks

- **Playback** — Scrub a long mix, step chapters, try all skip intervals, check first-tap sound and confirm the correct audio element and position in Details. Compare long seeks with the script disabled.
- **Layout** — Try both orientations, light and dark themes, VoiceOver, expanded and collapsed browser toolbars, comments and search overlays. Measure any overlap before changing the 96 pt guard.
- **Integration** — Test signed-in playback, live fallback, an actual ad, SponsorBlock skip and mute, menu captions after Apply, and preference retention after relaunch. If the script stops loading, check for changed quotes in the stored copy.
- **Energy** — Compare similar listening sessions with and without the bridge. Track actual transferred media bytes separately from discarded data.

## Needs the real site

Reported by the 1.8.2 review but not confirmed, so left unchanged.

- **Search on wide screens.** With the default columns, a fixture of desktop search results squeezed the text column to nothing. Its YouTube styles were approximations. Check `www.youtube.com/results` on a desktop and an iPad in landscape before changing the grid.
- **Sound after an ad.** Pressing Play during a muted ad turns the sound on when the ad ends, without a new tap. Check on the iPhone that Orion does not pause the video at that point.
- **Ads as long as the video.** An ad within two seconds of the video's own length is muted but not jumped past, because it cannot be told apart from the video.
- **Reused feed cards.** A card reused for a video with the same relative age might keep the previous exact date.
- **Shorts from newer responses.** Check whether `get_watch` responses still carry Shorts, and whether a Short opened with the filter off is limited to 144p.
- **Shorts links inside text.** The script removes them, leaving a gap in the sentence. This is deliberate and tested. Opening them in the normal player is an alternative.

## Deferred ideas

Consider using native YouTube chapters when description timestamps are absent and allowing chapter navigation from lock-screen controls. Keep these separate from the playlist investigation.
