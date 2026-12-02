# Chrome Web Store listing

Everything the developer dashboard asks for when publishing YouTube Darkview 1.1.0. Paste the text blocks as they are; each paragraph is one line, and the store keeps the line breaks.

## Package

Upload `packages/youtube-darkview/distribution-zip/youtube-darkview-v1.1.0.zip`, built with `pnpm package`. The store has 1.0.2, so 1.1.0 is a valid update. Permissions compared with 1.0.2: `storage` is unchanged and still the only permission. The content script now matches only `https://www.youtube.com/*` instead of every youtube.com subdomain, and runs in all frames of that host so it can work inside YouTube players embedded on other sites; both stay within the host already granted, so existing users get the update without a permission prompt.

## Summary

The store shows the manifest `description` as the summary (125 of 132 characters):

```text
Dark view for bright YouTube slides and screen recordings: inverts only the light regions, keeping photos, faces, and colors.
```

## Description

```text
YouTube Darkview makes bright lecture slides, diagrams, and screen recordings comfortable to watch in a dark room, without turning the whole video into a negative.

Content-aware mode inverts only the light regions of the picture: white backgrounds and black text flip to dark, while photographs, faces, colored figures, and moving insets keep showing the live video untouched. Dark scenes are left alone, and the black bars beside a slide stay black. On high-density screens a still slide is redrawn sharp, up to the screen's resolution.

How to use it:
• Press Alt+D (Option+D on Mac) on a YouTube video, or use the popup
• A short message over the player confirms it
• Choose Alt+Shift+D instead, or no shortcut, if Alt+D is taken on your system

Switching on by itself:
• Turn it on for every video
• Or set a rule for a channel: always on for your lecture channels, never for others

Settings:
• Content-aware or whole-video invert
• Sensitivity: how white a region must be before it is inverted
• Intensity: how bright the inverted regions remain
• Pre-analysis: reads the video's own seek-preview thumbnails to know in advance which parts are light

Works in YouTube players embedded on other sites, too.

Privacy
YouTube Darkview has no analytics and sends nothing to its developer or anyone else. Video frames are processed on your device and never stored or transmitted. Pre-analysis loads the video's seek-preview thumbnails from YouTube itself, only after you switch Darkview on for that video. Your settings stay in your browser's extension storage.

More for YouTube from the same developer: https://watch.plurid.com
```

## Homepage

In the listing's homepage field: `https://watch.plurid.com/darkview`. The last line of the description points to the other extensions; it is the only way these users hear of them.

## Privacy practices tab

**Single purpose:**

```text
YouTube Darkview makes bright YouTube videos (slides, diagrams, screen recordings) comfortable to watch by darkening their light regions while leaving photographs, faces, and colors as they are.
```

**Permission justification, `storage`:**

```text
Saves the user's settings (mode, sensitivity, intensity, shortcut, automatic activation and channel rules) and a short-lived local cache of the light/dark analysis of videos the user activated Darkview on.
```

**Host permission justification (content script on `https://www.youtube.com/*`, all frames):**

```text
The extension darkens the YouTube video player on YouTube pages and in YouTube players embedded in other pages. It reads the video frames on the user's device to decide which regions to darken, and YouTube's own seek-preview thumbnails to analyze the video in advance.
```

**Remote code:** No. All code ships in the package.

**Data usage:** the declaration "does not collect or use your data" stays accurate. Video frames are processed on the device and never stored or transmitted. After the user activates Darkview on a video, the extension requests that video's seek-preview thumbnails (and, after in-page navigation, its watch page) from YouTube's own servers; these requests carry no cookies and nothing about the user, and their results are cached locally for 8 hours, never in incognito windows. Keep the three certifications checked: not sold to third parties, not used for purposes unrelated to the item's single purpose, and not used to determine creditworthiness.

## Screenshots

The images in `about/images/` predate 1.1.0. Before submitting, capture new 1280x800 screenshots showing: a light lecture slide with Darkview on (photographs untouched, black bars intact), the same slide without it, the popup, and an embedded lecture on another site.

## Before submitting

Run `pnpm check` and `pnpm test:live` in `packages/youtube-darkview`, then try the extension signed in, in a normal Chrome profile: a long lecture (pre-analysis, then an hour of playback), a live stream, a 60 fps screen recording, fullscreen and theater mode, a channel rule over the every-video switch, and an embedded lecture on a course page.
