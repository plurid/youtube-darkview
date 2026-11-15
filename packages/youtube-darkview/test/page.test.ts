import { describe, expect, it } from '@jest/globals';

import { resolveActivation } from '~contentscript/activation';
import {
    isPageDataCurrent,
    pageKind,
    readChannelKey,
    readChannelName,
    shouldRun,
    videoIdFromUrl,
} from '~contentscript/page';
import { matchesShortcut, shortcutLabel } from '~contentscript/shortcut';

describe('page adapter', () => {
    it('reads the video of watch pages, embeds, and shorts', () => {
        expect(videoIdFromUrl('https://www.youtube.com/watch?v=K8BmMU1Tm-I&t=13')).toBe(
            'K8BmMU1Tm-I',
        );
        expect(videoIdFromUrl('https://www.youtube.com/embed/K8BmMU1Tm-I?start=10')).toBe(
            'K8BmMU1Tm-I',
        );
        expect(videoIdFromUrl('https://www.youtube.com/shorts/abcDEF123-_')).toBe('abcDEF123-_');
        expect(videoIdFromUrl('https://www.youtube.com/results?v=K8BmMU1Tm-I')).toBeUndefined();
        expect(videoIdFromUrl('https://www.youtube.com/watch?v=bad!')).toBeUndefined();
        expect(videoIdFromUrl('not a url')).toBeUndefined();

        expect(pageKind('https://www.youtube.com/watch?v=x')).toBe('watch');
        expect(pageKind('https://www.youtube.com/embed/x')).toBe('embed');
        expect(pageKind('https://www.youtube.com/shorts/x')).toBe('shorts');
        expect(pageKind('https://www.youtube.com/live_chat?v=x')).toBe('other');
        expect(pageKind('not a url')).toBe('other');
    });

    it('runs in the page itself and in embedded players, never in YouTube’s other frames', () => {
        expect(shouldRun(true, 'https://www.youtube.com/watch?v=K8BmMU1Tm-I')).toBe(true);
        expect(shouldRun(false, 'https://www.youtube.com/embed/K8BmMU1Tm-I')).toBe(true);
        expect(shouldRun(false, 'https://www.youtube.com/live_chat?v=K8BmMU1Tm-I')).toBe(false);
    });

    it('reads the channel only once the page shows the current video', () => {
        document.body.innerHTML = `
            <ytd-watch-flexy video-id="previous01"></ytd-watch-flexy>
            <ytd-watch-metadata>
                <ytd-video-owner-renderer><a href="https://www.youtube.com/@Lectures/">avatar</a></ytd-video-owner-renderer>
                <div id="channel-name"><a href="/@Lectures"> Lectures </a></div>
            </ytd-watch-metadata>`;
        expect(isPageDataCurrent('current01')).toBe(false);
        expect(isPageDataCurrent(undefined)).toBe(false);
        document.querySelector('ytd-watch-flexy')?.setAttribute('video-id', 'current01');
        expect(isPageDataCurrent('current01')).toBe(true);
        expect(readChannelKey()).toBe('/@lectures');
        expect(readChannelName()).toBe('Lectures');

        // unknown markup does not block the rules
        document.body.innerHTML = '';
        expect(isPageDataCurrent('current01')).toBe(true);
        expect(readChannelKey()).toBeUndefined();
    });
});

describe('activation rules', () => {
    const base = {
        manual: undefined,
        channelRule: undefined,
        autoActivate: false,
        activatedByRule: false,
    };

    it.each([
        ['nothing applies: leave the tab as it is', {}, 'keep'],
        [
            'the user turned it on for this video',
            { manual: true, channelRule: 'never' as const },
            'on',
        ],
        ['the user turned it off for this video', { manual: false, autoActivate: true }, 'off'],
        ['a channel always rule', { channelRule: 'always' as const }, 'on'],
        [
            'a channel never rule beats every video',
            { channelRule: 'never' as const, autoActivate: true },
            'off',
        ],
        ['every video', { autoActivate: true }, 'on'],
        ['a rule-opened tab closes on an uncovered video', { activatedByRule: true }, 'off'],
    ])('%s', (_name, patch, expected) => {
        expect(resolveActivation({ ...base, ...patch })).toBe(expected);
    });
});

describe('shortcut choice', () => {
    const chord = { altKey: true, code: 'KeyD', ctrlKey: false, metaKey: false, repeat: false };

    it('matches the chosen chord only', () => {
        expect(matchesShortcut(chord, 'alt-d')).toBe(true);
        expect(matchesShortcut({ ...chord, shiftKey: true }, 'alt-d')).toBe(false);
        expect(matchesShortcut({ ...chord, shiftKey: true }, 'alt-shift-d')).toBe(true);
        expect(matchesShortcut(chord, 'alt-shift-d')).toBe(false);
        expect(matchesShortcut(chord, 'off')).toBe(false);
        expect(matchesShortcut({ ...chord, isComposing: true }, 'alt-d')).toBe(false);
        expect(shortcutLabel('alt-d')).toBe('⌥ + D');
        expect(shortcutLabel('alt-shift-d')).toBe('⌥ + ⇧ + D');
        expect(shortcutLabel('off')).toBe('off');
    });
});
