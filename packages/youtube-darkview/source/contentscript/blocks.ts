import type { DarkviewSensitivity } from '~data/settings';

export interface PixelFrame {
    data: {
        readonly length: number;
        [index: number]: number;
    };
    width: number;
    height: number;
}

export interface SensitivityProfile {
    blockFraction: number;
    gateRatio: number;
}

export interface BlockInversionOptions {
    blockSize: number;
    blockFraction: number;
    intensity: number;
}

export const BLOCK_SIZE = 20;
export const MEASURE_STRIDE = 4;

// a pixel reads as light background only when bright AND nearly neutral,
// so pale skin, sepia photos, and sky do not count as invertible white
const BACKGROUND_MIN_LUMINANCE = 204;
const BACKGROUND_MAX_CHROMA = 41;
// within a qualified block, besides background only truly neutral ink flips
// (text glyphs, gray lines); even slightly tinted pixels - photo shadows,
// skin, sepia - keep their color where a block straddles a photo edge
const NEUTRAL_INK_MAX_CHROMA = 24;
// border blocks flip only near-black ink besides background, so bold glyph
// bodies stay readable while mid-gray photo edges keep their tone
const DARK_INK_MAX_LUMINANCE = 90;

// measured on real lecture videos: light-background slides span roughly
// 0.40-0.75 light ratio even when dense with figures, while dark and
// colorful footage stays well below 0.3 - the gate ratios sit in that gap
export const SENSITIVITY_PROFILES: Readonly<Record<DarkviewSensitivity, SensitivityProfile>> = {
    low: { blockFraction: 0.65, gateRatio: 0.45 },
    balanced: { blockFraction: 0.5, gateRatio: 0.35 },
    high: { blockFraction: 0.4, gateRatio: 0.28 },
};

const validateFrame = (frame: PixelFrame): void => {
    if (frame.width < 1 || frame.height < 1 || frame.data.length < frame.width * frame.height * 4) {
        throw new Error('Invalid pixel frame');
    }
};

const isBackground = (red: number, green: number, blue: number): boolean => {
    const luminance = (2126 * red + 7152 * green + 722 * blue) / 10000;
    if (luminance < BACKGROUND_MIN_LUMINANCE) {
        return false;
    }
    const chroma = Math.max(red, green, blue) - Math.min(red, green, blue);
    return chroma <= BACKGROUND_MAX_CHROMA;
};

export const measureLightness = (frame: PixelFrame, stride: number = MEASURE_STRIDE): number => {
    validateFrame(frame);
    const { data, height, width } = frame;

    let background = 0;
    let sampled = 0;
    for (let y = 0; y < height; y += stride) {
        for (let x = 0; x < width; x += stride) {
            const index = (y * width + x) * 4;
            sampled += 1;
            if (isBackground(data[index] ?? 0, data[index + 1] ?? 0, data[index + 2] ?? 0)) {
                background += 1;
            }
        }
    }

    return sampled === 0 ? 0 : background / sampled;
};

// photo content is what neither color nor brightness can protect: achromatic
// photographs. Their signature is continuous NEUTRAL tone - a high share of
// low-chroma mid-range luminance with real local variance - while slide
// backgrounds are perfectly flat, text is bimodal (measured: slide background
// variance p90 = 0, text mid-tone share <= 0.22, photo content ~0.70), and
// colored content of any kind is already chroma-protected pixel by pixel, so
// it must not seed protection (colored text would keep its background bright)
const MIDTONE_MIN_LUMINANCE = 64;
const MIDTONE_MAX_LUMINANCE = 192;
const MIDTONE_MAX_CHROMA = 41;
const PHOTO_MIN_MIDTONE_SHARE = 0.35;
const PHOTO_MIN_VARIANCE = 50;
// photographs occupy rectangles of many blocks; isolated textured blocks
// (logos, chart glyphs) stay invertible
const PHOTO_MIN_COMPONENT_BLOCKS = 4;
// video noise makes borderline blocks oscillate around the seed thresholds;
// a block that was protected last frame keeps its seed at these lower exit
// bounds, so photo protection cannot strobe frame to frame
const PHOTO_EXIT_MIDTONE_SHARE = 0.28;
const PHOTO_EXIT_VARIANCE = 35;
// a sparse (L-shaped, diagonal) component would protect a bounding box that
// is mostly not photo - swallowing unrelated text; below this fill ratio
// only the component's own blocks are protected
const PHOTO_MIN_BOX_FILL = 0.45;

export interface BlockInversionResult {
    invertedBlocks: number;
    protection: Uint8Array;
}

// photos are rectangles: protect the bounding box of every large-enough,
// dense-enough connected component of photo-like blocks, so a photograph's
// flat backdrop and dark regions are covered along with its textured content
const protectPhotoRegions = (
    seeds: Uint8Array,
    blocksWide: number,
    blocksHigh: number,
): Uint8Array => {
    const protectedBlocks = new Uint8Array(blocksWide * blocksHigh);
    const visited = new Uint8Array(blocksWide * blocksHigh);
    const stack: number[] = [];

    for (let start = 0; start < seeds.length; start += 1) {
        if (seeds[start] !== 1 || visited[start] === 1) {
            continue;
        }

        const component: number[] = [];
        stack.push(start);
        visited[start] = 1;
        while (stack.length > 0) {
            const block = stack.pop() as number;
            component.push(block);
            const blockX = block % blocksWide;
            const blockY = (block - blockX) / blocksWide;
            const neighbors = [
                blockX > 0 ? block - 1 : -1,
                blockX < blocksWide - 1 ? block + 1 : -1,
                blockY > 0 ? block - blocksWide : -1,
                blockY < blocksHigh - 1 ? block + blocksWide : -1,
            ];
            for (const neighbor of neighbors) {
                if (neighbor >= 0 && seeds[neighbor] === 1 && visited[neighbor] !== 1) {
                    visited[neighbor] = 1;
                    stack.push(neighbor);
                }
            }
        }

        if (component.length < PHOTO_MIN_COMPONENT_BLOCKS) {
            continue;
        }

        let minX = blocksWide;
        let maxX = -1;
        let minY = blocksHigh;
        let maxY = -1;
        for (const block of component) {
            const blockX = block % blocksWide;
            const blockY = (block - blockX) / blocksWide;
            minX = Math.min(minX, blockX);
            maxX = Math.max(maxX, blockX);
            minY = Math.min(minY, blockY);
            maxY = Math.max(maxY, blockY);
        }

        const boxArea = (maxX - minX + 1) * (maxY - minY + 1);
        if (component.length / boxArea < PHOTO_MIN_BOX_FILL) {
            for (const block of component) {
                protectedBlocks[block] = 1;
            }
            continue;
        }
        for (let blockY = minY; blockY <= maxY; blockY += 1) {
            for (let blockX = minX; blockX <= maxX; blockX += 1) {
                protectedBlocks[blockY * blocksWide + blockX] = 1;
            }
        }
    }

    return protectedBlocks;
};

// letterbox and pillarbox bars: whole edge columns or rows of near-black.
// Without this, a block bordering the slide that holds only bar pixels flips
// them as "dark ink" and paints a white strip down the slide's edge (measured
// on a pillarboxed lecture, 2026-11-15)
const BAR_MAX_LUMINANCE = 24;
const BAR_MIN_SHARE = 0.97;

/** The picture inside any black bars, in analysis pixels; right and bottom exclusive. */
export interface ContentRect {
    left: number;
    top: number;
    right: number;
    bottom: number;
}

const findContent = (frame: PixelFrame): ContentRect => {
    const { data, height, width } = frame;
    const dark = (x: number, y: number): boolean => {
        const index = (y * width + x) * 4;
        return (
            (2126 * (data[index] ?? 0) +
                7152 * (data[index + 1] ?? 0) +
                722 * (data[index + 2] ?? 0)) /
                10000 <=
            BAR_MAX_LUMINANCE
        );
    };
    const barColumn = (x: number): boolean => {
        let darkCount = 0;
        let sampled = 0;
        for (let y = 0; y < height; y += 2) {
            sampled += 1;
            darkCount += dark(x, y) ? 1 : 0;
        }
        return darkCount >= sampled * BAR_MIN_SHARE;
    };
    const barRow = (y: number): boolean => {
        let darkCount = 0;
        let sampled = 0;
        for (let x = 0; x < width; x += 2) {
            sampled += 1;
            darkCount += dark(x, y) ? 1 : 0;
        }
        return darkCount >= sampled * BAR_MIN_SHARE;
    };

    // a bar never covers more than a third of a side: a dark picture is not all bars
    const maxSideX = Math.floor(width / 3);
    const maxSideY = Math.floor(height / 3);
    let left = 0;
    while (left < maxSideX && barColumn(left)) {
        left += 1;
    }
    let right = width;
    while (right > width - maxSideX && barColumn(right - 1)) {
        right -= 1;
    }
    let top = 0;
    while (top < maxSideY && barRow(top)) {
        top += 1;
    }
    let bottom = height;
    while (bottom > height - maxSideY && barRow(bottom - 1)) {
        bottom -= 1;
    }
    return { left, top, right, bottom };
};

/** How a block is treated when the decisions are applied. */
export const BLOCK_UNTOUCHED = 0;
export const BLOCK_QUALIFIED = 1;
export const BLOCK_BORDER = 2;

/**
 * The per-block outcome of analyzing one frame. Analysis always runs at the
 * resolution the thresholds were calibrated for (the player's CSS size with
 * 20 px blocks); the decisions can then be applied to the same frame at any
 * output resolution without changing which blocks invert.
 */
export interface BlockDecisions {
    analysisWidth: number;
    analysisHeight: number;
    blockSize: number;
    blocksWide: number;
    blocksHigh: number;
    /** BLOCK_UNTOUCHED, BLOCK_QUALIFIED, or BLOCK_BORDER per block, row-major */
    kinds: Uint8Array;
    /** the picture inside any letterbox or pillarbox bars; nothing outside is inverted */
    content: ContentRect;
    invertedBlocks: number;
    protection: Uint8Array;
}

export const analyzeBlocks = (
    frame: PixelFrame,
    options: Pick<BlockInversionOptions, 'blockFraction' | 'blockSize'>,
    previousProtection?: Uint8Array,
): BlockDecisions => {
    validateFrame(frame);
    const { data, height, width } = frame;
    const { blockFraction, blockSize } = options;
    if (blockSize < 1) {
        throw new Error('Invalid block size');
    }

    const blocksWide = Math.ceil(width / blockSize);
    const blocksHigh = Math.ceil(height / blockSize);
    const gridSize = blocksWide * blocksHigh;
    const stickySeeds =
        previousProtection && previousProtection.length === gridSize
            ? previousProtection
            : undefined;
    const backgroundShare = new Float64Array(gridSize);
    const photoSeeds = new Uint8Array(gridSize);
    const qualified = new Uint8Array(gridSize);
    let invertedBlocks = 0;

    for (let blockY = 0; blockY < blocksHigh; blockY += 1) {
        const startY = blockY * blockSize;
        const endY = Math.min(startY + blockSize, height);

        for (let blockX = 0; blockX < blocksWide; blockX += 1) {
            const startX = blockX * blockSize;
            const endX = Math.min(startX + blockSize, width);

            let backgroundPixels = 0;
            let luminanceSum = 0;
            let luminanceSquareSum = 0;
            let midtonePixels = 0;
            for (let y = startY; y < endY; y += 1) {
                let index = (y * width + startX) * 4;
                for (let x = startX; x < endX; x += 1, index += 4) {
                    const red = data[index] ?? 0;
                    const green = data[index + 1] ?? 0;
                    const blue = data[index + 2] ?? 0;
                    if (isBackground(red, green, blue)) {
                        backgroundPixels += 1;
                    }
                    const luminance = (2126 * red + 7152 * green + 722 * blue) / 10000;
                    luminanceSum += luminance;
                    luminanceSquareSum += luminance * luminance;
                    if (
                        luminance >= MIDTONE_MIN_LUMINANCE &&
                        luminance < MIDTONE_MAX_LUMINANCE &&
                        Math.max(red, green, blue) - Math.min(red, green, blue) <=
                            MIDTONE_MAX_CHROMA
                    ) {
                        midtonePixels += 1;
                    }
                }
            }

            const blockPixels = (endX - startX) * (endY - startY);
            const block = blockY * blocksWide + blockX;
            backgroundShare[block] = backgroundPixels / blockPixels;
            const mean = luminanceSum / blockPixels;
            const variance = luminanceSquareSum / blockPixels - mean * mean;
            const midtoneShare = midtonePixels / blockPixels;
            if (
                (midtoneShare >= PHOTO_MIN_MIDTONE_SHARE && variance >= PHOTO_MIN_VARIANCE) ||
                (stickySeeds?.[block] === 1 &&
                    midtoneShare >= PHOTO_EXIT_MIDTONE_SHARE &&
                    variance >= PHOTO_EXIT_VARIANCE)
            ) {
                photoSeeds[block] = 1;
            }
        }
    }

    const protectedBlocks = protectPhotoRegions(photoSeeds, blocksWide, blocksHigh);
    for (let block = 0; block < gridSize; block += 1) {
        if (protectedBlocks[block] !== 1 && (backgroundShare[block] ?? 0) >= blockFraction) {
            qualified[block] = 1;
            invertedBlocks += 1;
        }
    }

    const hasQualifiedNeighbor = (blockX: number, blockY: number): boolean => {
        for (let deltaY = -1; deltaY <= 1; deltaY += 1) {
            for (let deltaX = -1; deltaX <= 1; deltaX += 1) {
                const neighborX = blockX + deltaX;
                const neighborY = blockY + deltaY;
                if (
                    neighborX >= 0 &&
                    neighborY >= 0 &&
                    neighborX < blocksWide &&
                    neighborY < blocksHigh &&
                    qualified[neighborY * blocksWide + neighborX] === 1
                ) {
                    return true;
                }
            }
        }
        return false;
    };

    const kinds = new Uint8Array(gridSize);
    for (let blockY = 0; blockY < blocksHigh; blockY += 1) {
        for (let blockX = 0; blockX < blocksWide; blockX += 1) {
            const block = blockY * blocksWide + blockX;
            if (protectedBlocks[block] === 1) {
                continue;
            }
            if (qualified[block] === 1) {
                kinds[block] = BLOCK_QUALIFIED;
            } else if (hasQualifiedNeighbor(blockX, blockY)) {
                // a block bordering an inverted region flips only its unambiguous
                // background pixels, so the background darkens seamlessly up to
                // photo and diagram edges without ever touching their content
                kinds[block] = BLOCK_BORDER;
            }
        }
    }

    return {
        analysisWidth: width,
        analysisHeight: height,
        blockSize,
        blocksWide,
        blocksHigh,
        kinds,
        content: findContent(frame),
        invertedBlocks,
        protection: protectedBlocks,
    };
};

/** Output edges of the analysis blocks: rounded, so every output pixel belongs to exactly one block. */
const blockEdges = (
    blocks: number,
    blockSize: number,
    analysisSize: number,
    outputSize: number,
) => {
    const edges = new Int32Array(blocks + 1);
    const scale = outputSize / analysisSize;
    for (let index = 0; index <= blocks; index += 1) {
        edges[index] = Math.min(
            outputSize,
            Math.round(Math.min(index * blockSize, analysisSize) * scale),
        );
    }
    return edges;
};

/**
 * Applies the decisions to a frame of the same picture at any resolution:
 * the per-pixel keying (background, neutral ink in qualified blocks, dark
 * ink at borders) is color-only, so it is the same rule at every scale.
 */
export interface ApplyOptions {
    /**
     * Make every pixel that is not inverted transparent, so an overlay shows
     * only its inversions and the live video everywhere else: photographs,
     * faces, and moving insets stay native, and only the inverted regions
     * depend on the overlay being current.
     */
    transparentUntouched?: boolean;
    /**
     * The frame is only part of the output: its top-left corner sits at
     * `origin` inside an output of `outputSize`. Used to redraw the blocks
     * under a small change without touching the rest of the canvas.
     */
    origin?: { x: number; y: number };
    outputSize?: { width: number; height: number };
}

export interface OutputRect {
    x: number;
    y: number;
    width: number;
    height: number;
}

/**
 * The output rectangle covering every block that touches an area given in
 * analysis pixels, grown by `marginBlocks` blocks on each side, on the same
 * rounded block edges the full output uses.
 */
export const outputRectForArea = (
    decisions: BlockDecisions,
    outputWidth: number,
    outputHeight: number,
    area: { x: number; y: number; width: number; height: number },
    marginBlocks = 1,
): OutputRect => {
    const { blockSize, blocksHigh, blocksWide } = decisions;
    const firstX = Math.max(0, Math.floor(area.x / blockSize) - marginBlocks);
    const firstY = Math.max(0, Math.floor(area.y / blockSize) - marginBlocks);
    const lastX = Math.min(blocksWide, Math.ceil((area.x + area.width) / blockSize) + marginBlocks);
    const lastY = Math.min(
        blocksHigh,
        Math.ceil((area.y + area.height) / blockSize) + marginBlocks,
    );
    const edgesX = blockEdges(blocksWide, blockSize, decisions.analysisWidth, outputWidth);
    const edgesY = blockEdges(blocksHigh, blockSize, decisions.analysisHeight, outputHeight);
    const x = edgesX[firstX] ?? 0;
    const y = edgesY[firstY] ?? 0;
    return {
        x,
        y,
        width: Math.max(0, (edgesX[lastX] ?? outputWidth) - x),
        height: Math.max(0, (edgesY[lastY] ?? outputHeight) - y),
    };
};

export const applyBlockDecisions = (
    frame: PixelFrame,
    decisions: BlockDecisions,
    intensity: number,
    { transparentUntouched = false, origin, outputSize }: ApplyOptions = {},
): void => {
    validateFrame(frame);
    const { data, height, width } = frame;
    const originX = origin?.x ?? 0;
    const originY = origin?.y ?? 0;
    const outputWidth = outputSize?.width ?? width;
    const outputHeight = outputSize?.height ?? height;
    const { blocksHigh, blocksWide, blockSize, content, kinds } = decisions;
    const edgesX = blockEdges(blocksWide, blockSize, decisions.analysisWidth, outputWidth);
    const edgesY = blockEdges(blocksHigh, blockSize, decisions.analysisHeight, outputHeight);
    // the picture inside the bars, in this frame's coordinates
    const scaleX = outputWidth / decisions.analysisWidth;
    const scaleY = outputHeight / decisions.analysisHeight;
    const contentLeft = Math.round(content.left * scaleX) - originX;
    const contentRight = Math.round(content.right * scaleX) - originX;
    const contentTop = Math.round(content.top * scaleY) - originY;
    const contentBottom = Math.round(content.bottom * scaleY) - originY;

    for (let blockY = 0; blockY < blocksHigh; blockY += 1) {
        // the block's rows inside this frame, in frame coordinates
        const startY = Math.max(0, (edgesY[blockY] ?? 0) - originY);
        const endY = Math.min(height, (edgesY[blockY + 1] ?? outputHeight) - originY);
        if (startY >= endY) {
            continue;
        }

        for (let blockX = 0; blockX < blocksWide; blockX += 1) {
            const startX = Math.max(0, (edgesX[blockX] ?? 0) - originX);
            const endX = Math.min(width, (edgesX[blockX + 1] ?? outputWidth) - originX);
            if (startX >= endX) {
                continue;
            }
            const kind = kinds[blockY * blocksWide + blockX];

            if (kind !== BLOCK_QUALIFIED && kind !== BLOCK_BORDER) {
                if (transparentUntouched) {
                    for (let y = startY; y < endY; y += 1) {
                        const rowEnd = (y * width + endX) * 4;
                        for (let alpha = (y * width + startX) * 4 + 3; alpha < rowEnd; alpha += 4) {
                            data[alpha] = 0;
                        }
                    }
                }
                continue;
            }
            const isBorder = kind === BLOCK_BORDER;

            for (let y = startY; y < endY; y += 1) {
                const inRows = y >= contentTop && y < contentBottom;
                let index = (y * width + startX) * 4;
                for (let x = startX; x < endX; x += 1, index += 4) {
                    if (!inRows || x < contentLeft || x >= contentRight) {
                        // a bar: left as it is
                        if (transparentUntouched) {
                            data[index + 3] = 0;
                        }
                        continue;
                    }
                    const red = data[index] ?? 0;
                    const green = data[index + 1] ?? 0;
                    const blue = data[index + 2] ?? 0;
                    let flip = true;
                    if (!isBackground(red, green, blue)) {
                        const chroma = Math.max(red, green, blue) - Math.min(red, green, blue);
                        if (chroma > NEUTRAL_INK_MAX_CHROMA) {
                            flip = false;
                        } else if (isBorder) {
                            const luminance = (2126 * red + 7152 * green + 722 * blue) / 10000;
                            flip = luminance <= DARK_INK_MAX_LUMINANCE;
                        }
                    }
                    if (flip) {
                        data[index] = (255 - red) * intensity;
                        data[index + 1] = (255 - green) * intensity;
                        data[index + 2] = (255 - blue) * intensity;
                    } else if (transparentUntouched) {
                        data[index + 3] = 0;
                    }
                }
            }
        }
    }
};

export const invertLightBlocks = (
    frame: PixelFrame,
    options: BlockInversionOptions,
    previousProtection?: Uint8Array,
): BlockInversionResult => {
    const decisions = analyzeBlocks(frame, options, previousProtection);
    applyBlockDecisions(frame, decisions, options.intensity);
    return { invertedBlocks: decisions.invertedBlocks, protection: decisions.protection };
};

export class FrameGate {
    private entering = 0;
    private exiting = 0;
    private lit = false;

    public get value(): boolean {
        return this.lit;
    }

    public reset(): void {
        this.entering = 0;
        this.exiting = 0;
        this.lit = false;
    }

    public update(qualifies: boolean, stable = false): boolean {
        if (qualifies) {
            this.entering += 1;
            this.exiting = 0;
            if (!this.lit && this.entering >= (stable ? 1 : 2)) {
                this.lit = true;
            }
        } else {
            this.entering = 0;
            this.exiting += 1;
            if (this.lit && this.exiting >= (stable ? 1 : 3)) {
                this.lit = false;
            }
        }

        return this.lit;
    }
}
