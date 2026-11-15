import { describe, expect, it } from '@jest/globals';

import {
    analyzeBlocks,
    applyBlockDecisions,
    FrameGate,
    invertLightBlocks,
    measureLightness,
    outputRectForArea,
    type PixelFrame,
    SENSITIVITY_PROFILES,
} from '~contentscript/blocks';

const frameOf = (
    width: number,
    height: number,
    fill: (x: number, y: number) => readonly [number, number, number],
): PixelFrame => {
    const data = new Uint8ClampedArray(width * height * 4);
    for (let y = 0; y < height; y += 1) {
        for (let x = 0; x < width; x += 1) {
            const [red, green, blue] = fill(x, y);
            const index = (y * width + x) * 4;
            data[index] = red;
            data[index + 1] = green;
            data[index + 2] = blue;
            data[index + 3] = 255;
        }
    }
    return { data, width, height };
};

const at = (frame: PixelFrame, x: number, y: number): readonly [number, number, number] => {
    const index = (y * frame.width + x) * 4;
    return [frame.data[index] ?? -1, frame.data[index + 1] ?? -1, frame.data[index + 2] ?? -1];
};

const options = { blockFraction: 0.5, blockSize: 4, intensity: 1 };

describe('block inversion', () => {
    it('turns a white block with dark text into a dark block with light text', () => {
        const frame = frameOf(4, 4, (x, y) =>
            x === 1 && y === 1 ? [55, 55, 55] : [255, 255, 255],
        );

        expect(invertLightBlocks(frame, options).invertedBlocks).toBe(1);
        expect(at(frame, 0, 0)).toEqual([0, 0, 0]);
        expect(at(frame, 1, 1)).toEqual([200, 200, 200]);
    });

    it('keeps colored pixels even inside an inverted block', () => {
        const frame = frameOf(4, 4, (x, y) =>
            x === 2 && y === 2 ? [40, 120, 220] : [250, 250, 250],
        );

        expect(invertLightBlocks(frame, options).invertedBlocks).toBe(1);
        expect(at(frame, 0, 0)).toEqual([5, 5, 5]);
        expect(at(frame, 2, 2)).toEqual([40, 120, 220]);
    });

    it('leaves white text on a dark background untouched', () => {
        const frame = frameOf(4, 4, (x) => (x === 0 ? [255, 255, 255] : [18, 18, 18]));

        expect(invertLightBlocks(frame, options).invertedBlocks).toBe(0);
        expect(at(frame, 0, 0)).toEqual([255, 255, 255]);
        expect(at(frame, 3, 3)).toEqual([18, 18, 18]);
    });

    it('leaves photo-like blocks untouched', () => {
        const frame = frameOf(4, 4, () => [190, 140, 110]);

        expect(invertLightBlocks(frame, options).invertedBlocks).toBe(0);
        expect(at(frame, 1, 1)).toEqual([190, 140, 110]);
    });

    it('keeps tinted photo shadows even when a block straddles the photo edge', () => {
        // left half white background, right half a photo's dark sepia rim:
        // the block qualifies at 50% yet the rim must keep its color
        const frame = frameOf(4, 4, (x) => (x < 2 ? [255, 255, 255] : [96, 61, 38]));

        expect(invertLightBlocks(frame, options).invertedBlocks).toBe(1);
        expect(at(frame, 0, 0)).toEqual([0, 0, 0]);
        expect(at(frame, 3, 0)).toEqual([96, 61, 38]);
    });

    it('darkens background pixels in blocks bordering an inverted region', () => {
        const frame = frameOf(8, 4, (x) => (x < 4 || x === 7 ? [255, 255, 255] : [190, 140, 110]));

        expect(invertLightBlocks(frame, options).invertedBlocks).toBe(1);
        expect(at(frame, 0, 0)).toEqual([0, 0, 0]);
        expect(at(frame, 7, 0)).toEqual([0, 0, 0]);
        expect(at(frame, 5, 0)).toEqual([190, 140, 110]);
    });

    it('keeps bold glyph bodies readable in blocks bordering an inverted region', () => {
        // right block is glyph-dominant: near-black ink must flip to light,
        // while mid-gray photo tones in the same block keep their value
        const frame = frameOf(8, 4, (x, y) => {
            if (x < 4) {
                return [255, 255, 255];
            }
            if (y === 3) {
                return [150, 150, 150];
            }
            return x === 7 ? [255, 255, 255] : [20, 20, 20];
        });

        expect(invertLightBlocks(frame, options).invertedBlocks).toBe(1);
        expect(at(frame, 7, 0)).toEqual([0, 0, 0]);
        expect(at(frame, 5, 0)).toEqual([235, 235, 235]);
        expect(at(frame, 5, 3)).toEqual([150, 150, 150]);
    });

    it('leaves light pockets alone when no inverted region is nearby', () => {
        const frame = frameOf(12, 4, (x) =>
            x < 4 || x === 11 ? [255, 255, 255] : [190, 140, 110],
        );

        invertLightBlocks(frame, options);
        expect(at(frame, 0, 0)).toEqual([0, 0, 0]);
        expect(at(frame, 11, 0)).toEqual([255, 255, 255]);
        expect(at(frame, 6, 0)).toEqual([190, 140, 110]);
    });

    it('protects whole photo regions including their white backdrop and dark tones', () => {
        // left half: slide background; right half: a 2x2-block grayscale photo
        // (noisy midtones) containing one white backdrop pixel and one near-black
        // pixel - both would flip under the border rules without protection
        const frame = frameOf(16, 8, (x, y) => {
            if (x < 8) {
                return [255, 255, 255];
            }
            if (x === 8 && y === 0) {
                return [255, 255, 255];
            }
            if (x === 9 && y === 0) {
                return [30, 30, 30];
            }
            return (x + y) % 2 === 0 ? [100, 100, 100] : [160, 160, 160];
        });

        invertLightBlocks(frame, options);

        expect(at(frame, 0, 0)).toEqual([0, 0, 0]);
        expect(at(frame, 8, 0)).toEqual([255, 255, 255]);
        expect(at(frame, 9, 0)).toEqual([30, 30, 30]);
        expect(at(frame, 10, 1)).toEqual([160, 160, 160]);
    });

    it('never lets colored content seed protection', () => {
        // colored text is chroma-protected pixel by pixel; its background
        // must keep inverting rather than being shielded as a photo
        const frame = frameOf(16, 8, (x, y) => {
            if (x < 8) {
                return [255, 255, 255];
            }
            return (x + y) % 2 === 0 ? [230, 130, 110] : [255, 255, 255];
        });

        invertLightBlocks(frame, options);

        expect(at(frame, 0, 0)).toEqual([0, 0, 0]);
        expect(at(frame, 9, 0)).toEqual([0, 0, 0]);
        expect(at(frame, 8, 0)).toEqual([230, 130, 110]);
    });

    it('keeps borderline photo blocks protected across frames instead of strobing', () => {
        const photo = (x: number, y: number): readonly [number, number, number] =>
            (x + y) % 2 === 0 ? [100, 100, 100] : [160, 160, 160];
        const strong = frameOf(16, 8, (x, y) => (x < 8 ? [255, 255, 255] : photo(x, y)));
        // next frame: noise weakened one photo block to between the exit and
        // enter thresholds (5/16 midtones = 0.31)
        const weak = () =>
            frameOf(16, 8, (x, y) => {
                if (x < 8) {
                    return [255, 255, 255];
                }
                if (x < 12 && y < 4) {
                    return y === 0 || (x === 8 && y === 1) ? [100, 100, 100] : [255, 255, 255];
                }
                return photo(x, y);
            });

        const first = invertLightBlocks(strong, options);

        const withMemory = weak();
        invertLightBlocks(withMemory, options, first.protection);
        expect(at(withMemory, 9, 2)).toEqual([255, 255, 255]);

        const withoutMemory = weak();
        invertLightBlocks(withoutMemory, options);
        expect(at(withoutMemory, 9, 2)).toEqual([0, 0, 0]);
    });

    it('protects only sparse component blocks, never their whole bounding box', () => {
        // an L of photo blocks (left column plus bottom row) must not shield
        // the white slide area inside its bounding box from inversion
        const photo = (x: number, y: number): readonly [number, number, number] =>
            (x + y) % 2 === 0 ? [100, 100, 100] : [160, 160, 160];
        const frame = frameOf(20, 16, (x, y) => (x < 4 || y >= 12 ? photo(x, y) : [255, 255, 255]));

        const result = invertLightBlocks(frame, options);

        expect(result.invertedBlocks).toBeGreaterThan(0);
        expect(at(frame, 10, 5)).toEqual([0, 0, 0]);
        expect(at(frame, 1, 1)).toEqual([100, 100, 100]);
        expect(at(frame, 10, 14)).toEqual([100, 100, 100]);
    });

    it('keeps isolated textured blocks invertible', () => {
        // a lone noisy block (a logo, a chart glyph) is no photograph: its
        // white pixels still flip through the border rule
        const frame = frameOf(12, 4, (x, y) => {
            if (x < 4 || x >= 8) {
                return [255, 255, 255];
            }
            if (x === 4 && y === 0) {
                return [255, 255, 255];
            }
            return (x + y) % 2 === 0 ? [100, 100, 100] : [160, 160, 160];
        });

        invertLightBlocks(frame, options);

        expect(at(frame, 0, 0)).toEqual([0, 0, 0]);
        expect(at(frame, 4, 0)).toEqual([0, 0, 0]);
        expect(at(frame, 5, 0)).toEqual([160, 160, 160]);
    });

    it('measures clipped edge blocks by their real pixel count', () => {
        const frame = frameOf(6, 4, () => [255, 255, 255]);

        expect(invertLightBlocks(frame, options).invertedBlocks).toBe(2);
        expect(at(frame, 5, 3)).toEqual([0, 0, 0]);
    });

    it('dims the inverted result by the configured intensity', () => {
        const frame = frameOf(4, 4, (x) => (x === 0 ? [55, 55, 55] : [255, 255, 255]));

        invertLightBlocks(frame, { ...options, intensity: 0.65 });

        expect(at(frame, 1, 0)).toEqual([0, 0, 0]);
        expect(at(frame, 0, 0)).toEqual([130, 130, 130]);
    });

    it('requires a stricter background share at lower sensitivity', () => {
        const half = (x: number): readonly [number, number, number] =>
            x < 2 ? [255, 255, 255] : [18, 18, 18];

        const strict = frameOf(4, 4, half);
        expect(
            invertLightBlocks(strict, {
                ...options,
                blockFraction: SENSITIVITY_PROFILES.low.blockFraction,
            }).invertedBlocks,
        ).toBe(0);

        const permissive = frameOf(4, 4, half);
        expect(
            invertLightBlocks(permissive, {
                ...options,
                blockFraction: SENSITIVITY_PROFILES.high.blockFraction,
            }).invertedBlocks,
        ).toBe(1);
    });

    it('rejects malformed frames and block sizes', () => {
        expect(() =>
            invertLightBlocks({ data: new Uint8ClampedArray(4), width: 4, height: 4 }, options),
        ).toThrow('Invalid pixel frame');
        expect(() =>
            invertLightBlocks(
                frameOf(2, 2, () => [255, 255, 255]),
                { ...options, blockSize: 0 },
            ),
        ).toThrow('Invalid block size');
    });
});

const upscale = (frame: PixelFrame, factor: number): PixelFrame =>
    frameOf(frame.width * factor, frame.height * factor, (x, y) =>
        at(frame, Math.floor(x / factor), Math.floor(y / factor)),
    );

const cloneFrame = (frame: PixelFrame): PixelFrame => ({
    data: new Uint8ClampedArray(frame.data as Uint8ClampedArray),
    width: frame.width,
    height: frame.height,
});

// a slide: white background, dark text strokes, a colored accent, and a
// textured gray photo, so every block kind and every pixel rule is exercised
const slide = frameOf(60, 40, (x, y) => {
    if (x >= 36 && x < 56 && y >= 8 && y < 32) {
        const tone = 90 + ((x * 37 + y * 53) % 80);
        return [tone, tone, tone];
    }
    if (y % 6 === 2 && x > 4 && x < 30 && x % 3 !== 0) {
        return [24, 24, 24];
    }
    if (x >= 8 && x < 12 && y >= 30 && y < 34) {
        return [30, 140, 220];
    }
    return [248, 248, 248];
});

describe('analysis and output at different resolutions', () => {
    const slideOptions = { blockFraction: 0.5, blockSize: 4, intensity: 0.9 };

    it('matches the original output exactly when the output is an integer upscale', () => {
        const expected = cloneFrame(slide);
        invertLightBlocks(expected, slideOptions);

        for (const factor of [2, 3]) {
            const decisions = analyzeBlocks(slide, slideOptions);
            const output = upscale(slide, factor);
            applyBlockDecisions(output, decisions, slideOptions.intensity);
            expect(Array.from(output.data)).toEqual(Array.from(upscale(expected, factor).data));
        }
    });

    it('covers every output pixel exactly once at a fractional scale', () => {
        const white = frameOf(23, 17, () => [255, 255, 255]);
        const decisions = analyzeBlocks(white, { blockFraction: 0.5, blockSize: 4 });
        // 23 x 17 analysis frame shown at 1.7266x: 40 x 29 output pixels
        const output = frameOf(40, 29, () => [255, 255, 255]);
        applyBlockDecisions(output, decisions, 1);

        // a skipped pixel would stay white, a pixel inverted twice would turn white again
        for (let y = 0; y < output.height; y += 1) {
            for (let x = 0; x < output.width; x += 1) {
                expect(at(output, x, y)).toEqual([0, 0, 0]);
            }
        }
    });

    it('keeps the photo protection of the analysis, whatever the output size', () => {
        const decisions = analyzeBlocks(slide, slideOptions);
        const again = analyzeBlocks(slide, slideOptions, decisions.protection);
        expect(Array.from(again.protection)).toEqual(Array.from(decisions.protection));

        // the textured photo stays exactly as it was at 2x
        const output = upscale(slide, 2);
        applyBlockDecisions(output, again, slideOptions.intensity);
        expect(at(output, 90, 40)).toEqual(at(upscale(slide, 2), 90, 40));
        // the slide background around it is darkened
        expect(at(output, 2, 2)).toEqual([6, 6, 6]);
    });
});

describe('drawing only the inversions', () => {
    const alphaAt = (frame: PixelFrame, x: number, y: number) =>
        frame.data[(y * frame.width + x) * 4 + 3] ?? -1;

    it('leaves every pixel it does not invert transparent, so the live video shows there', () => {
        const output = cloneFrame(slide);
        const decisions = analyzeBlocks(slide, { blockFraction: 0.5, blockSize: 4 });
        applyBlockDecisions(output, decisions, 0.9, { transparentUntouched: true });

        // slide background and text: inverted and opaque
        expect(alphaAt(output, 2, 2)).toBe(255);
        expect(at(output, 2, 2)).toEqual([6, 6, 6]);
        // the photo (protected) and the colored accent (kept by chroma): transparent
        expect(alphaAt(output, 45, 20)).toBe(0);
        expect(alphaAt(output, 9, 31)).toBe(0);
    });

    it('keeps the opaque output by default', () => {
        const output = cloneFrame(slide);
        applyBlockDecisions(
            output,
            analyzeBlocks(slide, { blockFraction: 0.5, blockSize: 4 }),
            0.9,
        );
        expect(alphaAt(output, 45, 20)).toBe(255);
    });
});

describe('redrawing part of the output', () => {
    const crop = (frame: PixelFrame, x0: number, y0: number, width: number, height: number) =>
        frameOf(width, height, (x, y) => at(frame, x0 + x, y0 + y));

    it('gives exactly the same pixels as the full output, inside the region', () => {
        for (const factor of [1, 2]) {
            const decisions = analyzeBlocks(slide, { blockFraction: 0.5, blockSize: 4 });
            const full = upscale(slide, factor);
            applyBlockDecisions(full, decisions, 0.9);

            const outputSize = { width: slide.width * factor, height: slide.height * factor };
            const rect = outputRectForArea(decisions, outputSize.width, outputSize.height, {
                x: 6,
                y: 5,
                width: 9,
                height: 6,
            });
            const part = crop(upscale(slide, factor), rect.x, rect.y, rect.width, rect.height);
            applyBlockDecisions(part, decisions, 0.9, { origin: rect, outputSize });

            expect(Array.from(part.data)).toEqual(
                Array.from(crop(full, rect.x, rect.y, rect.width, rect.height).data),
            );
        }
    });

    it('snaps the region to whole blocks with a margin, clamped to the output', () => {
        const decisions = analyzeBlocks(slide, { blockFraction: 0.5, blockSize: 4 });
        // analysis 6..15 x 5..11 touches blocks 1..3 x 1..2; one block of margin each side
        expect(outputRectForArea(decisions, 60, 40, { x: 6, y: 5, width: 9, height: 6 })).toEqual({
            x: 0,
            y: 0,
            width: 20,
            height: 16,
        });
        expect(
            outputRectForArea(decisions, 120, 80, { x: 58, y: 38, width: 1, height: 1 }, 0),
        ).toEqual({
            x: 112,
            y: 72,
            width: 8,
            height: 8,
        });
    });
});

describe('letterbox and pillarbox bars', () => {
    // a 4:3 slide inside a 16:9 frame: black bars at the sides, the slide's
    // edge falling inside a block (x = 13), dark text on the slide
    const pillarboxed = frameOf(64, 24, (x, y) => {
        if (x < 13 || x >= 51) {
            return [0, 0, 0];
        }
        if (y === 10 && x > 16 && x < 40) {
            return [20, 20, 20];
        }
        return [250, 250, 250];
    });

    it('never inverts the bars, whichever kind of block they fall in', () => {
        const output = cloneFrame(pillarboxed);
        const decisions = analyzeBlocks(pillarboxed, { blockFraction: 0.5, blockSize: 4 });
        expect(decisions.content).toEqual({ left: 13, top: 0, right: 51, bottom: 24 });
        applyBlockDecisions(output, decisions, 1, { transparentUntouched: true });

        for (const x of [0, 8, 12, 51, 63]) {
            for (const y of [0, 10, 23]) {
                expect(at(output, x, y)).toEqual([0, 0, 0]);
                expect(output.data[(y * output.width + x) * 4 + 3]).toBe(0);
            }
        }
        // the slide itself is inverted as before, its text included
        expect(at(output, 30, 2)).toEqual([5, 5, 5]);
        expect(at(output, 20, 10)).toEqual([235, 235, 235]);
    });

    it('finds bars at the top and bottom too, and none on a full-frame picture', () => {
        const letterboxed = frameOf(20, 20, (_x, y) =>
            y < 3 || y >= 17 ? [8, 8, 8] : [250, 250, 250],
        );
        expect(analyzeBlocks(letterboxed, { blockFraction: 0.5, blockSize: 4 }).content).toEqual({
            left: 0,
            top: 3,
            right: 20,
            bottom: 17,
        });
        expect(analyzeBlocks(slide, { blockFraction: 0.5, blockSize: 4 }).content).toEqual({
            left: 0,
            top: 0,
            right: slide.width,
            bottom: slide.height,
        });
        // a dark picture is not all bars: at most a third of each side is searched
        const dark = frameOf(30, 30, () => [0, 0, 0]);
        expect(analyzeBlocks(dark, { blockFraction: 0.5, blockSize: 4 }).content).toEqual({
            left: 10,
            top: 10,
            right: 20,
            bottom: 20,
        });
    });
});

describe('lightness measurement', () => {
    it('reports the share of light background pixels', () => {
        const frame = frameOf(4, 2, (x) => (x < 2 ? [250, 250, 250] : [20, 20, 20]));

        expect(measureLightness(frame, 1)).toBe(0.5);
    });

    it('does not count bright but colorful pixels as background', () => {
        const frame = frameOf(2, 2, () => [230, 210, 160]);

        expect(measureLightness(frame, 1)).toBe(0);
    });

    it('samples on a stride for large frames', () => {
        const frame = frameOf(8, 8, (x, y) =>
            x === 0 && y === 0 ? [255, 255, 255] : [10, 10, 10],
        );

        expect(measureLightness(frame)).toBe(0.25);
    });

    it('rejects malformed frames', () => {
        expect(() => measureLightness({ data: [], width: 1, height: 1 })).toThrow(
            'Invalid pixel frame',
        );
    });
});

describe('frame gate', () => {
    it('needs consecutive light frames to switch on and dark frames to switch off', () => {
        const gate = new FrameGate();

        expect(gate.update(true)).toBe(false);
        expect(gate.update(true)).toBe(true);
        expect(gate.update(false)).toBe(true);
        expect(gate.update(false)).toBe(true);
        expect(gate.update(false)).toBe(false);
    });

    it('reacts immediately on stable paused frames', () => {
        const gate = new FrameGate();

        expect(gate.update(true, true)).toBe(true);
        expect(gate.update(false, true)).toBe(false);
    });

    it('resets to unlit', () => {
        const gate = new FrameGate();
        gate.update(true, true);
        expect(gate.value).toBe(true);

        gate.reset();
        expect(gate.value).toBe(false);
    });
});

describe('sensitivity profiles', () => {
    it('orders thresholds from strict to permissive', () => {
        expect(SENSITIVITY_PROFILES.low.gateRatio).toBeGreaterThan(
            SENSITIVITY_PROFILES.balanced.gateRatio,
        );
        expect(SENSITIVITY_PROFILES.balanced.gateRatio).toBeGreaterThan(
            SENSITIVITY_PROFILES.high.gateRatio,
        );
        expect(SENSITIVITY_PROFILES.low.blockFraction).toBeGreaterThan(
            SENSITIVITY_PROFILES.balanced.blockFraction,
        );
        expect(SENSITIVITY_PROFILES.balanced.blockFraction).toBeGreaterThan(
            SENSITIVITY_PROFILES.high.blockFraction,
        );
    });
});
