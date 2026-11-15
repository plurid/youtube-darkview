# Architecture

The engine of YouTube Darkview as of manifest 1.1.0 (the store has 1.0.2). This document describes what exists; the forward design for maps lives in [MAPS.md](./MAPS.md).

## Overview

YouTube Darkview is a Manifest V3 Chrome extension with two entry points and no background service worker:

- `source/contentscript/index.ts`, injected into every `https://www.youtube.com/*` frame at `document_idle` (`all_frames`). It runs in the top frame and in `/embed/` players embedded on other sites; YouTube's other internal frames (live chat and the like) stay inert. It creates a `DarkviewEngine` and the `DarkviewController` that drives it.
- `source/popup/index.tsx`, the toolbar popup (React, styled-components, plurid components). Reads and writes shared preferences, toggles the engine on the active tab, and sets channel rules.

The only permission is `storage`. Network use is limited to pre-analysis (below), only after the user activates Darkview on a video.

## Modules

| Module | Responsibility |
|---|---|
| `contentscript/controller.ts` | `DarkviewController`: shortcut, popup messages, stored settings, activation rules across in-page navigation, status lines |
| `contentscript/engine.ts` | `DarkviewEngine` (lifecycle, video binding, scheduling, rate cap, effects) and `CanvasBlockOverlay` (the renderer) |
| `contentscript/blocks.ts` | Pure pixel logic: `measureLightness`, `analyzeBlocks`, `applyBlockDecisions`, `outputRectForArea`, `FrameGate`, `SENSITIVITY_PROFILES` |
| `contentscript/geometry.ts` | Pure render planning: `renderGeometry` (object-fit and output sizes), change detection (`lumaOf`, `compareProbes`, `changedBox`, `drawnCellMask`), and the render policy (`nextRenderAction`, `needsCheck`) |
| `contentscript/page.ts` | YouTube page adapter: video id (watch, embed, shorts), page kind, `isPageDataCurrent`, channel key and name, the player |
| `contentscript/activation.ts` | `resolveActivation`: the activation rules as a pure function |
| `contentscript/shortcut.ts` | `matchesShortcut` (chosen chord, AltGr-safe), `isEditableTarget` |
| `contentscript/toast.ts` | The status line over the player |
| `contentscript/storyboard.ts`, `timeline.ts`, `mapcache.ts` | Pre-analysis: storyboard spec and sprites, the gate timeline, the local cache |
| `data/settings.ts` | Settings schema v2, normalization, legacy migration, storage IO |
| `data/messages.ts` | Typed popup to page messages (`GET_STATE`, `TOGGLE`, `APPLY_CHANNEL_RULE`) and `DarkviewStatus` |

## The two modes

- **`always`** ("invert" in the popup): a CSS filter on the video element, `invert(1) hue-rotate(180deg) brightness(var(--youtube-darkview-intensity, 0.9)) contrast(0.92) saturate(0.9)`, applied through the `data-youtube-darkview` attribute and a `<style>` element. Whole-frame, cheap, dumb.
- **`adaptive`** ("content-aware" in the popup): an overlay `<canvas>` (`youtube-darkview-overlay`) placed exactly over the visible picture inside the video's container (`.html5-video-container`, `position: relative; z-index: 10`, so the overlay can never cover captions or controls). It draws **only the pixels it inverts**; every other pixel is transparent and shows the live video: photographs, faces, colored figures, and moving insets stay native, at the video's own frame rate.

## The content-aware decision ladder

Analysis always runs on a frame the size of the player in CSS pixels with 20 px blocks, the resolution every threshold below was calibrated at. Four levels, all in `blocks.ts`:

1. **Frame gate.** `measureLightness` samples the frame and reports the share of *background* pixels: `luminance ≥ 204` and `chroma ≤ 41`, bright and nearly neutral, which deliberately excludes pale skin, sepia photographs, and sky. `FrameGate` applies hysteresis: 2 consecutive qualifying frames to switch on, 3 to switch off (1 each for paused frames). The live gate reads a 160x90 probe; a pre-analyzed timeline decides first where it has coverage.
2. **Block qualification.** A block qualifies when its background share reaches the profile's `blockFraction`.
3. **Photo protection.** Blocks of continuous neutral tone (neutral mid-tone share ≥ 0.35 with luminance variance ≥ 50) seed connected components; components of 4 or more blocks are protected as bounding boxes, with hysteresis and a sparse-component rule. See [PHOTO_PROTECTION.md](./PHOTO_PROTECTION.md).
4. **Per-pixel keying.** Inside qualified blocks a pixel flips when it is background or neutral ink (`chroma ≤ 24`); in blocks that border a qualified region only background and near-black ink (`luminance ≤ 90`) flip. Inverted channels are scaled by intensity: `out = (255 − in) × intensity`.

**Bars.** `analyzeBlocks` also finds letterbox and pillarbox bars: edge columns or rows that are at least 97 % near-black (`luminance ≤ 24`), searched up to a third of each side. Pixels in the bars are never inverted. Without this, a border block holding only bar pixels flipped them as "dark ink" and painted a white strip down the edge of every 4:3 slide.

### Sensitivity profiles

| Sensitivity | `gateRatio` | `blockFraction` |
|---|---|---|
| low | 0.45 | 0.65 |
| balanced | 0.35 | 0.5 |
| high | 0.28 | 0.4 |

Calibrated against live measurements (2026-07-22): light lecture slides measure 0.40 to 0.75 background ratio even when dense with figures; dark and colorful footage stays well below 0.3.

## Rendering

`analyzeBlocks` returns per-block decisions; `applyBlockDecisions` applies them to a frame of the same picture at any resolution, mapping each output pixel to its block through rounded block edges, so every output pixel belongs to exactly one block. Applying at 2x or 3x gives exactly the nearest-neighbor upscale of the 1x output (tested), so a sharper output never changes which blocks invert.

**Geometry** (`renderGeometry`). The overlay draws exactly the pixels the video shows: YouTube sizes its video with `object-fit: cover`, which crops a sliver when the box and the frame differ in aspect; `contain`, `scale-down`, `none`, and `fill` are handled too. Two output sizes:

- **base**: one canvas pixel per CSS pixel, today's cost; analysis always runs at this size;
- **target**: up to device pixels, never past the source's own pixels, capped at about 2.1 MP. It is used only when it is at least 1.3x the base area (so a 1x screen or a low-resolution source never "refines" into a softer copy).

**What a frame costs** (`CanvasBlockOverlay.render`, `nextRenderAction`):

1. A pre-analyzed timeline answering "unlit" hides the overlay; nothing is drawn or read.
2. Otherwise the gate decides from its probe; an unlit frame hides the overlay.
3. A lit frame reads a 320x180 luma probe (`imageSmoothingQuality = 'medium'`) and compares it with the probe of the frame on screen, **only where the overlay draws** (`drawnCellMask`, grown by one cell): changes in transparent regions show live anyway. "Changed" means any cell moved by 6 or more luma steps, or the mean by 1 or more.
4. Unchanged: **skip** (the canvas keeps showing its render), with a full refresh every second.
5. A small change (at most 15 % of the picture, at least one cell over threshold): **redrawn in place** from the last analysis, only the blocks under the change plus one block of margin (`outputRectForArea`), at the current sharpness. Only the redrawn probe cells become current, so drift elsewhere is still caught.
6. Anything else (a new slide, scrolling, a fade): a full render with fresh analysis. A picture unchanged for 250 ms (or paused) is rendered once more at the target size; only changes that keep coming (two within 300 ms) return to the base size.
7. A picture unchanged for 1.5 s is checked only every 60 ms (every other frame at 30 fps): each check reads a probe back from the GPU (about 2 ms, measured 2026-11-15, nearly independent of size).

**Explicit invalidation.** `OverlayRenderer.invalidate(newPicture?)` is called on source changes (`configureVideo`, which also forgets the photo mask and comparison frame of the previous video), seeks, a return from a hidden tab, resizes, settings changes, and timeline arrival. The overlay also invalidates itself when its geometry, options, or decision source change (an ad starting or ending), when re-attached, and after being hidden. `render(video, options, gate, reason)` returns `'rendered' | 'skipped' | 'hidden'`; only `'frame'` renders may skip.

**Statistics.** The overlay publishes its counters (`base`, `refined`, `partial`, `skipped`, `hidden`, `checks`, `gateProbes`, average render ms, total busy ms, tier) as JSON in `data-darkview-stats`, at most once a second, for the live checks.

### Measured cost

Renderer CPU over 10 s of playback on a 2x screen, 1112x626 player, 720p source (`K8BmMU1Tm-I`, 2026-11-15; YouTube alone measures about 21 ms/s):

| Scene | 1.0.x engine | 1.1.0 |
|---|---|---|
| Held slide, presenter's pointer moving | 314 ms/s | about 154 ms/s, sharper output |
| Slide with a playing microscopy inset | 287 ms/s | about 167 ms/s |

What remains on a held slide is mostly the per-frame change check while something on screen keeps moving.

## Scheduling

- Rendering is paced by `requestVideoFrameCallback` (fallback: a 33 ms timer that refuses paused videos). Frame callbacks are rate-capped: a render waits at least `max(25 ms, 3 × average render cost)` since the last one, and while the overlay is hidden checks run about 15 times a second (the gate's two-frame entry still reacts within about 130 ms). Event-triggered renders (pause, seek, resize, settings) are never capped; the loop always re-arms.
- A `ResizeObserver` on the bound video re-renders paused frames when geometry changes.
- The pre-analyzed timeline is bypassed while the player shows an ad (`.ad-showing`).
- A hidden document suspends the loop.
- Video binding: the engine picks the largest connected `<video>`, re-evaluated 100 ms after DOM mutations; `emptied` and `loadeddata` reconfigure on source swaps; `seeked` resumes the loop.

## Effects and failures

`DarkviewStatus.effect`: `off`, `monitoring` (no video bound), `applied`, `fallback`. Only a throw counts as a render failure: a zero-size box (a hidden player, a transition) returns `'hidden'`, and skipped frames neither fail nor recover. Three consecutive failures (a tainted canvas, say) detach the overlay and apply the whole-frame filter; a settings change or a new source retries. Any throw hides the canvas first, so a half-drawn canvas never shows. A sharp render that fails turns the sharp tier off for that geometry and renders at base size in the same call.

## Activation

`DarkviewController` handles activation for each page:

- **The shortcut** (`alt-d` by default, or `alt-shift-d`, or `off`) toggles; ignored in editable targets and during IME composition. On Windows and Linux Alt+D is also Chrome's "focus address bar", which the page-level handler takes over on YouTube; hence the choice.
- **Rules** (`resolveActivation`): the user's own toggle for the current video wins; then the channel rule (`always`, `never`); then the every-video switch. A page the rules switched on switches off on a video no rule covers; a page the user switched on stays on across videos. Rules are evaluated on `yt-navigate-finish`, `yt-page-data-updated`, the `ytd-watch-flexy[video-id]` flip (the channel link still names the previous video before it), and settings changes. Embeds have no channel; the every-video switch applies there.
- **Messages**: `GET_STATE` returns `{ active, effect, channel? }`; `TOGGLE` is a manual toggle; `APPLY_CHANNEL_RULE { channelKey, rule }` stores the rule and applies it at once.
- **Status lines**: every toggle and every automatic activation shows a short line over the player ("Darkview on · content-aware (this channel)").

## Pre-analysis

On activation (and only then) the engine asks for a gate timeline: the storyboard spec comes from the page's own inline player response when it describes the requested video (direct loads), otherwise from a fetch of the video's watch page (after in-page navigation the inline response still names the first video); sprites come from `i.ytimg.com`. See [STORYBOARDS.md](./STORYBOARDS.md) and [MAPS.md](./MAPS.md). Results are cached (`mapcache.ts`, 40 videos, 8 hours, never in incognito).

## Settings

Schema v2 in `chrome.storage.local` under `youtubeDarkviewOptions`: `{ version: 2, mode, sensitivity, intensity (0.65 to 1), preanalysis, shortcut ('alt-d' | 'alt-shift-d' | 'off'), autoActivate, channelRules (channel path to 'always' | 'never', at most 100, newest kept) }`. `normalizeSettings` accepts anything (unknown means defaults), fills missing additive fields, and migrates the legacy v1 shape. The popup saves sliders 200 ms after the hand rests and writes a pending change when it closes.

## Live checks

`pnpm test:live` builds and runs `scripts/live/e2e.mjs` in the installed Chrome on a 2x screen, against live YouTube: activation and its status line, overlay alignment, dark inversion of slide text with photographs left live, untouched black bars, frame skipping on a held slide, sharp output on a paused slide, invert mode, switching off, the shortcut choice, a channel rule switching on after a reload and off on another channel, an embedded player on a local page, and no content-script errors. Ads and YouTube experiments can make a run flaky; each check logs its measurement.

## Testability seams

- `DarkviewEngineOptions.overlayFactory` injects the renderer; `CanvasBlockOverlay` takes `createCanvas` (per role: display, work, probe, diff) and `now`.
- `blocks.ts` and `geometry.ts` are entirely pure; `PixelFrame` accepts any indexable pixel buffer.
- `DarkviewController` takes the engine interface, `toast`, `load`, and `save`.
- Storage IO accepts injected readers and writers; `StoryboardIO` injects fetches and the page's scripts.

## Invariants

1. Video pixels are read only inside the viewer's own player session, on the client.
2. No background service worker; `storage` is the only permission; requests go only to YouTube's own hosts, only after activation.
3. Failure degrades toward the dumb-but-safe whole-frame filter, never toward broken frames.
4. Analysis never changes resolution; a sharper output never changes which blocks invert.
5. The npm package version and the Chrome Web Store lineage (`source/manifest.json`) are decoupled; the store version must strictly increase.
