export interface Rect {
    x: number;
    y: number;
    width: number;
    height: number;
}

export interface Size {
    width: number;
    height: number;
}

export interface GeometryInput {
    /** the video element's box in CSS pixels */
    boxWidth: number;
    boxHeight: number;
    /** the decoded frame (`videoWidth`, `videoHeight`) */
    sourceWidth: number;
    sourceHeight: number;
    devicePixelRatio: number;
    /** the video's computed `object-fit` */
    objectFit: string;
    maxPixels?: number;
}

export interface RenderGeometry {
    /** the part of the decoded frame that is visible, for the 9-argument drawImage */
    source: Rect;
    /** where that part appears inside the box, in CSS pixels */
    destination: Rect;
    /** today's output: one canvas pixel per CSS pixel; analysis always runs at this size */
    base: Size;
    /** the sharper output for unchanging frames: up to device pixels, never past the source */
    target: Size;
    /** the target is worth rendering: at least REFINE_MIN_GAIN times the base area */
    refinable: boolean;
    key: string;
}

// about a 1920x1080 frame: the readback and keying cost of a refined frame
// stays near 20 ms, and it is paid once per unchanging picture
export const MAX_TARGET_PIXELS = 2_100_000;
// a refinement that adds less detail than this is not worth a second pass
const REFINE_MIN_GAIN = 1.3;

const size = (width: number, height: number): Size => ({
    width: Math.max(1, Math.round(width)),
    height: Math.max(1, Math.round(height)),
});

/**
 * Maps the decoded frame onto the video box the way CSS `object-fit` does,
 * so the overlay shows exactly the pixels the video shows: YouTube sizes its
 * video with `object-fit: cover`, which crops a sliver when the box and the
 * frame differ in aspect. Returns undefined when there is nothing to draw.
 */
export const renderGeometry = (input: GeometryInput): RenderGeometry | undefined => {
    const { boxHeight, boxWidth, sourceHeight, sourceWidth } = input;
    if (!(boxWidth >= 1 && boxHeight >= 1 && sourceWidth >= 1 && sourceHeight >= 1)) {
        return undefined;
    }

    let source: Rect = { x: 0, y: 0, width: sourceWidth, height: sourceHeight };
    let destination: Rect = { x: 0, y: 0, width: boxWidth, height: boxHeight };
    const coverScale = Math.max(boxWidth / sourceWidth, boxHeight / sourceHeight);
    const containScale = Math.min(boxWidth / sourceWidth, boxHeight / sourceHeight);

    const centered = (scale: number): Rect => {
        const width = sourceWidth * scale;
        const height = sourceHeight * scale;
        return { x: (boxWidth - width) / 2, y: (boxHeight - height) / 2, width, height };
    };

    switch (input.objectFit) {
        case 'cover': {
            const width = boxWidth / coverScale;
            const height = boxHeight / coverScale;
            source = {
                x: (sourceWidth - width) / 2,
                y: (sourceHeight - height) / 2,
                width,
                height,
            };
            break;
        }
        case 'contain':
            destination = centered(containScale);
            break;
        case 'scale-down':
            destination = centered(Math.min(1, containScale));
            break;
        case 'none': {
            // intrinsic size, centered, clipped to the box
            const visibleWidth = Math.min(sourceWidth, boxWidth);
            const visibleHeight = Math.min(sourceHeight, boxHeight);
            source = {
                x: (sourceWidth - visibleWidth) / 2,
                y: (sourceHeight - visibleHeight) / 2,
                width: visibleWidth,
                height: visibleHeight,
            };
            destination = {
                x: (boxWidth - visibleWidth) / 2,
                y: (boxHeight - visibleHeight) / 2,
                width: visibleWidth,
                height: visibleHeight,
            };
            break;
        }
        default:
            // fill: the whole frame stretched over the box
            break;
    }

    const base = size(destination.width, destination.height);
    // never invent pixels the source does not have, never exceed the device
    let scale = Math.min(
        Math.max(1, input.devicePixelRatio),
        source.width / destination.width,
        source.height / destination.height,
    );
    const maxPixels = input.maxPixels ?? MAX_TARGET_PIXELS;
    const area = destination.width * destination.height * scale * scale;
    if (area > maxPixels) {
        scale *= Math.sqrt(maxPixels / area);
    }
    const target = size(
        destination.width * Math.max(1, scale),
        destination.height * Math.max(1, scale),
    );
    const refinable = target.width * target.height >= base.width * base.height * REFINE_MIN_GAIN;

    const round = (value: number) => Math.round(value * 100) / 100;
    const key = [
        boxWidth,
        boxHeight,
        sourceWidth,
        sourceHeight,
        input.devicePixelRatio,
        input.objectFit,
        round(destination.x),
        round(destination.y),
    ].join(':');

    return { source, destination, base, target: refinable ? target : base, refinable, key };
};

/* change detection ------------------------------------------------------ */

export const DIFF_PROBE_WIDTH = 320;
export const DIFF_PROBE_HEIGHT = 180;

export interface ChangeThresholds {
    /** a single probe cell whose luma moved this much is a change (a caret, a pointer) */
    maxDelta: number;
    /** an average move this large is a change (a fade) */
    meanDelta: number;
}

// each probe cell averages a few source pixels, so encoder noise on an
// unchanging slide stays near one luma step there; a caret or a pointer moves
// a cell by far more, and a fade of one step per frame moves the mean by one.
// The live suite logs the measured deltas of unchanging slides to confirm these.
export const CHANGE_THRESHOLDS: Readonly<ChangeThresholds> = Object.freeze({
    maxDelta: 6,
    meanDelta: 1,
});

/** Integer Rec.-709 luma of every pixel, the same weights the analysis uses. */
export const lumaOf = (
    data: { readonly length: number; readonly [index: number]: number },
    target?: Uint8Array,
): Uint8Array => {
    const pixels = Math.floor(data.length / 4);
    const luma = target && target.length === pixels ? target : new Uint8Array(pixels);
    for (let pixel = 0, index = 0; pixel < pixels; pixel += 1, index += 4) {
        luma[pixel] =
            (2126 * (data[index] ?? 0) +
                7152 * (data[index + 1] ?? 0) +
                722 * (data[index + 2] ?? 0)) /
            10000;
    }
    return luma;
};

export interface ProbeDifference {
    maxDelta: number;
    meanDelta: number;
}

/**
 * Compares two probes, optionally only where the mask is set: an overlay
 * that draws only its inversions needs to stay current only there, while
 * changes elsewhere (a moving inset, a webcam) show live through it.
 */
export const compareProbes = (
    previous: Uint8Array,
    next: Uint8Array,
    mask?: Uint8Array,
): ProbeDifference => {
    if (previous.length !== next.length || next.length === 0) {
        return { maxDelta: 255, meanDelta: 255 };
    }
    const masked = mask !== undefined && mask.length === next.length;

    let maxDelta = 0;
    let total = 0;
    let counted = 0;
    for (let index = 0; index < next.length; index += 1) {
        if (masked && mask[index] !== 1) {
            continue;
        }
        const delta = Math.abs((next[index] ?? 0) - (previous[index] ?? 0));
        total += delta;
        counted += 1;
        if (delta > maxDelta) {
            maxDelta = delta;
        }
    }
    return { maxDelta, meanDelta: counted === 0 ? 0 : total / counted };
};

export interface ProbeBox {
    x: number;
    y: number;
    width: number;
    height: number;
}

// a change covering at most this share of the picture (a pointer, a caret,
// a ticking clock) is redrawn in place from the last analysis
export const PARTIAL_MAX_SHARE = 0.15;

/**
 * The bounding box, in probe cells, of every (masked) cell that moved by at
 * least `threshold`; undefined when no single cell did (a fade moves them all
 * a little, which needs a full render).
 */
export const changedBox = (
    previous: Uint8Array,
    next: Uint8Array,
    mask: Uint8Array | undefined,
    width: number,
    height: number,
    threshold: number,
): ProbeBox | undefined => {
    if (previous.length !== next.length || next.length !== width * height) {
        return undefined;
    }
    const masked = mask !== undefined && mask.length === next.length;
    let minX = width;
    let minY = height;
    let maxX = -1;
    let maxY = -1;
    for (let y = 0; y < height; y += 1) {
        for (let x = 0; x < width; x += 1) {
            const index = y * width + x;
            if (masked && mask[index] !== 1) {
                continue;
            }
            if (Math.abs((next[index] ?? 0) - (previous[index] ?? 0)) >= threshold) {
                minX = Math.min(minX, x);
                minY = Math.min(minY, y);
                maxX = Math.max(maxX, x);
                maxY = Math.max(maxY, y);
            }
        }
    }
    return maxX < 0
        ? undefined
        : { x: minX, y: minY, width: maxX - minX + 1, height: maxY - minY + 1 };
};

export interface BlockLayout {
    analysisWidth: number;
    analysisHeight: number;
    blockSize: number;
    blocksWide: number;
    /** nonzero where a block is drawn */
    kinds: Uint8Array;
}

/**
 * The probe cells that cover drawn blocks, grown by one cell so a change
 * straddling a block edge is never missed.
 */
export const drawnCellMask = (
    layout: BlockLayout,
    probeWidth: number,
    probeHeight: number,
): Uint8Array => {
    const covered = new Uint8Array(probeWidth * probeHeight);
    const { analysisHeight, analysisWidth, blockSize, blocksWide, kinds } = layout;
    for (let y = 0; y < probeHeight; y += 1) {
        const blockY = Math.floor(((y + 0.5) * analysisHeight) / probeHeight / blockSize);
        for (let x = 0; x < probeWidth; x += 1) {
            const blockX = Math.floor(((x + 0.5) * analysisWidth) / probeWidth / blockSize);
            if ((kinds[blockY * blocksWide + blockX] ?? 0) !== 0) {
                covered[y * probeWidth + x] = 1;
            }
        }
    }

    const mask = new Uint8Array(covered.length);
    for (let y = 0; y < probeHeight; y += 1) {
        for (let x = 0; x < probeWidth; x += 1) {
            let near = false;
            for (let dy = -1; dy <= 1 && !near; dy += 1) {
                for (let dx = -1; dx <= 1 && !near; dx += 1) {
                    const nx = x + dx;
                    const ny = y + dy;
                    near =
                        nx >= 0 &&
                        ny >= 0 &&
                        nx < probeWidth &&
                        ny < probeHeight &&
                        covered[ny * probeWidth + nx] === 1;
                }
            }
            mask[y * probeWidth + x] = near ? 1 : 0;
        }
    }
    return mask;
};

export const isChanged = (
    difference: ProbeDifference,
    thresholds: ChangeThresholds = CHANGE_THRESHOLDS,
): boolean =>
    difference.maxDelta >= thresholds.maxDelta || difference.meanDelta >= thresholds.meanDelta;

/* render policy --------------------------------------------------------- */

export type RenderTier = 'base' | 'refined';
export type RenderAction = 'skip' | 'base' | 'refined';

// an unchanging picture is still re-rendered this often: a safety net for a
// missed change in the drawn regions and for new light content appearing
// where nothing was drawn (which shows live until then)
export const REFRESH_MS = 1_000;
// each check reads two small probes back from the GPU (about 2 ms each,
// measured 2026-11-15, almost independent of size); a picture unchanged this
// long is checked only this often, so a slide change shows within two frames
export const SETTLED_AFTER_MS = 1_500;
export const SETTLED_CHECK_MS = 60;

/** Whether this playback frame needs its probes at all. */
export const needsCheck = (input: {
    now: number;
    forced: boolean;
    current: boolean;
    lastChangeAt: number;
    lastCheckAt: number;
}): boolean =>
    input.forced ||
    !input.current ||
    input.now - input.lastChangeAt < SETTLED_AFTER_MS ||
    input.now - input.lastCheckAt >= SETTLED_CHECK_MS;
// a picture unchanged this long is worth its sharp render
export const REFINE_AFTER_MS = 250;
// back to the cheaper output only when changes keep coming, not on a single
// keyframe or a pointer that stops: two changes within this window
export const MOTION_WINDOW_MS = 300;

export interface PolicyInput {
    now: number;
    /** something other than a new frame asked for this render (seek, pause, resize, settings) */
    forced: boolean;
    /** the canvas shows a render of the current geometry and options */
    current: boolean;
    /** the frame differs from the last rendered one (undefined: no comparison possible) */
    changed: boolean | undefined;
    paused: boolean;
    refinable: boolean;
    tier: RenderTier;
    lastRenderAt: number;
    /** the most recent change before this frame; the caller records this frame's change after deciding */
    lastChangeAt: number;
}

/**
 * Decides what one frame costs. Unchanging frames skip entirely (the canvas
 * keeps showing its last render) except for a periodic refresh; a picture
 * that settles is rendered once more at the sharper target resolution; only
 * sustained change returns to the cheaper base resolution.
 */
export const nextRenderAction = (input: PolicyInput): RenderAction => {
    // without a comparison frame nothing is known about motion: only a paused picture is settled
    const settled =
        input.paused ||
        (input.changed !== undefined && input.now - input.lastChangeAt >= REFINE_AFTER_MS);
    const sharpTier = (): RenderAction => (input.refinable && settled ? 'refined' : 'base');

    if (input.forced || !input.current || input.changed === undefined) {
        // keep a sharp picture sharp through seeks and settings changes on still content
        return input.tier === 'refined' && input.refinable ? 'refined' : sharpTier();
    }

    if (input.changed) {
        // this change and the one before it within the window: the picture is moving
        const inMotion = input.now - input.lastChangeAt <= MOTION_WINDOW_MS;
        if (input.tier === 'refined' && input.refinable && !inMotion) {
            return 'refined';
        }
        return 'base';
    }

    if (input.tier === 'base' && input.refinable && settled) {
        return 'refined';
    }
    if (input.now - input.lastRenderAt >= REFRESH_MS) {
        return input.tier === 'refined' && input.refinable ? 'refined' : 'base';
    }
    return 'skip';
};
