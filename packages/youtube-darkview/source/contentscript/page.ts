// YouTube watch-page markup, verified against live pages (shared with YouTube
// Side, which reads the same elements); every other module reads the page
// through these adapters so selector drift stays in one place
const WATCH_FLEXY = 'ytd-watch-flexy';
const VIDEO_ID_PATTERN = /^[\w-]{6,20}$/;
const CHANNEL_LINK =
    'ytd-watch-metadata ytd-video-owner-renderer a[href], ytd-watch-metadata #channel-name a[href]';
const CHANNEL_NAME = 'ytd-watch-metadata #channel-name a, ytd-watch-metadata ytd-channel-name a';

export type PageKind = 'watch' | 'embed' | 'shorts' | 'other';

/** The video a page shows: `/watch?v=`, `/embed/{id}`, or `/shorts/{id}`. */
export const videoIdFromUrl = (href: string): string | undefined => {
    try {
        const url = new URL(href);
        const watchId = url.pathname === '/watch' ? url.searchParams.get('v') : null;
        const pathId = /^\/(?:embed|shorts)\/([\w-]+)/.exec(url.pathname)?.[1];
        const videoId = watchId ?? pathId;
        return videoId && VIDEO_ID_PATTERN.test(videoId) ? videoId : undefined;
    } catch {
        return undefined;
    }
};

export const pageKind = (href: string): PageKind => {
    try {
        const { pathname } = new URL(href);
        if (pathname === '/watch') {
            return 'watch';
        }
        if (pathname.startsWith('/embed/')) {
            return 'embed';
        }
        if (pathname.startsWith('/shorts/')) {
            return 'shorts';
        }
        return 'other';
    } catch {
        return 'other';
    }
};

/**
 * The script runs in every www.youtube.com frame: the page itself, and
 * YouTube players embedded on other sites (`/embed/`). YouTube's own other
 * iframes (live chat, internal frames) stay inert.
 */
export const shouldRun = (frameIsTop: boolean, href: string): boolean =>
    frameIsTop || pageKind(href) === 'embed';

/**
 * YouTube switches the URL and the video before the watch metadata: the
 * channel link still names the previous video's channel until
 * `ytd-watch-flexy[video-id]` flips. Reading it earlier applies the wrong rule.
 */
export const isPageDataCurrent = (
    videoId: string | undefined,
    root: Document = document,
): boolean => {
    if (!videoId) {
        return false;
    }
    const flexy = root.querySelector(WATCH_FLEXY);
    if (!flexy?.hasAttribute('video-id')) {
        // unknown markup: do not block on a signal that does not exist
        return true;
    }
    return flexy.getAttribute('video-id') === videoId;
};

export const getWatchFlexy = (root: Document = document): HTMLElement | null =>
    root.querySelector<HTMLElement>(WATCH_FLEXY);

/** The channel's URL path, lower-cased (`/@handle`, `/channel/UC...`), once current. */
export const readChannelKey = (root: Document = document): string | undefined => {
    const link = root.querySelector<HTMLAnchorElement>(CHANNEL_LINK);
    if (!link?.href) {
        return undefined;
    }
    try {
        const path = new URL(link.href).pathname.replace(/\/+$/, '').toLowerCase();
        return path.startsWith('/') && path.length > 1 ? path : undefined;
    } catch {
        return undefined;
    }
};

export const readChannelName = (root: Document = document): string =>
    root.querySelector(CHANNEL_NAME)?.textContent?.trim() ?? '';

/** The player element, for the status line shown over the video. */
export const getPlayer = (root: Document = document): HTMLElement | null =>
    root.querySelector<HTMLElement>('#movie_player') ??
    root.querySelector<HTMLElement>('.html5-video-player');
