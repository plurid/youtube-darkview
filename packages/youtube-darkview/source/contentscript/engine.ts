import type { DarkviewStatus } from '~data/messages';
import { type DarkviewSettings, DEFAULT_SETTINGS, normalizeSettings } from '~data/settings';

import {
    analyzeBlocks,
    applyBlockDecisions,
    BLOCK_SIZE,
    type BlockDecisions,
    type BlockInversionOptions,
    FrameGate,
    measureLightness,
    outputRectForArea,
    SENSITIVITY_PROFILES,
} from './blocks';
import {
    CHANGE_THRESHOLDS,
    changedBox,
    compareProbes,
    DIFF_PROBE_HEIGHT,
    DIFF_PROBE_WIDTH,
    drawnCellMask,
    isChanged,
    lumaOf,
    needsCheck,
    nextRenderAction,
    PARTIAL_MAX_SHARE,
    REFRESH_MS,
    type RenderGeometry,
    type RenderTier,
    renderGeometry,
    type Size,
} from './geometry';
import { videoIdFromUrl } from './page';

const FILTER_ATTRIBUTE = 'data-youtube-darkview';
const FILTER_INTENSITY_PROPERTY = '--youtube-darkview-intensity';
const FILTER_STYLE_ID = 'youtube-darkview-filter-style';
const MAX_RENDER_FAILURES = 3;
const OVERLAY_ID = 'youtube-darkview-overlay';
// 1000 ms / 30 frames ≈ 33 ms per frame, matching the original overlay cadence
const RENDER_INTERVAL_MS = 33;
// frame callbacks arrive for every presented frame (60 per second and more);
// renders keep at least this gap, and at least three times their own cost
const MIN_FRAME_GAP_MS = 25;
const FRAME_COST_FACTOR = 3;
// while the overlay is hidden (a dark scene, an ad) each frame costs a gate
// probe readback; checking about 15 times a second still lights the gate
// within ~130 ms of a light slide appearing
const HIDDEN_FRAME_GAP_MS = 66;
const VIDEO_REBIND_DELAY_MS = 100;

type VideoWithFrameCallback = HTMLVideoElement & {
    cancelVideoFrameCallback?: (identifier: number) => void;
    requestVideoFrameCallback?: (callback: (now: number) => void) => number;
};

export interface GateSource {
    litAt(time: number, gateRatio: number): boolean | undefined;
}

export interface OverlayOptions extends BlockInversionOptions {
    gateRatio: number;
    timeline?: GateSource;
}

/** `frame`: the playback loop; anything else (seek, pause, resize, settings) must render. */
export type RenderReason = 'frame' | 'event';
/** `hidden`: nothing to show (unlit, or no readable box); never a failure. */
export type RenderResult = 'rendered' | 'skipped' | 'hidden';

export interface OverlayRenderer {
    attach(video: HTMLVideoElement): void;
    render(
        video: HTMLVideoElement,
        options: OverlayOptions,
        gate: FrameGate,
        reason?: RenderReason,
    ): RenderResult | undefined;
    /** the next render must not reuse the canvas; `newPicture` also forgets per-video state */
    invalidate(newPicture?: boolean): void;
    detach(): void;
}

export type CanvasRole = 'display' | 'work' | 'probe' | 'diff';

export interface DarkviewEngineOptions {
    document?: Document;
    overlayFactory?: (document: Document) => OverlayRenderer;
    timelineFactory?: (videoId: string) => Promise<GateSource | undefined>;
}

// the gate decision needs only statistics, so unlit frames are answered from
// a small probe instead of a full-resolution readback (~57 KB vs 4-33 MB)
const PROBE_MAX_WIDTH = 160;
const PROBE_MAX_HEIGHT = 90;
const PROBE_MEASURE_STRIDE = 2;
// render statistics for the live checks, written at most this often
const STATS_INTERVAL_MS = 1_000;

interface Context2D {
    drawImage: CanvasRenderingContext2D['drawImage'];
    getImageData: CanvasRenderingContext2D['getImageData'];
    putImageData: CanvasRenderingContext2D['putImageData'];
    imageSmoothingQuality?: ImageSmoothingQuality;
}

export interface CanvasOverlayOptions {
    createCanvas?: (role: CanvasRole) => HTMLCanvasElement;
    now?: () => number;
}

const contextOf = (canvas: HTMLCanvasElement): Context2D => {
    const context = canvas.getContext('2d', { willReadFrequently: true });
    if (!context) {
        throw new Error('The browser did not provide a 2D canvas context');
    }
    return context;
};

const resize = (canvas: HTMLCanvasElement, width: number, height: number): void => {
    if (canvas.width !== width) {
        canvas.width = width;
    }
    if (canvas.height !== height) {
        canvas.height = height;
    }
};

/** A size no larger than the bounds, keeping the aspect of the source size. */
const fitWithin = (size: Size, maxWidth: number, maxHeight: number): Size => {
    const scale = Math.min(1, maxWidth / size.width, maxHeight / size.height);
    return {
        width: Math.max(1, Math.round(size.width * scale)),
        height: Math.max(1, Math.round(size.height * scale)),
    };
};

/**
 * Draws the video into a canvas over it and inverts the light regions.
 * Analysis runs at the player's CSS size, the resolution its thresholds were
 * calibrated at; the output is written at that size while the picture moves
 * and once more at up to device resolution when it settles, so still slides
 * are sharp on high-density screens. Frames that equal the last rendered one
 * are skipped entirely: the canvas keeps showing its render.
 */
export class CanvasBlockOverlay implements OverlayRenderer {
    private readonly canvas: HTMLCanvasElement;
    private readonly context: Context2D;
    private readonly workCanvas: HTMLCanvasElement;
    private readonly workContext: Context2D;
    private readonly probeCanvas: HTMLCanvasElement;
    private readonly probeContext: Context2D;
    private readonly diffCanvas: HTMLCanvasElement;
    private readonly diffContext: Context2D;
    private readonly now: () => number;

    private lastLayout = '';
    private lastProtection: Uint8Array | undefined;
    private lastTimeline: GateSource | undefined;
    // the canvas shows a render of renderKey that may be reused
    private current = false;
    private renderKey = '';
    private tier: RenderTier = 'base';
    private lastRenderAt = Number.NEGATIVE_INFINITY;
    // the last render that analyzed the whole picture; partial updates reuse its decisions
    private lastFullRenderAt = Number.NEGATIVE_INFINITY;
    private lastDecisions: BlockDecisions | undefined;
    private lastChangeAt = Number.NEGATIVE_INFINITY;
    private lastCheckAt = Number.NEGATIVE_INFINITY;
    private baseline: Uint8Array | undefined;
    // where the canvas draws: only there must it stay current
    private baselineMask: Uint8Array | undefined;
    private probeLuma: Uint8Array | undefined;
    private refineFailedFor = '';
    // published for the live checks: renders per tier, skips, hides, frames that
    // read probes, gate probes, the average render cost, and all time spent here
    private readonly stats = {
        base: 0,
        refined: 0,
        partial: 0,
        skipped: 0,
        hidden: 0,
        checks: 0,
        gateProbes: 0,
        ms: 0,
        busyMs: 0,
    };
    private statsWrittenAt = Number.NEGATIVE_INFINITY;

    public constructor(
        private readonly document: Document,
        options: CanvasOverlayOptions = {},
    ) {
        const create = options.createCanvas ?? (() => document.createElement('canvas'));
        this.now = options.now ?? (() => performance.now());
        this.canvas = create('display');
        this.context = contextOf(this.canvas);
        this.workCanvas = create('work');
        this.workContext = contextOf(this.workCanvas);
        this.probeCanvas = create('probe');
        this.probeContext = contextOf(this.probeCanvas);
        this.diffCanvas = create('diff');
        this.diffContext = contextOf(this.diffCanvas);
        // a fair average of each cell, so a caret or a pointer still moves it
        this.diffContext.imageSmoothingQuality = 'medium';

        this.canvas.id = OVERLAY_ID;
        const style = this.canvas.style;
        style.position = 'absolute';
        style.left = '0';
        style.top = '0';
        style.margin = '0';
        style.pointerEvents = 'none';
        style.zIndex = '58';
        style.visibility = 'hidden';
    }

    public attach(video: HTMLVideoElement): void {
        const container = video.parentElement;
        if (!container) {
            throw new Error('The video has no parent element to hold the overlay');
        }
        container.append(this.canvas);
        this.lastLayout = '';
        this.current = false;
    }

    public invalidate(newPicture = false): void {
        this.current = false;
        if (newPicture) {
            // a new video: no photo mask, no comparison frame, and its first render is cheap
            this.lastProtection = undefined;
            this.lastDecisions = undefined;
            this.baseline = undefined;
            this.baselineMask = undefined;
            this.tier = 'base';
            this.lastChangeAt = Number.NEGATIVE_INFINITY;
            this.refineFailedFor = '';
        }
    }

    public render(
        video: HTMLVideoElement,
        options: OverlayOptions,
        gate: FrameGate,
        reason: RenderReason = 'event',
    ): RenderResult {
        const started = this.now();
        try {
            return this.renderFrame(video, options, gate, reason);
        } catch (error) {
            // a failed draw may have cleared the canvas: never show it half-made
            this.canvas.style.visibility = 'hidden';
            this.current = false;
            throw error;
        } finally {
            this.stats.busyMs = Math.round(this.stats.busyMs + this.now() - started);
        }
    }

    private renderFrame(
        video: HTMLVideoElement,
        options: OverlayOptions,
        gate: FrameGate,
        reason: RenderReason,
    ): RenderResult {
        // YouTube can rebuild the player around the same video element,
        // silently disconnecting the overlay; heal before rendering into it
        if (!this.canvas.isConnected) {
            this.attach(video);
        }

        // a settled picture is checked only every few frames: no probes at all in between
        const checkAt = this.now();
        if (
            reason === 'frame' &&
            !needsCheck({
                now: checkAt,
                forced: false,
                current: this.current,
                lastChangeAt: this.lastChangeAt,
                lastCheckAt: this.lastCheckAt,
            })
        ) {
            this.stats.skipped += 1;
            return 'skipped';
        }
        this.lastCheckAt = checkAt;
        this.stats.checks += 1;

        // a pre-analyzed timeline decides instantly and lets unlit frames
        // skip every drawing cost; uncovered times fall through to the gate,
        // which is kept in step so leaving coverage resumes from fresh state
        const timelineLit = options.timeline?.litAt(video.currentTime, options.gateRatio);
        if (timelineLit !== undefined) {
            gate.update(timelineLit, true);
        }
        if (timelineLit === false) {
            return this.hide();
        }

        const geometry = this.geometryOf(video);
        if (!geometry) {
            // nothing to draw into (hidden player, a transition): not a failure
            return this.hide();
        }

        // already dark frames never cross the gate: the overlay stays hidden,
        // the pristine video shows through, and only the probe was paid for
        const lit =
            timelineLit ??
            gate.update(this.probeRatio(video, geometry) >= options.gateRatio, video.paused);
        if (!lit) {
            return this.hide();
        }

        const key = `${geometry.key}|${options.blockFraction}:${options.blockSize}:${options.intensity}`;
        if (key !== this.renderKey || options.timeline !== this.lastTimeline) {
            // new geometry, settings, or decision source (an ad starting or ending)
            this.current = false;
        }

        const luma = this.diffLuma(video, geometry);
        const changed = this.baseline
            ? isChanged(compareProbes(this.baseline, luma, this.baselineMask))
            : undefined;
        const refinable = geometry.refinable && this.refineFailedFor !== geometry.key;
        const now = this.now();

        // a small change (a pointer, a caret) is redrawn in place at the current
        // sharpness from the last analysis: no full readback, no drop in sharpness
        if (
            reason === 'frame' &&
            changed === true &&
            this.current &&
            this.baseline &&
            now - this.lastFullRenderAt < REFRESH_MS &&
            this.updateInPlace(video, geometry, options, luma, now)
        ) {
            return 'rendered';
        }

        const action = nextRenderAction({
            now,
            forced: reason !== 'frame',
            current: this.current,
            changed,
            paused: video.paused,
            refinable,
            tier: this.tier,
            lastRenderAt: this.lastFullRenderAt,
            lastChangeAt: this.lastChangeAt,
        });
        // a picture with nothing to compare against counts as just changed
        if (changed !== false) {
            this.lastChangeAt = now;
        }

        if (action === 'skip') {
            this.stats.skipped += 1;
            this.writeStats(now);
            return 'skipped';
        }

        let tier: RenderTier = action === 'refined' ? 'refined' : 'base';
        let decisions: BlockDecisions | undefined;
        if (tier === 'refined') {
            try {
                decisions = this.draw(video, geometry, options, 'refined');
            } catch {
                // a sharp render this browser cannot afford stays off for this geometry
                this.refineFailedFor = geometry.key;
                tier = 'base';
            }
        }
        if (tier === 'base' || !decisions) {
            decisions = this.draw(video, geometry, options, 'base');
        }
        const probeSize = fitWithin(geometry.base, DIFF_PROBE_WIDTH, DIFF_PROBE_HEIGHT);
        this.baselineMask = drawnCellMask(decisions, probeSize.width, probeSize.height);
        this.lastDecisions = decisions;

        // the comparison frame is always the one on screen; swap buffers
        const previous = this.baseline;
        this.baseline = luma;
        this.probeLuma = previous;
        this.current = true;
        this.renderKey = key;
        this.lastTimeline = options.timeline;
        this.tier = tier;
        const finished = this.now();
        this.lastRenderAt = finished;
        this.lastFullRenderAt = finished;
        this.stats[tier] += 1;
        this.stats.ms = Math.round((this.stats.ms * 0.8 + (finished - now) * 0.2) * 10) / 10;
        this.writeStats(finished);
        return 'rendered';
    }

    /**
     * Redraws only the blocks under a small change, reusing the last full
     * analysis; false when the change is too large (or spread out) for that.
     */
    private updateInPlace(
        video: HTMLVideoElement,
        geometry: RenderGeometry,
        options: OverlayOptions,
        luma: Uint8Array,
        now: number,
    ): boolean {
        const decisions = this.lastDecisions;
        const baseline = this.baseline;
        if (!decisions || !baseline) {
            return false;
        }
        const probe = fitWithin(geometry.base, DIFF_PROBE_WIDTH, DIFF_PROBE_HEIGHT);
        const box = changedBox(
            baseline,
            luma,
            this.baselineMask,
            probe.width,
            probe.height,
            CHANGE_THRESHOLDS.maxDelta,
        );
        if (!box || box.width * box.height > PARTIAL_MAX_SHARE * probe.width * probe.height) {
            return false;
        }

        const { base, source } = geometry;
        const output = this.tier === 'refined' ? geometry.target : base;
        const rect = outputRectForArea(decisions, output.width, output.height, {
            x: (box.x * base.width) / probe.width,
            y: (box.y * base.height) / probe.height,
            width: (box.width * base.width) / probe.width,
            height: (box.height * base.height) / probe.height,
        });
        if (rect.width < 1 || rect.height < 1) {
            return false;
        }

        this.context.drawImage(
            video,
            source.x + (rect.x * source.width) / output.width,
            source.y + (rect.y * source.height) / output.height,
            (rect.width * source.width) / output.width,
            (rect.height * source.height) / output.height,
            rect.x,
            rect.y,
            rect.width,
            rect.height,
        );
        const frame = this.context.getImageData(rect.x, rect.y, rect.width, rect.height);
        applyBlockDecisions(frame, decisions, options.intensity, {
            transparentUntouched: true,
            origin: rect,
            outputSize: output,
        });
        this.context.putImageData(frame, rect.x, rect.y);

        // only the redrawn cells are current now; drift elsewhere still counts
        for (let y = box.y; y < box.y + box.height; y += 1) {
            for (let x = box.x; x < box.x + box.width; x += 1) {
                const index = y * probe.width + x;
                baseline[index] = luma[index] ?? 0;
            }
        }
        this.probeLuma = luma;
        this.lastChangeAt = now;
        this.lastRenderAt = this.now();
        this.stats.partial += 1;
        this.writeStats(this.lastRenderAt);
        return true;
    }

    private geometryOf(video: HTMLVideoElement): RenderGeometry | undefined {
        // layout sizes ignore transforms; the bounding box is the fallback
        const rect = video.getBoundingClientRect();
        const boxWidth = video.offsetWidth || rect.width;
        const boxHeight = video.offsetHeight || rect.height;
        const view = this.document.defaultView;
        return renderGeometry({
            boxWidth,
            boxHeight,
            sourceWidth: video.videoWidth,
            sourceHeight: video.videoHeight,
            devicePixelRatio: view?.devicePixelRatio ?? 1,
            objectFit: view?.getComputedStyle(video).objectFit || 'fill',
        });
    }

    private draw(
        video: HTMLVideoElement,
        geometry: RenderGeometry,
        options: OverlayOptions,
        tier: RenderTier,
    ): BlockDecisions {
        const { base, source } = geometry;
        const output = tier === 'refined' ? geometry.target : base;
        this.place(video, geometry);
        resize(this.canvas, output.width, output.height);
        this.context.drawImage(
            video,
            source.x,
            source.y,
            source.width,
            source.height,
            0,
            0,
            output.width,
            output.height,
        );
        const frame = this.context.getImageData(0, 0, output.width, output.height);

        // the decisions always come from the calibrated CSS-size picture
        let analysis = frame;
        if (tier === 'refined') {
            resize(this.workCanvas, base.width, base.height);
            this.workContext.drawImage(
                video,
                source.x,
                source.y,
                source.width,
                source.height,
                0,
                0,
                base.width,
                base.height,
            );
            analysis = this.workContext.getImageData(0, 0, base.width, base.height);
        }

        const decisions = analyzeBlocks(analysis, options, this.lastProtection);
        this.lastProtection = decisions.protection;
        // only inverted pixels are drawn; the live video shows everywhere else
        applyBlockDecisions(frame, decisions, options.intensity, { transparentUntouched: true });
        this.context.putImageData(frame, 0, 0);
        this.canvas.style.visibility = 'visible';
        return decisions;
    }

    /** Lays the canvas over the visible picture, in CSS pixels. */
    private place(video: HTMLVideoElement, geometry: RenderGeometry): void {
        const container = this.canvas.parentElement;
        let left = video.offsetLeft;
        let top = video.offsetTop;
        if (container && video.offsetParent !== container) {
            const videoRect = video.getBoundingClientRect();
            const containerRect = container.getBoundingClientRect();
            left = videoRect.left - containerRect.left - container.clientLeft;
            top = videoRect.top - containerRect.top - container.clientTop;
        }

        const { destination } = geometry;
        const layout = [
            left + destination.x,
            top + destination.y,
            destination.width,
            destination.height,
        ].join(':');
        if (layout === this.lastLayout) {
            return;
        }
        this.lastLayout = layout;
        const style = this.canvas.style;
        style.left = `${left + destination.x}px`;
        style.top = `${top + destination.y}px`;
        style.width = `${destination.width}px`;
        style.height = `${destination.height}px`;
    }

    private hide(): RenderResult {
        this.canvas.style.visibility = 'hidden';
        this.current = false;
        this.stats.hidden += 1;
        return 'hidden';
    }

    private probeRatio(video: HTMLVideoElement, geometry: RenderGeometry): number {
        this.stats.gateProbes += 1;
        const { source } = geometry;
        const size = fitWithin(geometry.base, PROBE_MAX_WIDTH, PROBE_MAX_HEIGHT);
        resize(this.probeCanvas, size.width, size.height);
        this.probeContext.drawImage(
            video,
            source.x,
            source.y,
            source.width,
            source.height,
            0,
            0,
            size.width,
            size.height,
        );
        return measureLightness(
            this.probeContext.getImageData(0, 0, size.width, size.height),
            PROBE_MEASURE_STRIDE,
        );
    }

    private diffLuma(video: HTMLVideoElement, geometry: RenderGeometry): Uint8Array {
        const { source } = geometry;
        const size = fitWithin(geometry.base, DIFF_PROBE_WIDTH, DIFF_PROBE_HEIGHT);
        resize(this.diffCanvas, size.width, size.height);
        this.diffContext.drawImage(
            video,
            source.x,
            source.y,
            source.width,
            source.height,
            0,
            0,
            size.width,
            size.height,
        );
        const luma = lumaOf(
            this.diffContext.getImageData(0, 0, size.width, size.height).data,
            this.probeLuma,
        );
        this.probeLuma = undefined;
        return luma;
    }

    private writeStats(now: number): void {
        if (now - this.statsWrittenAt < STATS_INTERVAL_MS) {
            return;
        }
        this.statsWrittenAt = now;
        this.canvas.dataset.darkviewStats = JSON.stringify({ ...this.stats, tier: this.tier });
    }

    public detach(): void {
        this.canvas.remove();
        // never carry a stale frame or protection mask to the next video
        this.canvas.style.visibility = 'hidden';
        this.invalidate(true);
        this.lastLayout = '';
    }
}

export class DarkviewEngine {
    private active = false;
    private readonly document: Document;
    private effect: DarkviewStatus['effect'] = 'off';
    private frameCallbackIdentifier: number | undefined;
    private readonly gate = new FrameGate();
    private generation = 0;
    private mutationObserver: MutationObserver | undefined;
    private overlay: OverlayRenderer | undefined;
    private overlayAttached = false;
    private readonly overlayFactory: (document: Document) => OverlayRenderer;
    private rebindTimerIdentifier: number | undefined;
    private renderFailures = 0;
    private lastFrameRenderAt = Number.NEGATIVE_INFINITY;
    private lastFrameResult: RenderResult | undefined;
    private renderCost = 0;
    private resizeObserver: ResizeObserver | undefined;
    private settings: DarkviewSettings = { ...DEFAULT_SETTINGS };
    private timeline: GateSource | undefined;
    private readonly timelineFactory:
        | ((videoId: string) => Promise<GateSource | undefined>)
        | undefined;
    private timelineVideoId: string | undefined;
    private timerIdentifier: number | undefined;
    private video: HTMLVideoElement | undefined;

    public constructor(options: DarkviewEngineOptions = {}) {
        this.document = options.document ?? document;
        this.overlayFactory =
            options.overlayFactory ?? ((target: Document) => new CanvasBlockOverlay(target));
        this.timelineFactory = options.timelineFactory;
    }

    public getStatus(): DarkviewStatus {
        return { active: this.active, effect: this.effect };
    }

    public start(): DarkviewStatus {
        if (this.active) {
            return this.getStatus();
        }

        this.active = true;
        this.effect = 'monitoring';
        this.observeVideoChanges();
        this.bindBestVideo();
        return this.getStatus();
    }

    public stop(): DarkviewStatus {
        if (!this.active) {
            return this.getStatus();
        }

        this.active = false;
        this.generation += 1;
        this.cancelScheduledWork();
        this.mutationObserver?.disconnect();
        this.mutationObserver = undefined;
        this.detachVideo();
        this.removeFilterStyle();
        this.effect = 'off';
        return this.getStatus();
    }

    public toggle(): DarkviewStatus {
        return this.active ? this.stop() : this.start();
    }

    public updateSettings(value: unknown): DarkviewStatus {
        const previousMode = this.settings.mode;
        this.settings = normalizeSettings(value);
        this.renderFailures = 0;

        if (!this.active || !this.video) {
            return this.getStatus();
        }

        if (this.settings.mode !== previousMode || this.effect === 'fallback') {
            this.configureVideo();
            return this.getStatus();
        }

        if (this.settings.mode === 'always') {
            this.applyFilter('applied');
            return this.getStatus();
        }

        // the overlay reads the new options on the next frame; repaint paused frames now
        this.ensureTimeline();
        this.overlay?.invalidate();
        this.renderOnce();
        return this.getStatus();
    }

    private readonly handleDocumentVisibility = (): void => {
        if (!this.active || !this.video || this.settings.mode !== 'adaptive') {
            return;
        }

        if (this.document.hidden) {
            this.cancelRendering();
        } else {
            // the picture may have moved on while hidden
            this.overlay?.invalidate();
            this.renderOnce();
            this.scheduleNextRender();
        }
    };

    private readonly handleVideoAvailable = (): void => {
        if (!this.active || !this.video) {
            return;
        }
        this.configureVideo();
    };

    private readonly handleVideoPauseOrSeek = (): void => {
        if (!this.active || this.settings.mode !== 'adaptive') {
            return;
        }
        this.cancelRendering();
        this.overlay?.invalidate();
        this.renderOnce();
        // a seek during playback fires 'seeked' without 'play', so the loop must resume here;
        // the timer branch of scheduleNextRender refuses paused videos
        this.scheduleNextRender();
    };

    private readonly handleVideoPlay = (): void => {
        if (!this.active || this.settings.mode !== 'adaptive') {
            return;
        }
        this.renderOnce();
        this.scheduleNextRender();
    };

    private observeVideoChanges(): void {
        const window = this.document.defaultView;
        if (!window || this.mutationObserver) {
            return;
        }

        this.document.addEventListener('visibilitychange', this.handleDocumentVisibility);
        this.mutationObserver = new window.MutationObserver(() => {
            if (this.rebindTimerIdentifier !== undefined) {
                window.clearTimeout(this.rebindTimerIdentifier);
            }
            this.rebindTimerIdentifier = window.setTimeout(() => {
                this.rebindTimerIdentifier = undefined;
                this.bindBestVideo();
            }, VIDEO_REBIND_DELAY_MS);
        });
        this.mutationObserver.observe(this.document.body, { childList: true, subtree: true });
    }

    private bindBestVideo(): void {
        const candidate = this.findBestVideo();
        if (candidate === this.video) {
            return;
        }

        this.detachVideo();
        this.video = candidate;
        this.renderFailures = 0;
        if (!candidate) {
            this.effect = 'monitoring';
            return;
        }

        candidate.addEventListener('emptied', this.handleVideoAvailable);
        candidate.addEventListener('loadeddata', this.handleVideoAvailable);
        candidate.addEventListener('pause', this.handleVideoPauseOrSeek);
        candidate.addEventListener('play', this.handleVideoPlay);
        candidate.addEventListener('seeked', this.handleVideoPauseOrSeek);
        const ResizeObserverImplementation = this.document.defaultView?.ResizeObserver;
        if (ResizeObserverImplementation) {
            // paused videos get no frame callbacks, so geometry changes
            // (theater mode, fullscreen, window resize) need their own trigger
            this.resizeObserver = new ResizeObserverImplementation(() => {
                this.overlay?.invalidate();
                this.renderOnce();
            });
            this.resizeObserver.observe(candidate);
        }
        this.configureVideo();
    }

    private findBestVideo(): HTMLVideoElement | undefined {
        let bestVideo: HTMLVideoElement | undefined;
        let bestArea = 0;

        for (const video of this.document.querySelectorAll('video')) {
            const dimensions = video.getBoundingClientRect();
            const area = dimensions.width * dimensions.height;
            if (video.isConnected && area > bestArea) {
                bestVideo = video;
                bestArea = area;
            }
        }

        return bestVideo;
    }

    private configureVideo(): void {
        this.cancelRendering();
        this.renderFailures = 0;

        if (!this.video) {
            this.detachOverlay();
            this.effect = 'monitoring';
            return;
        }

        if (this.settings.mode === 'always') {
            this.detachOverlay();
            this.applyFilter('applied');
            return;
        }

        this.removeFilter(this.video);
        if (!this.attachOverlay(this.video)) {
            this.applyFilter('fallback');
            return;
        }

        this.gate.reset();
        // a new source: no photo mask, comparison frame, or tier carried over
        this.overlay?.invalidate(true);
        this.ensureTimeline();
        this.effect = 'applied';
        this.renderOnce();
        this.scheduleNextRender();
    }

    private ensureTimeline(): void {
        const factory = this.timelineFactory;
        const href = this.document.defaultView?.location.href;
        if (!factory || !href) {
            return;
        }

        // pre-analysis is the user's choice; off means the live gate decides alone
        const videoId = this.settings.preanalysis ? videoIdFromUrl(href) : undefined;
        if (!videoId) {
            this.timeline = undefined;
            this.timelineVideoId = undefined;
            return;
        }
        if (videoId === this.timelineVideoId) {
            return;
        }

        this.timelineVideoId = videoId;
        this.timeline = undefined;
        const generation = this.generation;
        void factory(videoId)
            .then((timeline) => {
                if (generation !== this.generation || this.timelineVideoId !== videoId) {
                    // a discarded fetch must not mark the video as done, or a
                    // later activation could never get its timeline
                    if (this.timelineVideoId === videoId) {
                        this.timelineVideoId = undefined;
                    }
                    return;
                }
                this.timeline = timeline;
                // repaint the current (possibly paused) frame with the new knowledge
                this.overlay?.invalidate();
                this.renderOnce();
            })
            .catch(() => {
                if (this.timelineVideoId === videoId) {
                    this.timelineVideoId = undefined;
                }
            });
    }

    private isAdShowing(): boolean {
        // during in-player ads the URL still names the content video, so the
        // pre-analyzed timeline must not decide for ad frames
        return Boolean(
            this.video?.closest('.html5-video-player')?.classList.contains('ad-showing'),
        );
    }

    private attachOverlay(video: HTMLVideoElement): boolean {
        try {
            this.overlay ??= this.overlayFactory(this.document);
            if (!this.overlayAttached) {
                this.overlay.attach(video);
                this.overlayAttached = true;
            }
            return true;
        } catch {
            return false;
        }
    }

    private detachOverlay(): void {
        if (this.overlayAttached) {
            this.overlay?.detach();
            this.overlayAttached = false;
        }
    }

    private overlayOptions(): OverlayOptions {
        return {
            blockSize: BLOCK_SIZE,
            intensity: this.settings.intensity,
            ...SENSITIVITY_PROFILES[this.settings.sensitivity],
            ...(this.timeline && !this.isAdShowing() ? { timeline: this.timeline } : {}),
        };
    }

    private renderOnce(reason: RenderReason = 'event'): RenderResult | undefined {
        const video = this.video;
        if (
            !this.active ||
            !video ||
            this.settings.mode !== 'adaptive' ||
            this.effect !== 'applied' ||
            video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA
        ) {
            return undefined;
        }

        try {
            const result = this.overlay?.render(video, this.overlayOptions(), this.gate, reason);
            // only a completed render proves the renderer works; skipping or
            // having nothing to show neither proves nor disproves it
            if (result === undefined || result === 'rendered') {
                this.renderFailures = 0;
            }
            return result;
        } catch {
            this.renderFailures += 1;
            if (this.renderFailures >= MAX_RENDER_FAILURES) {
                this.cancelRendering();
                this.detachOverlay();
                this.applyFilter('fallback');
            }
            return undefined;
        }
    }

    /** One playback frame: rate-capped, measured, and allowed to skip. */
    private renderFrame(frameTime: number): void {
        const now = Number.isFinite(frameTime) ? frameTime : performance.now();
        const gap =
            this.lastFrameResult === 'hidden'
                ? HIDDEN_FRAME_GAP_MS
                : Math.max(MIN_FRAME_GAP_MS, FRAME_COST_FACTOR * this.renderCost);
        if (now - this.lastFrameRenderAt < gap) {
            return;
        }

        const started = performance.now();
        const result = this.renderOnce('frame');
        // a skip costs nothing worth pacing; renders and hidden checks (a probe) do
        if (result === 'rendered' || result === 'hidden') {
            this.lastFrameRenderAt = now;
            this.lastFrameResult = result;
        }
        if (result === 'rendered') {
            this.renderCost = this.renderCost * 0.8 + (performance.now() - started) * 0.2;
        }
    }

    private scheduleNextRender(): void {
        const window = this.document.defaultView;
        const video = this.video as VideoWithFrameCallback | undefined;
        if (
            !window ||
            !this.active ||
            !video ||
            this.settings.mode !== 'adaptive' ||
            this.effect !== 'applied' ||
            this.document.hidden ||
            this.timerIdentifier !== undefined ||
            this.frameCallbackIdentifier !== undefined
        ) {
            return;
        }

        const generation = this.generation;
        const renderAndContinue = (now: number): void => {
            if (generation !== this.generation || !this.active) {
                return;
            }
            this.renderFrame(now);
            // the loop re-arms whether or not this frame rendered
            this.scheduleNextRender();
        };

        if (typeof video.requestVideoFrameCallback === 'function') {
            // fires once per presented frame and stays silent while paused or hidden
            this.frameCallbackIdentifier = video.requestVideoFrameCallback((now) => {
                this.frameCallbackIdentifier = undefined;
                renderAndContinue(now);
            });
            return;
        }

        if (video.paused) {
            return;
        }
        this.timerIdentifier = window.setTimeout(() => {
            this.timerIdentifier = undefined;
            renderAndContinue(performance.now());
        }, RENDER_INTERVAL_MS);
    }

    private cancelRendering(): void {
        const window = this.document.defaultView;
        const video = this.video as VideoWithFrameCallback | undefined;
        if (window && this.timerIdentifier !== undefined) {
            window.clearTimeout(this.timerIdentifier);
        }
        if (
            video &&
            this.frameCallbackIdentifier !== undefined &&
            typeof video.cancelVideoFrameCallback === 'function'
        ) {
            video.cancelVideoFrameCallback(this.frameCallbackIdentifier);
        }
        this.timerIdentifier = undefined;
        this.frameCallbackIdentifier = undefined;
    }

    private cancelScheduledWork(): void {
        const window = this.document.defaultView;
        this.cancelRendering();
        if (window && this.rebindTimerIdentifier !== undefined) {
            window.clearTimeout(this.rebindTimerIdentifier);
        }
        this.rebindTimerIdentifier = undefined;
        this.document.removeEventListener('visibilitychange', this.handleDocumentVisibility);
    }

    private detachVideo(): void {
        this.cancelRendering();
        this.detachOverlay();
        this.resizeObserver?.disconnect();
        this.resizeObserver = undefined;
        if (!this.video) {
            return;
        }

        this.video.removeEventListener('emptied', this.handleVideoAvailable);
        this.video.removeEventListener('loadeddata', this.handleVideoAvailable);
        this.video.removeEventListener('pause', this.handleVideoPauseOrSeek);
        this.video.removeEventListener('play', this.handleVideoPlay);
        this.video.removeEventListener('seeked', this.handleVideoPauseOrSeek);
        this.removeFilter(this.video);
        this.video = undefined;
    }

    private applyFilter(effect: 'applied' | 'fallback'): void {
        if (!this.video) {
            return;
        }

        this.ensureFilterStyle();
        this.video.setAttribute(FILTER_ATTRIBUTE, 'active');
        this.video.style.setProperty(FILTER_INTENSITY_PROPERTY, String(this.settings.intensity));
        this.effect = effect;
    }

    private removeFilter(video: HTMLVideoElement): void {
        video.removeAttribute(FILTER_ATTRIBUTE);
        video.style.removeProperty(FILTER_INTENSITY_PROPERTY);
    }

    private ensureFilterStyle(): void {
        if (this.document.getElementById(FILTER_STYLE_ID)) {
            return;
        }

        const style = this.document.createElement('style');
        style.id = FILTER_STYLE_ID;
        style.textContent = `
            video[${FILTER_ATTRIBUTE}="active"] {
                filter: invert(1) hue-rotate(180deg)
                    brightness(var(${FILTER_INTENSITY_PROPERTY}, 0.9))
                    contrast(0.92) saturate(0.9) !important;
            }
        `;
        this.document.head.append(style);
    }

    private removeFilterStyle(): void {
        this.document.getElementById(FILTER_STYLE_ID)?.remove();
    }
}
