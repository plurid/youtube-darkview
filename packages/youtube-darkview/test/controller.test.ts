import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';

import { DarkviewController, type EngineControl } from '~contentscript/controller';
import {
    type DarkviewResponse,
    type DarkviewSettings,
    type DarkviewStatus,
    DEFAULT_SETTINGS,
    normalizeSettings,
    SETTINGS_STORAGE_KEY,
} from '~data';

type StorageListener = (
    changes: Record<string, chrome.storage.StorageChange>,
    area: string,
) => void;
type MessageListener = (
    message: unknown,
    sender: unknown,
    respond: (response: DarkviewResponse) => void,
) => boolean;

const fakeEngine = () => {
    let active = false;
    const status = (): DarkviewStatus => ({ active, effect: active ? 'applied' : 'off' });
    return {
        start: jest.fn(() => {
            active = true;
            return status();
        }),
        stop: jest.fn(() => {
            active = false;
            return status();
        }),
        toggle: jest.fn(() => {
            active = !active;
            return status();
        }),
        getStatus: jest.fn(status),
        updateSettings: jest.fn((_value: unknown) => status()),
    } satisfies EngineControl;
};

const watchPage = (videoId: string, channel = '/@lectures', shown = videoId) => {
    window.history.pushState({}, '', `/watch?v=${videoId}`);
    document.body.innerHTML = `
        <ytd-watch-flexy video-id="${shown}"></ytd-watch-flexy>
        <ytd-watch-metadata><div id="channel-name"><a href="${channel}">Channel</a></div></ytd-watch-metadata>
        <div id="movie_player"></div>`;
};

describe('DarkviewController', () => {
    let storageListeners: StorageListener[];
    let messageListeners: MessageListener[];

    beforeEach(() => {
        storageListeners = [];
        messageListeners = [];
        Object.defineProperty(globalThis, 'chrome', {
            configurable: true,
            value: {
                storage: {
                    onChanged: {
                        addListener: (listener: StorageListener) => storageListeners.push(listener),
                    },
                },
                runtime: {
                    onMessage: {
                        addListener: (listener: MessageListener) => messageListeners.push(listener),
                    },
                },
            },
        });
    });

    afterEach(() => {
        window.history.pushState({}, '', '/');
    });

    const controllerWith = async (settings: Partial<DarkviewSettings> = {}) => {
        const engine = fakeEngine();
        const toast = jest.fn<(text: string) => void>();
        const save = jest.fn(async (value: DarkviewSettings) => value);
        const controller = new DarkviewController(engine, {
            toast,
            load: async () => normalizeSettings({ ...DEFAULT_SETTINGS, ...settings }),
            save,
        });
        await controller.start();
        const send = (message: unknown) => {
            let response: DarkviewResponse | undefined;
            for (const listener of messageListeners) {
                listener(message, {}, (value) => {
                    response = value;
                });
            }
            return response;
        };
        const changeSettings = (value: Partial<DarkviewSettings>) => {
            for (const listener of storageListeners) {
                listener(
                    { [SETTINGS_STORAGE_KEY]: { newValue: { ...DEFAULT_SETTINGS, ...value } } },
                    'local',
                );
            }
        };
        return { controller, engine, toast, save, send, changeSettings };
    };

    const press = (init: KeyboardEventInit, target: EventTarget = document) =>
        target.dispatchEvent(
            new KeyboardEvent('keydown', {
                code: 'KeyD',
                altKey: true,
                bubbles: true,
                cancelable: true,
                ...init,
            }),
        );

    it('toggles on the chosen shortcut, announces it, and ignores typing', async () => {
        watchPage('lecture001');
        const { engine, toast, changeSettings } = await controllerWith();

        press({});
        expect(engine.toggle).toHaveBeenCalledTimes(1);
        expect(toast).toHaveBeenLastCalledWith('Darkview on · content-aware');
        press({});
        expect(toast).toHaveBeenLastCalledWith('Darkview off');

        document.body.insertAdjacentHTML('beforeend', '<input id="search">');
        press({}, document.getElementById('search') as HTMLElement);
        expect(engine.toggle).toHaveBeenCalledTimes(2);

        changeSettings({ shortcut: 'alt-shift-d', mode: 'always' });
        press({});
        expect(engine.toggle).toHaveBeenCalledTimes(2);
        press({ shiftKey: true });
        expect(toast).toHaveBeenLastCalledWith('Darkview on · whole video');

        changeSettings({ shortcut: 'off' });
        press({ shiftKey: true });
        press({});
        expect(engine.toggle).toHaveBeenCalledTimes(3);
    });

    it('applies a channel rule once the page shows the new video, and undoes it elsewhere', async () => {
        // YouTube has switched the URL, but the metadata still shows the previous video
        watchPage('lecture001', '/@lectures', 'previous01');
        const { engine, toast } = await controllerWith({
            channelRules: { '/@lectures': 'always' },
        });
        expect(engine.start).not.toHaveBeenCalled();

        document.querySelector('ytd-watch-flexy')?.setAttribute('video-id', 'lecture001');
        await Promise.resolve();
        expect(engine.start).toHaveBeenCalledTimes(1);
        expect(toast).toHaveBeenLastCalledWith('Darkview on · content-aware (this channel)');

        // another channel without a rule: the tab the rule opened closes again
        watchPage('music00001', '/@music');
        document.dispatchEvent(new Event('yt-navigate-finish'));
        expect(engine.stop).toHaveBeenCalledTimes(1);
    });

    it('switches on for every video, but the user’s own choice wins for that video', async () => {
        watchPage('lecture001');
        const { engine, send } = await controllerWith({ autoActivate: true });
        expect(engine.start).toHaveBeenCalledTimes(1);

        // the user turns it off here: it stays off for this video
        expect(send({ type: 'TOGGLE' })?.status.active).toBe(false);
        document.dispatchEvent(new Event('yt-navigate-finish'));
        expect(engine.getStatus().active).toBe(false);

        // the next video switches on again
        watchPage('lecture002');
        document.dispatchEvent(new Event('yt-navigate-finish'));
        expect(engine.getStatus().active).toBe(true);
    });

    it('keeps a tab the user switched on across videos, as before', async () => {
        watchPage('lecture001');
        const { engine, send } = await controllerWith();
        send({ type: 'TOGGLE' });
        watchPage('lecture002', '/@other');
        document.dispatchEvent(new Event('yt-navigate-finish'));
        expect(engine.getStatus().active).toBe(true);
        expect(engine.stop).not.toHaveBeenCalled();
    });

    it('stores a channel rule from the popup and applies it at once', async () => {
        watchPage('lecture001');
        const { engine, save, send } = await controllerWith();

        const response = send({
            type: 'APPLY_CHANNEL_RULE',
            channelKey: ' /@Lectures ',
            rule: 'always',
        });
        expect(response?.status).toMatchObject({
            active: true,
            channel: { key: '/@lectures', name: 'Channel' },
        });
        expect(save).toHaveBeenLastCalledWith(
            expect.objectContaining({ channelRules: { '/@lectures': 'always' } }),
        );
        expect(engine.start).toHaveBeenCalledTimes(1);

        send({ type: 'APPLY_CHANNEL_RULE', channelKey: '/@lectures', rule: null });
        expect(save).toHaveBeenLastCalledWith(expect.objectContaining({ channelRules: {} }));
        expect(send({ type: 'GET_STATE' })?.status.channel?.key).toBe('/@lectures');
        expect(send({ type: 'UNKNOWN' })).toBeUndefined();
    });

    it('works with defaults when stored settings cannot be read, and stops on pagehide', async () => {
        watchPage('lecture001');
        const engine = fakeEngine();
        const controller = new DarkviewController(engine, {
            toast: jest.fn(),
            load: async () => {
                throw new Error('storage unavailable');
            },
        });
        await controller.start();
        expect(engine.updateSettings).toHaveBeenCalledWith(
            expect.objectContaining({ shortcut: 'alt-d' }),
        );

        controller.toggle();
        window.dispatchEvent(new Event('pagehide'));
        expect(engine.stop).toHaveBeenCalled();
    });
});
