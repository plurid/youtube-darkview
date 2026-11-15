import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';

import { FrameGate } from '~contentscript/blocks';
import {
    CanvasBlockOverlay,
    type CanvasRole,
    DarkviewEngine,
    type OverlayRenderer,
} from '~contentscript/engine';
import { DEFAULT_SETTINGS } from '~data/settings';

const addVideo = ({
    height = 720,
    paused = false,
    readyState = HTMLMediaElement.HAVE_CURRENT_DATA,
    width = 1280,
}: {
    height?: number;
    paused?: boolean;
    readyState?: number;
    width?: number;
} = {}): HTMLVideoElement => {
    const video = document.createElement('video');
    Object.defineProperties(video, {
        paused: { configurable: true, value: paused },
        readyState: { configurable: true, value: readyState },
        videoHeight: { configurable: true, value: height },
        videoWidth: { configurable: true, value: width },
    });
    video.getBoundingClientRect = () =>
        ({ bottom: height, height, left: 0, right: width, top: 0, width }) as DOMRect;
    document.body.append(video);
    return video;
};

type RenderOutcome = 'rendered' | 'skipped' | 'hidden' | undefined;

interface FakeOverlay {
    attach: jest.Mock<(...args: unknown[]) => void>;
    render: jest.Mock<(...args: unknown[]) => RenderOutcome>;
    invalidate: jest.Mock<(...args: unknown[]) => void>;
    detach: jest.Mock<(...args: unknown[]) => void>;
}

const fakeOverlay = (): FakeOverlay => ({
    attach: jest.fn<(...args: unknown[]) => void>(),
    render: jest.fn<(...args: unknown[]) => RenderOutcome>(),
    invalidate: jest.fn<(...args: unknown[]) => void>(),
    detach: jest.fn<(...args: unknown[]) => void>(),
});

const engineWith = (overlay: OverlayRenderer): DarkviewEngine =>
    new DarkviewEngine({ document, overlayFactory: () => overlay });

describe('DarkviewEngine', () => {
    beforeEach(() => {
        jest.useFakeTimers();
    });

    afterEach(() => {
        jest.useRealTimers();
    });

    it('applies the whole-frame filter in invert mode and cleans up completely', () => {
        const video = addVideo();
        const overlay = fakeOverlay();
        const engine = engineWith(overlay);
        engine.updateSettings({ ...DEFAULT_SETTINGS, mode: 'always', intensity: 0.75 });

        expect(engine.start()).toEqual({ active: true, effect: 'applied' });
        expect(engine.start()).toEqual({ active: true, effect: 'applied' });
        expect(video).toHaveAttribute('data-youtube-darkview', 'active');
        expect(video.style.getPropertyValue('--youtube-darkview-intensity')).toBe('0.75');
        expect(document.getElementById('youtube-darkview-filter-style')).not.toBeNull();
        expect(overlay.attach).not.toHaveBeenCalled();

        expect(engine.toggle()).toEqual({ active: false, effect: 'off' });
        expect(engine.stop()).toEqual({ active: false, effect: 'off' });
        expect(video).not.toHaveAttribute('data-youtube-darkview');
        expect(document.getElementById('youtube-darkview-filter-style')).toBeNull();
    });

    it('renders the content-aware overlay continuously while a video plays', () => {
        const video = addVideo();
        const overlay = fakeOverlay();
        const engine = engineWith(overlay);

        expect(engine.start()).toEqual({ active: true, effect: 'applied' });
        expect(overlay.attach).toHaveBeenCalledWith(video);
        expect(overlay.render).toHaveBeenCalledTimes(1);
        expect(video).not.toHaveAttribute('data-youtube-darkview');

        jest.advanceTimersByTime(33);
        expect(overlay.render).toHaveBeenCalledTimes(2);
        jest.advanceTimersByTime(33);
        expect(overlay.render).toHaveBeenCalledTimes(3);

        engine.stop();
        expect(overlay.detach).toHaveBeenCalledTimes(1);
        jest.advanceTimersByTime(500);
        expect(overlay.render).toHaveBeenCalledTimes(3);
    });

    it('renders with the configured block options and updates them without re-attaching', () => {
        addVideo();
        const overlay = fakeOverlay();
        const engine = engineWith(overlay);

        engine.start();
        expect(overlay.render).toHaveBeenLastCalledWith(
            expect.anything(),
            { blockFraction: 0.5, blockSize: 20, gateRatio: 0.35, intensity: 0.9 },
            expect.any(FrameGate),
            'event',
        );

        expect(
            engine.updateSettings({ ...DEFAULT_SETTINGS, intensity: 0.7, sensitivity: 'high' }),
        ).toEqual({ active: true, effect: 'applied' });
        expect(overlay.render).toHaveBeenLastCalledWith(
            expect.anything(),
            { blockFraction: 0.4, blockSize: 20, gateRatio: 0.28, intensity: 0.7 },
            expect.any(FrameGate),
            'event',
        );
        expect(overlay.attach).toHaveBeenCalledTimes(1);
        expect(overlay.detach).not.toHaveBeenCalled();
        engine.stop();
    });

    it('swaps between the overlay and the whole-frame filter when the mode changes', () => {
        const video = addVideo();
        const overlay = fakeOverlay();
        const engine = engineWith(overlay);

        engine.start();
        expect(overlay.attach).toHaveBeenCalledTimes(1);

        expect(engine.updateSettings({ ...DEFAULT_SETTINGS, mode: 'always' })).toEqual({
            active: true,
            effect: 'applied',
        });
        expect(overlay.detach).toHaveBeenCalledTimes(1);
        expect(video).toHaveAttribute('data-youtube-darkview', 'active');

        expect(engine.updateSettings({ ...DEFAULT_SETTINGS, mode: 'adaptive' })).toEqual({
            active: true,
            effect: 'applied',
        });
        expect(overlay.attach).toHaveBeenCalledTimes(2);
        expect(video).not.toHaveAttribute('data-youtube-darkview');
        engine.stop();
    });

    it('falls back to the whole-frame filter after repeated render failures', () => {
        const video = addVideo();
        const overlay = fakeOverlay();
        overlay.render.mockImplementation(() => {
            throw new DOMException('Canvas is tainted', 'SecurityError');
        });
        const engine = engineWith(overlay);

        engine.start();
        jest.advanceTimersByTime(100);
        expect(engine.getStatus()).toEqual({ active: true, effect: 'fallback' });
        expect(overlay.render).toHaveBeenCalledTimes(3);
        expect(overlay.detach).toHaveBeenCalledTimes(1);
        expect(video).toHaveAttribute('data-youtube-darkview', 'active');

        jest.advanceTimersByTime(1_000);
        expect(overlay.render).toHaveBeenCalledTimes(3);

        overlay.render.mockImplementation(() => undefined);
        expect(engine.updateSettings({ ...DEFAULT_SETTINGS })).toEqual({
            active: true,
            effect: 'applied',
        });
        expect(overlay.attach).toHaveBeenCalledTimes(2);
        expect(video).not.toHaveAttribute('data-youtube-darkview');
        engine.stop();
    });

    it('keeps rendering after a seek while the video is playing', () => {
        const video = addVideo();
        const overlay = fakeOverlay();
        const engine = engineWith(overlay);

        engine.start();
        expect(overlay.render).toHaveBeenCalledTimes(1);

        video.dispatchEvent(new Event('seeked'));
        expect(overlay.render).toHaveBeenCalledTimes(2);
        jest.advanceTimersByTime(33);
        expect(overlay.render).toHaveBeenCalledTimes(3);
        engine.stop();
    });

    it('renders paused videos once instead of looping', () => {
        const video = addVideo({ paused: true });
        const overlay = fakeOverlay();
        const engine = engineWith(overlay);

        engine.start();
        expect(overlay.render).toHaveBeenCalledTimes(1);
        jest.advanceTimersByTime(1_000);
        expect(overlay.render).toHaveBeenCalledTimes(1);

        video.dispatchEvent(new Event('seeked'));
        expect(overlay.render).toHaveBeenCalledTimes(2);
        jest.advanceTimersByTime(1_000);
        expect(overlay.render).toHaveBeenCalledTimes(2);

        Object.defineProperty(video, 'paused', { configurable: true, value: false });
        video.dispatchEvent(new Event('play'));
        expect(overlay.render).toHaveBeenCalledTimes(3);
        jest.advanceTimersByTime(33);
        expect(overlay.render).toHaveBeenCalledTimes(4);
        engine.stop();
    });

    it('suspends rendering while the document is hidden', () => {
        addVideo();
        const overlay = fakeOverlay();
        const engine = engineWith(overlay);
        Object.defineProperty(document, 'hidden', { configurable: true, value: true });

        engine.start();
        jest.advanceTimersByTime(1_000);
        expect(overlay.render).toHaveBeenCalledTimes(1);

        Object.defineProperty(document, 'hidden', { configurable: true, value: false });
        document.dispatchEvent(new Event('visibilitychange'));
        expect(overlay.render).toHaveBeenCalledTimes(2);
        jest.advanceTimersByTime(33);
        expect(overlay.render).toHaveBeenCalledTimes(3);
        engine.stop();
    });

    it('waits without rendering when no readable video data is available', () => {
        const video = addVideo({ readyState: HTMLMediaElement.HAVE_NOTHING });
        const overlay = fakeOverlay();
        const engine = engineWith(overlay);

        engine.start();
        jest.advanceTimersByTime(200);
        expect(overlay.render).not.toHaveBeenCalled();

        Object.defineProperty(video, 'readyState', {
            configurable: true,
            value: HTMLMediaElement.HAVE_CURRENT_DATA,
        });
        video.dispatchEvent(new Event('loadeddata'));
        expect(overlay.render).toHaveBeenCalledTimes(1);
        engine.stop();
    });

    it('moves the overlay to the largest video after page mutations', async () => {
        const initial = addVideo({ height: 180, width: 320 });
        const overlay = fakeOverlay();
        const engine = engineWith(overlay);

        engine.start();
        expect(overlay.attach).toHaveBeenLastCalledWith(initial);

        const replacement = addVideo({ height: 720, width: 1280 });
        await Promise.resolve();
        jest.advanceTimersByTime(100);
        expect(overlay.detach).toHaveBeenCalledTimes(1);
        expect(overlay.attach).toHaveBeenLastCalledWith(replacement);
        engine.stop();
    });

    it('binds a video that appears after activation', async () => {
        const overlay = fakeOverlay();
        const engine = engineWith(overlay);

        expect(engine.start()).toEqual({ active: true, effect: 'monitoring' });

        const video = addVideo();
        document.body.append(document.createElement('div'));
        await Promise.resolve();
        jest.advanceTimersByTime(100);
        expect(overlay.attach).toHaveBeenCalledWith(video);
        expect(engine.getStatus()).toEqual({ active: true, effect: 'applied' });
        engine.stop();
    });

    it('builds a timeline for the current watch video and hands it to the overlay', async () => {
        window.history.pushState({}, '', '/watch?v=abcdefghijk');
        const video = addVideo();
        const overlay = fakeOverlay();
        const timeline = { litAt: jest.fn(() => true) };
        const timelineFactory = jest.fn(async (_videoId: string) => timeline);
        const engine = new DarkviewEngine({
            document,
            overlayFactory: () => overlay,
            timelineFactory,
        });

        engine.start();
        expect(timelineFactory).toHaveBeenCalledWith('abcdefghijk');
        expect(overlay.render.mock.lastCall?.[1]).not.toHaveProperty('timeline');

        await Promise.resolve();
        await Promise.resolve();
        const lastOptions = overlay.render.mock.lastCall?.[1] as { timeline?: unknown } | undefined;
        expect(lastOptions?.timeline).toBe(timeline);

        video.dispatchEvent(new Event('loadeddata'));
        expect(timelineFactory).toHaveBeenCalledTimes(1);

        engine.stop();
        window.history.pushState({}, '', '/');
    });

    it('drops and rebuilds the timeline when the pre-analysis toggle changes', async () => {
        window.history.pushState({}, '', '/watch?v=abcdefghijk');
        addVideo();
        const overlay = fakeOverlay();
        const timeline = { litAt: jest.fn(() => true) };
        const timelineFactory = jest.fn(async (_videoId: string) => timeline);
        const engine = new DarkviewEngine({
            document,
            overlayFactory: () => overlay,
            timelineFactory,
        });

        engine.start();
        await Promise.resolve();
        await Promise.resolve();
        expect(timelineFactory).toHaveBeenCalledTimes(1);

        engine.updateSettings({ ...DEFAULT_SETTINGS, preanalysis: false });
        expect(overlay.render.mock.lastCall?.[1]).not.toHaveProperty('timeline');
        expect(timelineFactory).toHaveBeenCalledTimes(1);

        engine.updateSettings({ ...DEFAULT_SETTINGS, preanalysis: true });
        expect(timelineFactory).toHaveBeenCalledTimes(2);

        engine.stop();
        window.history.pushState({}, '', '/');
    });

    it('retries the timeline after a stop discarded an in-flight fetch', async () => {
        window.history.pushState({}, '', '/watch?v=abcdefghijk');
        addVideo();
        const overlay = fakeOverlay();
        let resolveFetch: ((value: { litAt: () => boolean } | undefined) => void) | undefined;
        const timelineFactory = jest.fn(
            (_videoId: string) =>
                new Promise<{ litAt: () => boolean } | undefined>((resolve) => {
                    resolveFetch = resolve;
                }),
        );
        const engine = new DarkviewEngine({
            document,
            overlayFactory: () => overlay,
            timelineFactory,
        });

        engine.start();
        expect(timelineFactory).toHaveBeenCalledTimes(1);
        engine.stop();
        resolveFetch?.({ litAt: () => true });
        await Promise.resolve();
        await Promise.resolve();

        engine.start();
        expect(timelineFactory).toHaveBeenCalledTimes(2);
        engine.stop();
        window.history.pushState({}, '', '/');
    });

    it('ignores the timeline while the player shows an ad', async () => {
        window.history.pushState({}, '', '/watch?v=abcdefghijk');
        const player = document.createElement('div');
        player.className = 'html5-video-player ad-showing';
        document.body.append(player);
        const video = document.createElement('video');
        Object.defineProperties(video, {
            paused: { configurable: true, value: true },
            readyState: { configurable: true, value: HTMLMediaElement.HAVE_CURRENT_DATA },
        });
        video.getBoundingClientRect = () =>
            ({ bottom: 720, height: 720, left: 0, right: 1280, top: 0, width: 1280 }) as DOMRect;
        player.append(video);

        const overlay = fakeOverlay();
        const timeline = { litAt: jest.fn(() => true) };
        const timelineFactory = jest.fn(async (_videoId: string) => timeline);
        const engine = new DarkviewEngine({
            document,
            overlayFactory: () => overlay,
            timelineFactory,
        });

        engine.start();
        await Promise.resolve();
        await Promise.resolve();
        expect(overlay.render.mock.lastCall?.[1]).not.toHaveProperty('timeline');

        player.classList.remove('ad-showing');
        video.dispatchEvent(new Event('seeked'));
        const lastOptions = overlay.render.mock.lastCall?.[1] as { timeline?: unknown } | undefined;
        expect(lastOptions?.timeline).toBe(timeline);
        engine.stop();
        window.history.pushState({}, '', '/');
    });

    it('skips the timeline lookup away from video pages', () => {
        addVideo();
        const overlay = fakeOverlay();
        const timelineFactory = jest.fn(async () => undefined);
        const engine = new DarkviewEngine({
            document,
            overlayFactory: () => overlay,
            timelineFactory,
        });

        engine.start();
        expect(timelineFactory).not.toHaveBeenCalled();
        engine.stop();
    });

    it('paces rendering with requestVideoFrameCallback when the browser provides it', () => {
        const video = addVideo();
        let callback: (() => void) | undefined;
        const cancelVideoFrameCallback = jest.fn<(identifier: number) => void>();
        Object.assign(video, {
            cancelVideoFrameCallback,
            requestVideoFrameCallback: jest.fn((next: () => void) => {
                callback = next;
                return 42;
            }),
        });
        const overlay = fakeOverlay();
        const engine = engineWith(overlay);

        engine.start();
        expect(overlay.render).toHaveBeenCalledTimes(1);
        expect(video.requestVideoFrameCallback).toHaveBeenCalled();

        callback?.();
        expect(overlay.render).toHaveBeenCalledTimes(2);

        engine.stop();
        expect(cancelVideoFrameCallback).toHaveBeenCalledWith(42);
        callback?.();
        expect(overlay.render).toHaveBeenCalledTimes(2);
    });

    it('caps frame-callback renders and keeps the loop armed between them', () => {
        const video = addVideo();
        let callback: ((now: number) => void) | undefined;
        const requestVideoFrameCallback = jest.fn((next: (now: number) => void) => {
            callback = next;
            return 7;
        });
        Object.assign(video, { cancelVideoFrameCallback: jest.fn(), requestVideoFrameCallback });
        const overlay = fakeOverlay();
        overlay.render.mockReturnValue('rendered');
        const engine = engineWith(overlay);

        engine.start();
        expect(overlay.render).toHaveBeenCalledTimes(1);
        callback?.(1_000);
        expect(overlay.render).toHaveBeenCalledTimes(2);
        expect(overlay.render).toHaveBeenLastCalledWith(
            video,
            expect.anything(),
            expect.any(FrameGate),
            'frame',
        );

        // a 60 fps frame 16 ms later is not rendered, but the loop stays armed
        const armed = requestVideoFrameCallback.mock.calls.length;
        callback?.(1_016);
        expect(overlay.render).toHaveBeenCalledTimes(2);
        expect(requestVideoFrameCallback.mock.calls.length).toBe(armed + 1);

        callback?.(1_033);
        expect(overlay.render).toHaveBeenCalledTimes(3);
        engine.stop();
    });

    it('checks a hidden overlay about 15 times a second instead of every frame', () => {
        const video = addVideo();
        let callback: ((now: number) => void) | undefined;
        Object.assign(video, {
            cancelVideoFrameCallback: jest.fn(),
            requestVideoFrameCallback: jest.fn((next: (now: number) => void) => {
                callback = next;
                return 3;
            }),
        });
        const overlay = fakeOverlay();
        overlay.render.mockReturnValue('hidden');
        const engine = engineWith(overlay);

        engine.start();
        callback?.(1_000);
        expect(overlay.render).toHaveBeenCalledTimes(2);
        // 60 fps frames: 16, 33, 50 ms later are not checked
        for (const time of [1_016, 1_033, 1_050]) {
            callback?.(time);
        }
        expect(overlay.render).toHaveBeenCalledTimes(2);
        callback?.(1_066);
        expect(overlay.render).toHaveBeenCalledTimes(3);
        engine.stop();
    });

    it('counts only throws as failures: skipped and hidden frames neither fail nor recover', () => {
        const video = addVideo();
        const overlay = fakeOverlay();
        const outcomes: Array<'throw' | 'skipped' | 'hidden'> = [
            'throw',
            'throw',
            'skipped',
            'hidden',
            'throw',
        ];
        overlay.render.mockImplementation(() => {
            const outcome = outcomes.shift() ?? 'skipped';
            if (outcome === 'throw') {
                throw new Error('draw failed');
            }
            return outcome;
        });
        const engine = engineWith(overlay);

        engine.start();
        jest.advanceTimersByTime(200);
        expect(engine.getStatus()).toEqual({ active: true, effect: 'fallback' });
        expect(video).toHaveAttribute('data-youtube-darkview', 'active');
        engine.stop();
    });

    it('tells the overlay when its picture is stale or new', () => {
        const video = addVideo({ paused: true });
        let resize: (() => void) | undefined;
        Object.defineProperty(window, 'ResizeObserver', {
            configurable: true,
            value: class {
                public constructor(callback: () => void) {
                    resize = callback;
                }
                public observe() {}
                public disconnect() {}
            },
        });
        const overlay = fakeOverlay();
        const engine = engineWith(overlay);

        engine.start();
        // the new source forgets per-video state
        expect(overlay.invalidate).toHaveBeenLastCalledWith(true);
        overlay.invalidate.mockClear();

        video.dispatchEvent(new Event('seeked'));
        resize?.();
        engine.updateSettings({ ...DEFAULT_SETTINGS, intensity: 0.8 });
        expect(overlay.invalidate).toHaveBeenCalledTimes(3);
        expect(overlay.invalidate).not.toHaveBeenCalledWith(true);

        video.dispatchEvent(new Event('loadeddata'));
        expect(overlay.invalidate).toHaveBeenLastCalledWith(true);
        engine.stop();
        Reflect.deleteProperty(window, 'ResizeObserver');
    });

    it('reports fallback when no overlay can be created at all', () => {
        const video = addVideo();
        const engine = new DarkviewEngine({
            document,
            overlayFactory: () => {
                throw new Error('No canvas support');
            },
        });

        expect(engine.start()).toEqual({ active: true, effect: 'fallback' });
        expect(video).toHaveAttribute('data-youtube-darkview', 'active');
        engine.stop();
    });
});

describe('CanvasBlockOverlay', () => {
    const pixel = (value: number) => ({
        data: new Uint8ClampedArray([value, value, value, 255]),
        width: 1,
        height: 1,
    });

    const contextLike = (value = 255) => ({
        drawImage: jest.fn(),
        getImageData: jest.fn(() => pixel(value)),
        putImageData: jest.fn(),
    });

    const overlayWith = (
        mainContext: unknown,
        probeContext: unknown,
        extra: { work?: unknown; diff?: unknown; now?: () => number } = {},
    ) => {
        const canvases = new Map<CanvasRole, HTMLCanvasElement>();
        const contexts: Record<CanvasRole, unknown> = {
            display: mainContext,
            work: extra.work ?? contextLike(),
            probe: probeContext,
            diff: extra.diff ?? contextLike(),
        };
        const overlay = new CanvasBlockOverlay(document, {
            createCanvas: (role) => {
                const canvas = document.createElement('canvas');
                canvas.getContext = jest.fn(() => contexts[role]) as never;
                canvases.set(role, canvas);
                return canvas;
            },
            ...(extra.now ? { now: extra.now } : {}),
        });
        return {
            overlay,
            main: canvases.get('display') as HTMLCanvasElement,
            probe: canvases.get('probe') as HTMLCanvasElement,
        };
    };

    const videoInContainer = (rect = { left: 0, top: 0, width: 160, height: 90 }) => {
        const container = document.createElement('div');
        const video = document.createElement('video');
        container.append(video);
        document.body.append(container);
        Object.defineProperties(video, {
            videoWidth: { configurable: true, value: 160 },
            videoHeight: { configurable: true, value: 90 },
        });
        video.getBoundingClientRect = () =>
            ({
                ...rect,
                bottom: rect.top + rect.height,
                right: rect.left + rect.width,
            }) as DOMRect;
        return { container, video };
    };

    const baseOptions = { blockFraction: 0.5, blockSize: 20, gateRatio: 0.35, intensity: 1 };

    it('gates from a small probe and pays full resolution only for lit frames', () => {
        let probeValue = 255;
        const probeContext = {
            drawImage: jest.fn(),
            getImageData: jest.fn(() => pixel(probeValue)),
        };
        const mainContext = {
            drawImage: jest.fn(),
            getImageData: jest.fn(() => pixel(255)),
            putImageData: jest.fn(),
        };
        const { overlay, main } = overlayWith(mainContext, probeContext);
        const { container, video } = videoInContainer({ left: 0, top: 12, width: 160, height: 90 });

        overlay.attach(video);
        expect(main.parentElement).toBe(container);
        expect(main.style.visibility).toBe('hidden');

        const gate = new FrameGate();
        overlay.render(video, baseOptions, gate);
        expect(probeContext.drawImage).toHaveBeenCalledTimes(1);
        expect(mainContext.drawImage).toHaveBeenCalledTimes(1);
        expect(main.width).toBe(160);
        expect(main.style.top).toBe('12px');
        const rendered = mainContext.putImageData.mock.calls[0]?.[0] as {
            data: Uint8ClampedArray;
        };
        expect(Array.from(rendered.data)).toEqual([0, 0, 0, 255]);
        expect(main.style.visibility).toBe('visible');

        probeValue = 10;
        overlay.render(video, baseOptions, gate);
        expect(main.style.visibility).toBe('hidden');
        expect(probeContext.drawImage).toHaveBeenCalledTimes(2);
        expect(mainContext.drawImage).toHaveBeenCalledTimes(1);
        expect(mainContext.putImageData).toHaveBeenCalledTimes(1);

        overlay.detach();
        expect(main.parentElement).toBeNull();
        expect(main.style.visibility).toBe('hidden');
    });

    it('re-attaches an overlay that the page disconnected', () => {
        const probeContext = { drawImage: jest.fn(), getImageData: jest.fn(() => pixel(255)) };
        const mainContext = {
            drawImage: jest.fn(),
            getImageData: jest.fn(() => pixel(255)),
            putImageData: jest.fn(),
        };
        const { overlay, main } = overlayWith(mainContext, probeContext);
        const { container, video } = videoInContainer();

        overlay.attach(video);
        main.remove();
        expect(main.isConnected).toBe(false);

        overlay.render(video, baseOptions, new FrameGate());
        expect(main.parentElement).toBe(container);
        expect(main.style.visibility).toBe('visible');
    });

    it('trusts a pre-analyzed timeline before the live gate and keeps it in step', () => {
        const probeContext = { drawImage: jest.fn(), getImageData: jest.fn(() => pixel(255)) };
        const mainContext = {
            drawImage: jest.fn(),
            getImageData: jest.fn(() => pixel(10)),
            putImageData: jest.fn(),
        };
        const { overlay, main } = overlayWith(mainContext, probeContext);
        const { video } = videoInContainer();
        const gate = new FrameGate();

        overlay.attach(video);

        overlay.render(video, { ...baseOptions, timeline: { litAt: () => false } }, gate);
        expect(probeContext.drawImage).not.toHaveBeenCalled();
        expect(mainContext.drawImage).not.toHaveBeenCalled();
        expect(main.style.visibility).toBe('hidden');
        expect(gate.value).toBe(false);

        overlay.render(video, { ...baseOptions, timeline: { litAt: () => true } }, gate);
        expect(mainContext.putImageData).toHaveBeenCalledTimes(1);
        expect(probeContext.drawImage).not.toHaveBeenCalled();
        expect(main.style.visibility).toBe('visible');
        expect(gate.value).toBe(true);

        overlay.render(video, { ...baseOptions, timeline: { litAt: () => undefined } }, gate);
        expect(probeContext.drawImage).toHaveBeenCalledTimes(1);
        expect(main.style.visibility).toBe('visible');
    });

    it('rejects videos without a parent or readable dimensions', () => {
        const context = { drawImage: jest.fn(), getImageData: jest.fn(), putImageData: jest.fn() };
        const { overlay } = overlayWith(context, context);

        const detached = document.createElement('video');
        expect(() => overlay.attach(detached)).toThrow('no parent element');

        // a hidden player or a transition has nothing to draw into: hidden, never a failure
        const { video } = videoInContainer({ left: 0, top: 0, width: 0, height: 0 });
        overlay.attach(video);
        expect(overlay.render(video, baseOptions, new FrameGate())).toBe('hidden');
        expect(context.drawImage).not.toHaveBeenCalled();
    });

    const bigVideo = (
        box = { width: 960, height: 540 },
        source = { width: 1920, height: 1080 },
    ) => {
        const { container, video } = videoInContainer({ left: 0, top: 0, ...box });
        Object.defineProperties(video, {
            videoWidth: { configurable: true, value: source.width },
            videoHeight: { configurable: true, value: source.height },
        });
        return { container, video };
    };

    const withDevicePixelRatio = (ratio: number, run: () => void) => {
        const original = window.devicePixelRatio;
        Object.defineProperty(window, 'devicePixelRatio', { configurable: true, value: ratio });
        try {
            run();
        } finally {
            Object.defineProperty(window, 'devicePixelRatio', {
                configurable: true,
                value: original,
            });
        }
    };

    it('skips frames that equal the last render, refreshing them now and then', () => {
        let now = 0;
        let diffValue = 255;
        const mainContext = contextLike();
        const diff = { drawImage: jest.fn(), getImageData: jest.fn(() => pixel(diffValue)) };
        const { overlay } = overlayWith(mainContext, contextLike(), { diff, now: () => now });
        const { video } = videoInContainer();
        const gate = new FrameGate();
        overlay.attach(video);

        expect(overlay.render(video, baseOptions, gate, 'event')).toBe('rendered');
        now = 40;
        expect(overlay.render(video, baseOptions, gate, 'frame')).toBe('skipped');
        expect(mainContext.drawImage).toHaveBeenCalledTimes(1);

        // a changed picture renders
        diffValue = 200;
        now = 80;
        expect(overlay.render(video, baseOptions, gate, 'frame')).toBe('rendered');

        // an unchanged one is refreshed after REFRESH_MS
        now = 200;
        expect(overlay.render(video, baseOptions, gate, 'frame')).toBe('skipped');
        now = 1_100;
        expect(overlay.render(video, baseOptions, gate, 'frame')).toBe('rendered');

        // new settings or an invalidation never reuse the canvas
        now = 1_120;
        expect(overlay.render(video, { ...baseOptions, intensity: 0.8 }, gate, 'frame')).toBe(
            'rendered',
        );
        overlay.invalidate();
        now = 1_140;
        expect(overlay.render(video, { ...baseOptions, intensity: 0.8 }, gate, 'frame')).toBe(
            'rendered',
        );
    });

    it('checks a settled picture only every few frames, without reading any probe in between', () => {
        let now = 0;
        const probe = { drawImage: jest.fn(), getImageData: jest.fn(() => pixel(255)) };
        const diff = { drawImage: jest.fn(), getImageData: jest.fn(() => pixel(255)) };
        const { overlay } = overlayWith(contextLike(), probe, { diff, now: () => now });
        const { video } = videoInContainer();
        const gate = new FrameGate();
        overlay.attach(video);

        overlay.render(video, baseOptions, gate, 'event');
        // settled: unchanged for SETTLED_AFTER_MS (this frame is also the periodic refresh)
        now = 1_600;
        expect(overlay.render(video, baseOptions, gate, 'frame')).toBe('rendered');
        const reads = diff.getImageData.mock.calls.length;
        const probeReads = probe.getImageData.mock.calls.length;

        now = 1_633;
        expect(overlay.render(video, baseOptions, gate, 'frame')).toBe('skipped');
        expect(diff.getImageData.mock.calls.length).toBe(reads);
        expect(probe.getImageData.mock.calls.length).toBe(probeReads);

        now = 1_666;
        overlay.render(video, baseOptions, gate, 'frame');
        expect(diff.getImageData.mock.calls.length).toBe(reads + 1);

        // events always check
        now = 1_670;
        expect(overlay.render(video, baseOptions, gate, 'event')).toBe('rendered');
    });

    it('redraws a small change in place, and anything larger in full', () => {
        let now = 0;
        // a 160 x 90 diff probe whose cells can be changed one by one
        let changedCells: number[] = [];
        let fill = 255;
        const diff = {
            drawImage: jest.fn(),
            getImageData: jest.fn((_x: number, _y: number, width: number, height: number) => {
                const data = new Uint8ClampedArray(width * height * 4).fill(fill);
                for (const cell of changedCells) {
                    data.fill(40, cell * 4, cell * 4 + 3);
                }
                return { data, width, height };
            }),
        };
        // a white slide at whatever size is read
        const mainContext = {
            drawImage: jest.fn(),
            getImageData: jest.fn((_x: number, _y: number, width: number, height: number) => ({
                data: new Uint8ClampedArray(width * height * 4).fill(255),
                width,
                height,
            })),
            putImageData: jest.fn(),
        };
        const { overlay, main } = overlayWith(mainContext, contextLike(), { diff, now: () => now });
        const { video } = videoInContainer();
        Object.defineProperty(video, 'paused', { configurable: true, value: false });
        const gate = new FrameGate();
        const lit = { ...baseOptions, timeline: { litAt: () => true } };
        overlay.attach(video);

        expect(overlay.render(video, lit, gate, 'event')).toBe('rendered');
        const fullDraws = () =>
            mainContext.drawImage.mock.calls.filter((call) => call[7] === 160).length;
        expect(fullDraws()).toBe(1);

        // a pointer: two neighboring cells
        changedCells = [45 * 160 + 80, 45 * 160 + 81];
        now = 40;
        expect(overlay.render(video, lit, gate, 'frame')).toBe('rendered');
        expect(fullDraws()).toBe(1);
        const [, , , , , dx, dy, dw, dh] = mainContext.drawImage.mock.calls.at(-1) as number[];
        expect(dw).toBeLessThan(160);
        expect(dh).toBeLessThan(90);
        expect(mainContext.putImageData).toHaveBeenLastCalledWith(expect.anything(), dx, dy);

        // the same picture again: nothing to do
        now = 80;
        expect(overlay.render(video, lit, gate, 'frame')).toBe('skipped');

        // a new slide: everything moves, a full render
        fill = 30;
        now = 120;
        expect(overlay.render(video, lit, gate, 'frame')).toBe('rendered');
        expect(fullDraws()).toBe(2);
        // statistics are published at most once a second
        now = 1_400;
        overlay.render(video, lit, gate, 'frame');
        expect(main.dataset.darkviewStats).toContain('"partial":1');
    });

    it('renders a settled picture once more at device resolution, analyzing at CSS size', () => {
        withDevicePixelRatio(2, () => {
            let now = 0;
            const mainContext = contextLike();
            const work = contextLike();
            const { overlay, main } = overlayWith(mainContext, contextLike(), {
                work,
                now: () => now,
            });
            const { video } = bigVideo();
            // playing: a paused picture would go sharp at once
            Object.defineProperty(video, 'paused', { configurable: true, value: false });
            const gate = new FrameGate();
            // the timeline lights the frame at once; a playing video's live gate needs two frames
            const lit = { ...baseOptions, timeline: { litAt: () => true } };
            overlay.attach(video);

            expect(overlay.render(video, lit, gate, 'event')).toBe('rendered');
            expect(main.width).toBe(960);
            expect(work.drawImage).not.toHaveBeenCalled();

            now = 300;
            expect(overlay.render(video, lit, gate, 'frame')).toBe('rendered');
            expect(main.width).toBe(1920);
            expect(main.height).toBe(1080);
            expect(main.style.width).toBe('960px');
            // the decisions come from the CSS-size picture
            expect(work.drawImage).toHaveBeenCalledWith(video, 0, 0, 1920, 1080, 0, 0, 960, 540);
            expect(main.dataset.darkviewStats).toBeDefined();

            now = 350;
            expect(overlay.render(video, lit, gate, 'frame')).toBe('skipped');
        });
    });

    it('keeps a geometry at CSS resolution once its sharp render failed', () => {
        withDevicePixelRatio(2, () => {
            const mainContext = {
                drawImage: jest.fn(),
                getImageData: jest.fn((_x: number, _y: number, width: number) => {
                    if (width > 960) {
                        throw new RangeError('out of memory');
                    }
                    return pixel(255);
                }),
                putImageData: jest.fn(),
            };
            const { overlay, main } = overlayWith(mainContext, contextLike());
            const { video } = bigVideo();
            Object.defineProperty(video, 'paused', { configurable: true, value: true });
            overlay.attach(video);

            // paused: straight to the sharp tier, which fails, then base in the same call
            expect(overlay.render(video, baseOptions, new FrameGate(), 'event')).toBe('rendered');
            expect(main.width).toBe(960);
            expect(main.style.visibility).toBe('visible');
            expect(overlay.render(video, baseOptions, new FrameGate(), 'event')).toBe('rendered');
            expect(mainContext.getImageData).toHaveBeenCalledTimes(3);
        });
    });

    it('draws exactly the part of the frame object-fit: cover shows', () => {
        const mainContext = contextLike();
        const { overlay } = overlayWith(mainContext, contextLike());
        const { video } = bigVideo({ width: 1000, height: 500 }, { width: 1920, height: 1080 });
        video.style.objectFit = 'cover';
        overlay.attach(video);

        overlay.render(video, baseOptions, new FrameGate(), 'event');
        const [, sx, sy, sw, sh, dx, dy, dw, dh] = mainContext.drawImage.mock.calls[0] as number[];
        expect([dx, dy, dw, dh]).toEqual([0, 0, 1000, 500]);
        expect(sw).toBeCloseTo(1920, 5);
        expect(sh).toBeCloseTo(960, 5);
        expect(sx).toBeCloseTo(0, 5);
        expect(sy).toBeCloseTo(60, 5);
    });

    it('hides on a throw so a half-drawn canvas never shows', () => {
        const mainContext = {
            drawImage: jest.fn(),
            getImageData: jest.fn(() => {
                throw new DOMException('tainted', 'SecurityError');
            }),
            putImageData: jest.fn(),
        };
        const { overlay, main } = overlayWith(mainContext, contextLike());
        const { video } = videoInContainer();
        overlay.attach(video);
        main.style.visibility = 'visible';

        expect(() => overlay.render(video, baseOptions, new FrameGate())).toThrow('tainted');
        expect(main.style.visibility).toBe('hidden');
    });

    it('requires a 2D canvas context', () => {
        expect(
            () =>
                new CanvasBlockOverlay(document, {
                    createCanvas: () => {
                        const canvas = document.createElement('canvas');
                        canvas.getContext = jest.fn(() => null) as never;
                        return canvas;
                    },
                }),
        ).toThrow('2D canvas context');
    });
});
