import { describe, expect, it } from '@jest/globals';

import {
    CHANGE_THRESHOLDS,
    changedBox,
    compareProbes,
    drawnCellMask,
    isChanged,
    lumaOf,
    MOTION_WINDOW_MS,
    needsCheck,
    nextRenderAction,
    type PolicyInput,
    REFINE_AFTER_MS,
    REFRESH_MS,
    renderGeometry,
    SETTLED_AFTER_MS,
    SETTLED_CHECK_MS,
} from '~contentscript/geometry';

const youtube = {
    boxWidth: 1112,
    boxHeight: 626,
    sourceWidth: 1920,
    sourceHeight: 1080,
    devicePixelRatio: 2,
    objectFit: 'cover',
};

describe('renderGeometry', () => {
    it('crops the sliver object-fit: cover hides and renders sharper on a 2x screen', () => {
        // measured on YouTube, 2026-11-15: a 1112x626 box over a 1920x1080 frame
        const geometry = renderGeometry(youtube);
        expect(geometry?.destination).toEqual({ x: 0, y: 0, width: 1112, height: 626 });
        expect(geometry?.source.width).toBeCloseTo(1918.47, 1);
        expect(geometry?.source.height).toBeCloseTo(1080, 5);
        expect(geometry?.source.x).toBeCloseTo(0.767, 3);
        expect(geometry?.base).toEqual({ width: 1112, height: 626 });
        // never past the source: 1918 source pixels across, not 2224 device pixels
        expect(geometry?.target).toEqual({ width: 1918, height: 1080 });
        expect(geometry?.refinable).toBe(true);
    });

    it('letterboxes object-fit: contain and stretches fill', () => {
        const contain = renderGeometry({ ...youtube, boxHeight: 800, objectFit: 'contain' });
        expect(contain?.source).toEqual({ x: 0, y: 0, width: 1920, height: 1080 });
        expect(contain?.destination.y).toBeCloseTo((800 - 625.5) / 2, 5);
        expect(contain?.base).toEqual({ width: 1112, height: 626 });

        const fill = renderGeometry({ ...youtube, boxHeight: 800, objectFit: 'fill' });
        expect(fill?.destination).toEqual({ x: 0, y: 0, width: 1112, height: 800 });
        expect(fill?.source).toEqual({ x: 0, y: 0, width: 1920, height: 1080 });
    });

    it('handles scale-down and none like CSS does', () => {
        const scaleDown = renderGeometry({
            ...youtube,
            sourceWidth: 640,
            sourceHeight: 360,
            objectFit: 'scale-down',
        });
        expect(scaleDown?.destination).toEqual({ x: 236, y: 133, width: 640, height: 360 });

        const none = renderGeometry({ ...youtube, objectFit: 'none' });
        expect(none?.source).toEqual({ x: 404, y: 227, width: 1112, height: 626 });
        expect(none?.destination).toEqual({ x: 0, y: 0, width: 1112, height: 626 });
    });

    it('does not refine where it would not add detail', () => {
        // a 1x screen, and a 480p source on a 2x screen
        expect(renderGeometry({ ...youtube, devicePixelRatio: 1 })?.refinable).toBe(false);
        const lowResolution = renderGeometry({ ...youtube, sourceWidth: 854, sourceHeight: 480 });
        expect(lowResolution?.refinable).toBe(false);
        expect(lowResolution?.target).toEqual(lowResolution?.base);
        // a 1.25x screen still gains enough
        expect(renderGeometry({ ...youtube, devicePixelRatio: 1.25 })?.refinable).toBe(true);
    });

    it('caps the sharp output at the pixel budget', () => {
        const fullscreen = renderGeometry({
            ...youtube,
            boxWidth: 1728,
            boxHeight: 972,
            sourceWidth: 3840,
            sourceHeight: 2160,
            maxPixels: 2_100_000,
        });
        const target = fullscreen?.target ?? { width: 0, height: 0 };
        expect(target.width * target.height).toBeLessThanOrEqual(2_101_000);
        expect(target.width / target.height).toBeCloseTo(1728 / 972, 2);
    });

    it('returns nothing to draw for empty boxes and frames', () => {
        expect(renderGeometry({ ...youtube, boxWidth: 0 })).toBeUndefined();
        expect(renderGeometry({ ...youtube, sourceHeight: 0 })).toBeUndefined();
    });

    it('changes its key with anything that changes the output', () => {
        const key = renderGeometry(youtube)?.key;
        expect(renderGeometry({ ...youtube, devicePixelRatio: 1 })?.key).not.toBe(key);
        expect(renderGeometry({ ...youtube, sourceWidth: 1280, sourceHeight: 720 })?.key).not.toBe(
            key,
        );
        expect(renderGeometry({ ...youtube, objectFit: 'contain' })?.key).not.toBe(key);
        expect(renderGeometry(youtube)?.key).toBe(key);
    });
});

describe('change detection', () => {
    const width = 320;
    const height = 180;
    const slide = (draw: (x: number, y: number) => number = () => 248): Uint8Array => {
        const luma = new Uint8Array(width * height);
        for (let y = 0; y < height; y += 1) {
            for (let x = 0; x < width; x += 1) {
                luma[y * width + x] = draw(x, y);
            }
        }
        return luma;
    };
    // deterministic noise in [-amplitude, amplitude]
    const noisy = (base: Uint8Array, amplitude: number, seed = 3): Uint8Array => {
        let state = seed;
        return base.map((value) => {
            state = (state * 1103515245 + 12345) & 0x7fffffff;
            return Math.max(0, Math.min(255, value + ((state % (2 * amplitude + 1)) - amplitude)));
        });
    };

    it('ignores encoder noise on an unchanging slide', () => {
        const base = slide();
        // noise as the probe sees it: averaged over a few source pixels per cell
        expect(isChanged(compareProbes(base, noisy(base, 1)))).toBe(false);
        expect(isChanged(compareProbes(base, base))).toBe(false);
    });

    it('notices a caret, a small pointer, and a slow fade', () => {
        const base = slide();
        // a 2 px caret at 1112 px wide covers well under one probe cell, but still moves it
        const caret = slide((x, y) => (x === 100 && y >= 50 && y < 56 ? 200 : 248));
        expect(isChanged(compareProbes(base, caret))).toBe(true);
        // an 8 px red dot: about two probe cells
        const dot = slide((x, y) => (x >= 200 && x < 203 && y >= 90 && y < 93 ? 90 : 248));
        expect(isChanged(compareProbes(base, dot))).toBe(true);
        // a fade of one luma step per frame across the whole picture
        const fade = slide(() => 247);
        expect(compareProbes(base, fade).meanDelta).toBeGreaterThanOrEqual(1);
        expect(isChanged(compareProbes(base, fade))).toBe(true);
    });

    it('treats a different probe size as a change and computes luma like the analysis', () => {
        expect(compareProbes(new Uint8Array(4), new Uint8Array(8))).toEqual({
            maxDelta: 255,
            meanDelta: 255,
        });
        expect(Array.from(lumaOf([255, 255, 255, 255, 0, 0, 0, 255, 255, 0, 0, 255]))).toEqual([
            255, 0, 54,
        ]);
        const reused = new Uint8Array(1);
        expect(lumaOf([10, 10, 10, 255], reused)).toBe(reused);
        expect(CHANGE_THRESHOLDS.maxDelta).toBeGreaterThan(3);
    });
});

describe('watching only where the overlay draws', () => {
    it('ignores changes outside the mask and grows the mask past block edges', () => {
        // a 4x2 block grid of 10 px blocks; only the top-left block is drawn
        const layout = {
            analysisWidth: 40,
            analysisHeight: 20,
            blockSize: 10,
            blocksWide: 4,
            kinds: new Uint8Array([1, 0, 0, 0, 0, 0, 0, 0]),
        };
        const mask = drawnCellMask(layout, 8, 4);
        // the drawn block covers cells 0-1 x 0-1; one more cell around it
        expect(Array.from(mask)).toEqual([
            1, 1, 1, 0, 0, 0, 0, 0, 1, 1, 1, 0, 0, 0, 0, 0, 1, 1, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
            0, 0, 0,
        ]);

        const before = new Uint8Array(32).fill(200);
        const insetMoves = new Uint8Array(before);
        insetMoves[7] = 20;
        expect(isChanged(compareProbes(before, insetMoves, mask))).toBe(false);
        const slideChanges = new Uint8Array(before);
        slideChanges[9] = 20;
        expect(isChanged(compareProbes(before, slideChanges, mask))).toBe(true);
        // nothing drawn: nothing to keep current
        expect(compareProbes(before, insetMoves, new Uint8Array(32))).toEqual({
            maxDelta: 0,
            meanDelta: 0,
        });
    });
});

describe('changedBox', () => {
    it('bounds the cells that moved by the threshold, inside the mask', () => {
        const before = new Uint8Array(6 * 4).fill(200);
        const after = new Uint8Array(before);
        after[1 * 6 + 2] = 100;
        after[2 * 6 + 3] = 100;
        after[3 * 6 + 5] = 100;
        const mask = new Uint8Array(24).fill(1);
        mask[3 * 6 + 5] = 0;

        expect(changedBox(before, after, mask, 6, 4, 6)).toEqual({
            x: 2,
            y: 1,
            width: 2,
            height: 2,
        });
        expect(changedBox(before, after, undefined, 6, 4, 6)).toEqual({
            x: 2,
            y: 1,
            width: 4,
            height: 3,
        });
        // a fade moves every cell a little: no box, a full render decides
        expect(
            changedBox(before, new Uint8Array(24).fill(198), undefined, 6, 4, 6),
        ).toBeUndefined();
        expect(changedBox(before, new Uint8Array(4), undefined, 6, 4, 6)).toBeUndefined();
    });
});

describe('needsCheck', () => {
    const settled = {
        now: 10_000,
        forced: false,
        current: true,
        lastChangeAt: 0,
        lastCheckAt: 9_990,
    };

    it('checks every frame until the picture settles, then every SETTLED_CHECK_MS', () => {
        expect(needsCheck(settled)).toBe(false);
        expect(needsCheck({ ...settled, lastCheckAt: 10_000 - SETTLED_CHECK_MS })).toBe(true);
        expect(needsCheck({ ...settled, lastChangeAt: 10_000 - SETTLED_AFTER_MS + 1 })).toBe(true);
        expect(needsCheck({ ...settled, forced: true })).toBe(true);
        expect(needsCheck({ ...settled, current: false })).toBe(true);
    });
});

describe('nextRenderAction', () => {
    const base: PolicyInput = {
        now: 10_000,
        forced: false,
        current: true,
        changed: false,
        paused: false,
        refinable: true,
        tier: 'base',
        lastRenderAt: 9_990,
        lastChangeAt: 9_990,
    };
    const decide = (patch: Partial<PolicyInput>) => nextRenderAction({ ...base, ...patch });

    it.each([
        ['an unchanged frame right after a render', {}, 'skip'],
        [
            'a settled picture gets one sharp render',
            { lastChangeAt: 10_000 - REFINE_AFTER_MS },
            'refined',
        ],
        ['a sharp settled picture then skips', { tier: 'refined', lastChangeAt: 0 }, 'skip'],
        [
            'an unchanged picture is refreshed at its tier',
            { tier: 'refined', lastChangeAt: 0, lastRenderAt: 10_000 - REFRESH_MS },
            'refined',
        ],
        [
            'an unrefinable picture refreshes at base',
            { refinable: false, lastChangeAt: 0, lastRenderAt: 0 },
            'base',
        ],
        ['a change in motion renders at base', { changed: true }, 'base'],
        [
            'a single change on a sharp picture stays sharp (a keyframe, a pointer stopping)',
            { changed: true, tier: 'refined', lastChangeAt: 10_000 - MOTION_WINDOW_MS - 1 },
            'refined',
        ],
        [
            'changes in quick succession drop to base',
            { changed: true, tier: 'refined', lastChangeAt: 10_000 - 100 },
            'base',
        ],
        ['a paused picture renders sharp at once', { forced: true, paused: true }, 'refined'],
        ['a seek on a sharp picture stays sharp', { forced: true, tier: 'refined' }, 'refined'],
        ['a forced render while moving stays at base', { forced: true }, 'base'],
        ['a stale canvas always renders', { current: false }, 'base'],
        ['no comparison possible renders', { changed: undefined }, 'base'],
        [
            'an unknown history is never taken as settled',
            { changed: undefined, lastChangeAt: Number.NEGATIVE_INFINITY },
            'base',
        ],
        [
            'a picture that cannot refine never does',
            { refinable: false, paused: true, forced: true },
            'base',
        ],
    ] as const)('%s', (_name, patch, expected) => {
        expect(decide(patch as Partial<PolicyInput>)).toBe(expected);
    });
});
