# YouTube Darkview

YouTube Darkview is a Chrome extension for making bright presentation slides, diagrams, and screen recordings more comfortable to watch without blindly transforming every frame.

## How it works

Press **Alt/Option + D** on a YouTube page or use the popup to activate Darkview. A short status line over the player confirms it, even on a dark scene where nothing changes yet. Activation belongs to that page; it follows the page through YouTube's in-page navigation. Preferences are shared through extension storage.

- **Content-aware** mode inverts only the light regions of the picture: backgrounds and text flip to dark, while colored pixels, photographs, faces, and moving insets keep showing the live video untouched. It stays completely out of the way while the picture is already dark, and the black bars beside a 4:3 slide stay black.
  - It pre-analyzes the video from its own seek-preview thumbnails when activated, so it knows in advance which parts of the timeline are light; where thumbnails are unavailable, or with pre-analysis switched off, it analyzes live.
  - On high-density screens a still slide is redrawn at up to the screen's resolution (never past the video's own), so inverted text stays as sharp as the original.
  - Frames that equal the one on screen are not redrawn, and a small change (a pointer, a caret) is redrawn in place, so a held slide costs little. Rendering follows the video's frames, at most about 30 times a second, and pauses with the video and with hidden tabs.
- **Invert** mode inverts the whole video with a CSS filter.
- **Sensitivity** controls how white a region must be before it is inverted.
- **Intensity** controls how bright the inverted regions remain.

If Chrome prevents canvas access, content-aware mode falls back to whole-video inversion for the current video. The extension does not send video frames or usage data anywhere.

### Switching on by itself

- **Every video**: Darkview switches on for every video you open.
- **This channel**: on a video's page, the popup sets a rule for its channel: **always** (for a lecture channel) or **never**. Rules apply only once YouTube shows the new video's channel, so they never act on the previous video's channel.
- Your own choice wins: turning Darkview off on a video keeps it off for that video. A page the rules switched on switches off again on a video no rule covers; a page you switched on yourself stays on.

### Shortcut

The shortcut is **Alt/Option + D** by default. On Windows and Linux, Alt+D is also Chrome's "focus the address bar", which Darkview takes over on YouTube pages; the popup offers **Alt/Option + Shift + D** instead, or no shortcut. It is ignored while typing in the search box, comments, or any other text field.

### Embedded players

Darkview also works in YouTube players embedded on other sites (course pages, blogs): use the popup on that page, or the shortcut while the player has focus.

## Scope and permissions

The content script runs only on www.youtube.com: the YouTube pages themselves and YouTube players embedded in other pages (`/embed/` frames); YouTube's other internal frames stay inert. The manifest requests only the `storage` permission; it has no background service, remote code, analytics, or network permission.

Pre-analysis reads YouTube's own seek-preview thumbnails, only after you activate Darkview on a video: the storyboard description comes from the page itself (or, after in-page navigation, from the video's watch page on youtube.com), and the thumbnails from `i.ytimg.com`, the same images the player loads when you scrub. Results are cached in extension storage for 8 hours (40 videos at most), never in incognito windows. Settings, including channel rules, stay in extension storage.

## Development

Requirements:

- Node.js 24 or newer
- pnpm 11

```sh
cd packages/youtube-darkview
pnpm install --frozen-lockfile
pnpm check
```

The TypeScript target is ES2024. `pnpm check` validates peer dependencies, formatting/linting, strict types, coverage thresholds, the production Webpack build, the manifest/package file allowlist, bundle budgets, and the Chrome Web Store archive.

Useful commands:

```sh
pnpm typecheck
pnpm test
pnpm test:coverage
pnpm build
pnpm package
pnpm test:live     # the built extension in your installed Chrome, on live YouTube
```

The unpacked extension is written to `distribution/`; the versioned store archive is written to `distribution-zip/`. The store listing text and dashboard answers are in [about/store-listing.md](about/store-listing.md).

To test locally, run `pnpm build`, open `chrome://extensions`, enable Developer mode, choose **Load unpacked**, and select `packages/youtube-darkview/distribution`.

See [docs/ARCHITECTURE.md](packages/youtube-darkview/docs/ARCHITECTURE.md) for how the engine works.
