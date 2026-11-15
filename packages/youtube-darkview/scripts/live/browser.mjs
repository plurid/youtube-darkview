import path from 'node:path';
import { fileURLToPath } from 'node:url';

import puppeteer from 'puppeteer-core';

export const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
export const distributionDirectory = path.join(packageRoot, 'distribution');

// a lecture with long light slides and photographs (the photo-protection
// reference), and a dark, colorful animation
export const LECTURE_VIDEO = process.env.LIVE_LECTURE_VIDEO || 'K8BmMU1Tm-I';
export const DARK_VIDEO = process.env.LIVE_DARK_VIDEO || 'aircAruvnKk';

export const sleep = (ms) =>
    new Promise((resolve) => {
        setTimeout(resolve, ms);
    });

export const watchUrl = (videoId, startSeconds = 0) =>
    `https://www.youtube.com/watch?v=${videoId}${startSeconds > 0 ? `&t=${startSeconds}s` : ''}`;

/**
 * Launches the installed Chrome with an unpacked extension (the current build
 * by default) on a high-density viewport, where sharp output matters.
 */
export const launchWithExtension = async ({
    width = 1600,
    height = 1000,
    deviceScaleFactor = 2,
    extensionDirectory = distributionDirectory,
} = {}) => {
    const browser = await puppeteer.launch({
        ...(process.env.CHROME_PATH
            ? { executablePath: process.env.CHROME_PATH }
            : { channel: 'chrome' }),
        headless: !process.env.HEADFUL,
        pipe: true,
        enableExtensions: true,
        args: [
            `--window-size=${width},${height}`,
            '--lang=en-US',
            '--mute-audio',
            '--autoplay-policy=no-user-gesture-required',
        ],
        defaultViewport: { width, height, deviceScaleFactor },
    });

    const extensionId = await browser.installExtension(extensionDirectory);
    // YouTube serves a reduced page to user agents that announce headless Chrome
    const userAgent = (await browser.userAgent()).replace('HeadlessChrome', 'Chrome');

    return { browser, extensionId, userAgent };
};

export const openPage = async (session) => {
    const page = await session.browser.newPage();
    await page.setUserAgent(session.userAgent);
    return page;
};

/** Fresh profiles in the EU get a cookie dialog that traps keyboard focus. */
export const dismissConsent = async (page) => {
    const dismissed = await page.evaluate(() => {
        const reject = [
            ...document.querySelectorAll(
                'tp-yt-paper-dialog button, ytd-consent-bump-v2-lightbox button',
            ),
        ].find((button) =>
            /^Reject/i.test(button.getAttribute('aria-label') || button.textContent?.trim() || ''),
        );
        reject?.click();
        return Boolean(reject);
    });

    if (dismissed) {
        await sleep(3_000);
    }
    return dismissed;
};

/** Waits out pre-roll and mid-roll ads, skipping them when YouTube allows it. */
export const skipAds = async (page, timeout = 60_000) => {
    const startedAt = Date.now();
    while (Date.now() - startedAt < timeout) {
        const adShowing = await page.evaluate(() => {
            const player = document.querySelector('#movie_player');
            if (!player?.classList.contains('ad-showing')) {
                return false;
            }
            document
                .querySelector(
                    '.ytp-skip-ad-button, .ytp-ad-skip-button-modern, .ytp-ad-skip-button',
                )
                ?.click();
            return true;
        });
        if (!adShowing) {
            return true;
        }
        await sleep(500);
    }
    return false;
};

// automated, logged-out sessions cannot stream ranges past the initial buffer, so
// positions are set with the start-time URL parameter rather than by seeking
export const openVideo = async (page, videoId, { startSeconds = 0 } = {}) => {
    await page.goto(watchUrl(videoId, startSeconds), {
        waitUntil: 'networkidle2',
        timeout: 60_000,
    });
    await sleep(1_500);
    await dismissConsent(page);
    await skipAds(page);
};

export const pressShortcut = async (page, code, { shift = false } = {}) => {
    await page.keyboard.down('Alt');
    if (shift) {
        await page.keyboard.down('Shift');
    }
    await page.keyboard.press(code);
    if (shift) {
        await page.keyboard.up('Shift');
    }
    await page.keyboard.up('Alt');
};

/** Polls a page function until it returns a truthy value; resolves null on timeout. */
export const waitFor = async (page, predicate, timeout = 15_000, ...args) => {
    const startedAt = Date.now();
    while (Date.now() - startedAt < timeout) {
        const value = await page.evaluate(predicate, ...args).catch(() => null);
        if (value) {
            return value;
        }
        await sleep(250);
    }
    return null;
};

/** Writes settings the way the popup does, from an extension page. */
export const setSettings = async (session, values) => {
    const page = await session.browser.newPage();
    await page.goto(`chrome-extension://${session.extensionId}/popup.html`);
    await page.evaluate(async (values) => {
        const { youtubeDarkviewOptions: stored } =
            await chrome.storage.local.get('youtubeDarkviewOptions');
        await chrome.storage.local.set({
            youtubeDarkviewOptions: { version: 2, ...(stored ?? {}), ...values },
        });
    }, values);
    await page.close();
};

/** The overlay as the viewer sees it, and the render statistics it publishes. */
export const overlayState = (page) =>
    page.evaluate(() => {
        const canvas = document.getElementById('youtube-darkview-overlay');
        const video = document.querySelector('#movie_player video');
        const canvasRect = canvas?.getBoundingClientRect();
        const videoRect = video?.getBoundingClientRect();
        let stats = null;
        try {
            stats = JSON.parse(canvas?.dataset.darkviewStats ?? 'null');
        } catch {
            stats = null;
        }
        return {
            present: Boolean(canvas),
            visible: canvas?.style.visibility === 'visible',
            backing: canvas ? [canvas.width, canvas.height] : null,
            canvasRect: canvasRect
                ? [canvasRect.left, canvasRect.top, canvasRect.width, canvasRect.height].map(
                      Math.round,
                  )
                : null,
            videoRect: videoRect
                ? [videoRect.left, videoRect.top, videoRect.width, videoRect.height].map(Math.round)
                : null,
            source: video ? [video.videoWidth, video.videoHeight] : null,
            filter: video?.getAttribute('data-youtube-darkview') ?? null,
            stats,
            time: video?.currentTime ?? null,
            paused: video?.paused ?? null,
            ad: Boolean(document.querySelector('#movie_player')?.classList.contains('ad-showing')),
        };
    });

/** Mean luma of the drawn pixels in a region of the overlay, and the share of the region drawn. */
export const overlayLuma = (page, region = [0.1, 0.1, 0.3, 0.2]) =>
    page.evaluate((region) => {
        const canvas = document.getElementById('youtube-darkview-overlay');
        if (!canvas || canvas.width < 2) {
            return null;
        }
        const [rx, ry, rw, rh] = region;
        const context = canvas.getContext('2d');
        const data = context.getImageData(
            Math.round(canvas.width * rx),
            Math.round(canvas.height * ry),
            Math.max(1, Math.round(canvas.width * rw)),
            Math.max(1, Math.round(canvas.height * rh)),
        ).data;
        // the overlay draws only its inversions; transparent pixels show the video
        let total = 0;
        let drawn = 0;
        for (let index = 0; index < data.length; index += 4) {
            if (data[index + 3] === 0) {
                continue;
            }
            drawn += 1;
            total += 0.2126 * data[index] + 0.7152 * data[index + 1] + 0.0722 * data[index + 2];
        }
        return {
            luma: drawn ? Math.round(total / drawn) : null,
            drawn: Math.round((drawn / (data.length / 4)) * 100) / 100,
        };
    }, region);

/** CPU time of the page's renderer over a window, from CDP metrics. */
export const measureCpu = async (page, seconds = 10) => {
    const cdp = await page.createCDPSession();
    await cdp.send('Performance.enable');
    const read = async () => {
        const { metrics } = await cdp.send('Performance.getMetrics');
        const value = (name) => metrics.find((metric) => metric.name === name)?.value ?? 0;
        return { task: value('TaskDuration'), script: value('ScriptDuration') };
    };
    const before = await read();
    await sleep(seconds * 1_000);
    const after = await read();
    await cdp.detach();
    return {
        taskPerSecond: Math.round(((after.task - before.task) / seconds) * 1_000),
        scriptPerSecond: Math.round(((after.script - before.script) / seconds) * 1_000),
    };
};
