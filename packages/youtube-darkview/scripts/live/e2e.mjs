// Runs the built extension in the installed Chrome against live YouTube, on a
// 2x screen. Needs `pnpm build` first (the `test:live` script does it) and
// network access. Ads, consent dialogs, and YouTube experiments can make a
// run flaky; every check logs the measurement it is based on.
import { createServer } from 'node:http';

import {
    DARK_VIDEO,
    LECTURE_VIDEO,
    launchWithExtension,
    openPage,
    openVideo,
    overlayLuma,
    overlayState,
    pressShortcut,
    setSettings,
    skipAds,
    sleep,
    waitFor,
} from './browser.mjs';

// a held slide: title and body text on white, with two photographs at the bottom
const SLIDE_SECONDS = 1_500;

const results = [];
const check = (name, ok, detail = '') => {
    results.push({ name, ok: Boolean(ok) });
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  (${detail})` : ''}`);
};

const toastText = (page) =>
    page.evaluate(() => document.querySelector('.youtube-darkview-toast')?.textContent ?? '');

const session = await launchWithExtension();
const page = await openPage(session);
const errors = [];
const cdp = await page.createCDPSession();
await cdp.send('Runtime.enable');
cdp.on('Runtime.exceptionThrown', ({ exceptionDetails }) => {
    if (/contentscript|darkview/i.test(JSON.stringify(exceptionDetails))) {
        errors.push(exceptionDetails.exception?.description ?? exceptionDetails.text);
    }
});

// sends a popup message to every tab, the way the popup reaches a page
const sendToTabs = async (message) => {
    const extensionPage = await session.browser.newPage();
    await extensionPage.goto(`chrome-extension://${session.extensionId}/popup.html`);
    const responses = await extensionPage.evaluate(async (message) => {
        const tabs = await chrome.tabs.query({});
        const answers = [];
        for (const tab of tabs) {
            try {
                answers.push(await chrome.tabs.sendMessage(tab.id, message));
            } catch {
                // a tab without the content script
            }
        }
        return answers;
    }, message);
    await extensionPage.close();
    return responses;
};

try {
    console.log(`Lecture ${LECTURE_VIDEO} at ${SLIDE_SECONDS} s, dark footage ${DARK_VIDEO}`);
    await openVideo(page, LECTURE_VIDEO, { startSeconds: SLIDE_SECONDS });
    await page.click('#movie_player').catch(() => undefined);
    await page.keyboard.press('k').catch(() => undefined);
    await sleep(500);
    await page.evaluate(() => document.querySelector('#movie_player video')?.play());

    // activation
    await page.evaluate(() => document.activeElement?.blur());
    await pressShortcut(page, 'KeyD');
    await sleep(300);
    check(
        'Alt+D activates and says so',
        /^Darkview on · content-aware/.test(await toastText(page)),
        await toastText(page),
    );
    await sleep(4_000);
    await skipAds(page);

    let state = await overlayState(page);
    check(
        'the overlay lies exactly over the video',
        state.visible && JSON.stringify(state.canvasRect) === JSON.stringify(state.videoRect),
        JSON.stringify({ canvas: state.canvasRect, video: state.videoRect }),
    );

    const title = await overlayLuma(page, [0.25, 0.03, 0.5, 0.06]);
    check(
        'the slide background and title are inverted dark',
        title && title.drawn > 0.5 && title.luma < 80,
        JSON.stringify(title),
    );
    const photo = await overlayLuma(page, [0.03, 0.7, 0.25, 0.25]);
    check(
        'the photograph is left to the live video',
        photo && photo.drawn < 0.3,
        JSON.stringify(photo),
    );

    // a pillarboxed slide: the bars stay black, the slide's edge has no white strip
    const leftBar = await overlayLuma(page, [0, 0.1, 0.11, 0.8]);
    const rightBar = await overlayLuma(page, [0.89, 0.1, 0.11, 0.8]);
    check(
        'the black bars beside the slide are never inverted',
        leftBar && rightBar && leftBar.drawn < 0.02 && rightBar.drawn < 0.02,
        JSON.stringify({ leftBar, rightBar }),
    );

    // unchanged frames are skipped
    const before = (await overlayState(page)).stats;
    await sleep(5_000);
    const after = (await overlayState(page)).stats;
    const skipped = (after?.skipped ?? 0) - (before?.skipped ?? 0);
    const full =
        (after?.base ?? 0) + (after?.refined ?? 0) - (before?.base ?? 0) - (before?.refined ?? 0);
    check(
        'unchanged frames are skipped while the slide is held',
        skipped > full * 2,
        JSON.stringify({ skipped, full, partial: (after?.partial ?? 0) - (before?.partial ?? 0) }),
    );

    // sharp output on a paused slide
    await page.evaluate(() => document.querySelector('#movie_player video')?.pause());
    await sleep(1_500);
    state = await overlayState(page);
    check(
        'a paused slide is drawn at device resolution, up to the source',
        state.backing && state.canvasRect && state.backing[0] > state.canvasRect[2],
        JSON.stringify({
            backing: state.backing,
            css: state.canvasRect?.slice(2),
            source: state.source,
        }),
    );
    await page.evaluate(() => document.querySelector('#movie_player video')?.play());

    // invert mode
    await setSettings(session, { mode: 'always' });
    await sleep(800);
    state = await overlayState(page);
    check(
        'invert mode filters the whole video instead',
        state.filter === 'active' && !state.present,
        JSON.stringify({ filter: state.filter, overlay: state.present }),
    );
    await setSettings(session, { mode: 'adaptive' });
    await sleep(800);

    // off
    await page.evaluate(() => document.activeElement?.blur());
    await pressShortcut(page, 'KeyD');
    await sleep(500);
    state = await overlayState(page);
    check(
        'Alt+D again restores the original video',
        !state.present && !state.filter && (await toastText(page)) === 'Darkview off',
    );

    // the shortcut choice
    await setSettings(session, { shortcut: 'alt-shift-d' });
    await sleep(500);
    await pressShortcut(page, 'KeyD');
    await sleep(500);
    const ignored = !(await overlayState(page)).present;
    await pressShortcut(page, 'KeyD', { shift: true });
    await sleep(800);
    check('a chosen Alt+Shift+D replaces Alt+D', ignored && (await overlayState(page)).present);
    await pressShortcut(page, 'KeyD', { shift: true });
    await setSettings(session, { shortcut: 'alt-d' });

    // a channel rule switches on after a reload, and off on another channel
    const channelKey = await page.evaluate(() => {
        const link = document.querySelector(
            'ytd-watch-metadata ytd-video-owner-renderer a[href], ytd-watch-metadata #channel-name a[href]',
        );
        return link ? new URL(link.href).pathname.replace(/\/+$/, '').toLowerCase() : null;
    });
    await setSettings(session, { channelRules: { [channelKey]: 'always' } });
    await openVideo(page, LECTURE_VIDEO, { startSeconds: SLIDE_SECONDS });
    const autoOn = await waitFor(
        page,
        () => Boolean(document.getElementById('youtube-darkview-overlay')),
        10_000,
    );
    check('a channel rule switches Darkview on by itself', autoOn, channelKey);

    await page.evaluate((id) => {
        document.querySelector('ytd-app')?.dispatchEvent(
            new CustomEvent('yt-navigate', {
                bubbles: true,
                composed: true,
                detail: {
                    endpoint: {
                        commandMetadata: {
                            webCommandMetadata: {
                                url: `/watch?v=${id}`,
                                webPageType: 'WEB_PAGE_TYPE_WATCH',
                                rootVe: 3832,
                            },
                        },
                        watchEndpoint: { videoId: id },
                    },
                },
            }),
        );
    }, DARK_VIDEO);
    const autoOff = await waitFor(
        page,
        (id) =>
            document.querySelector('ytd-watch-flexy')?.getAttribute('video-id') === id &&
            !document.getElementById('youtube-darkview-overlay'),
        20_000,
        DARK_VIDEO,
    );
    check('it switches off again on another channel', autoOff);
    await setSettings(session, { channelRules: {} });

    // an embedded player on another site
    const server = createServer((_request, response) => {
        response.writeHead(200, { 'content-type': 'text/html' });
        response.end(
            `<!doctype html><title>course</title><iframe width="960" height="540" src="https://www.youtube.com/embed/${LECTURE_VIDEO}?start=${SLIDE_SECONDS}&autoplay=1&mute=1" allow="autoplay" referrerpolicy="strict-origin-when-cross-origin"></iframe>`,
        );
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const course = await openPage(session);
    await course.goto(`http://127.0.0.1:${server.address().port}/`, {
        waitUntil: 'networkidle2',
        timeout: 60_000,
    });
    await sleep(4_000);
    const answers = await sendToTabs({ type: 'TOGGLE' });
    await sleep(2_000);
    const embed = course.frames().find((frame) => frame.url().includes('/embed/'));
    const embedOverlay = embed
        ? await embed.evaluate(() => Boolean(document.getElementById('youtube-darkview-overlay')))
        : false;
    check(
        'the popup reaches a YouTube player embedded in another site',
        embedOverlay && answers.some((answer) => answer?.status?.active === true),
        JSON.stringify(answers.map((answer) => answer?.status)),
    );
    await course.close();
    server.close();

    check('no content-script errors', errors.length === 0, errors.join(' | ').slice(0, 300));
} finally {
    await session.browser.close();
}

const failed = results.filter((result) => !result.ok);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
process.exitCode = failed.length > 0 ? 1 : 0;
