import { reportError } from '~common/utilities';
import {
    type ChannelRule,
    type DarkviewResponse,
    type DarkviewSettings,
    type DarkviewStatus,
    DEFAULT_SETTINGS,
    isDarkviewRequest,
    loadSettings,
    normalizeSettings,
    saveSettings,
    settingsFromChanges,
} from '~data';

import { resolveActivation } from './activation';
import {
    getWatchFlexy,
    isPageDataCurrent,
    pageKind,
    readChannelKey,
    readChannelName,
    videoIdFromUrl,
} from './page';
import { isEditableTarget, matchesShortcut } from './shortcut';
import { showToast } from './toast';

/** The part of the engine the page controller drives. */
export interface EngineControl {
    start(): DarkviewStatus;
    stop(): DarkviewStatus;
    toggle(): DarkviewStatus;
    getStatus(): DarkviewStatus;
    updateSettings(value: unknown): DarkviewStatus;
}

export interface ControllerOptions {
    document?: Document;
    toast?: (text: string) => void;
    load?: () => Promise<DarkviewSettings>;
    save?: (settings: DarkviewSettings) => Promise<DarkviewSettings>;
}

// the user's own toggles are remembered per video for this tab, never stored
const MAX_MANUAL_CHOICES = 100;

const onText = (status: DarkviewStatus, settings: DarkviewSettings, reason = ''): string => {
    const what =
        status.effect === 'fallback' || settings.mode === 'always'
            ? 'whole video'
            : 'content-aware';
    return `Darkview on · ${what}${reason ? ` (${reason})` : ''}`;
};

/**
 * Wires one page to the engine: the shortcut, the popup, stored settings,
 * and the activation rules (every video, per channel) across YouTube's
 * in-page navigation.
 */
export class DarkviewController {
    private readonly document: Document;
    private readonly toast: (text: string) => void;
    private readonly load: () => Promise<DarkviewSettings>;
    private readonly save: (settings: DarkviewSettings) => Promise<DarkviewSettings>;
    private settings: DarkviewSettings = normalizeSettings(DEFAULT_SETTINGS);
    private readonly manual = new Map<string, boolean>();
    private activatedByRule = false;
    private flexy: HTMLElement | null = null;
    private flexyObserver: MutationObserver | undefined;

    public constructor(
        private readonly engine: EngineControl,
        options: ControllerOptions = {},
    ) {
        this.document = options.document ?? document;
        this.toast = options.toast ?? ((text) => showToast(text, this.document));
        this.load = options.load ?? (() => loadSettings());
        this.save = options.save ?? ((settings) => saveSettings(settings));
    }

    /** Listeners first, so the shortcut and the popup work during a slow storage read. */
    public async start(): Promise<void> {
        this.document.addEventListener('keydown', this.handleKeyDown);
        this.document.addEventListener('yt-navigate-finish', this.handleNavigation);
        this.document.addEventListener('yt-page-data-updated', this.handleNavigation);
        chrome.storage.onChanged.addListener(this.handleStorageChange);
        chrome.runtime.onMessage.addListener(this.handleMessage);
        // not `once`: a bfcache-restored page can be activated again and must
        // still clean up on its next pagehide (stopping is idempotent)
        this.document.defaultView?.addEventListener('pagehide', this.handlePageHide);

        let settings: DarkviewSettings | undefined;
        try {
            settings = await this.load();
        } catch (error) {
            reportError('Could not load stored settings; using defaults', error);
        }
        this.applySettings(settings ?? normalizeSettings(undefined));
        this.watchFlexy();
        this.evaluate();
    }

    public getStatus(): DarkviewStatus {
        const status = this.engine.getStatus();
        const channel = this.currentChannel();
        return channel ? { ...status, channel } : status;
    }

    /** The user's own toggle: wins for this video, and is announced. */
    public toggle(): DarkviewStatus {
        const status = this.engine.toggle();
        this.activatedByRule = false;
        const videoId = this.videoId();
        if (videoId) {
            this.manual.delete(videoId);
            this.manual.set(videoId, status.active);
            while (this.manual.size > MAX_MANUAL_CHOICES) {
                const oldest = this.manual.keys().next().value;
                if (oldest === undefined) {
                    break;
                }
                this.manual.delete(oldest);
            }
        }
        this.toast(status.active ? onText(status, this.settings) : 'Darkview off');
        return status;
    }

    private videoId(): string | undefined {
        return videoIdFromUrl(this.document.defaultView?.location.href ?? '');
    }

    private currentChannel(): DarkviewStatus['channel'] {
        const href = this.document.defaultView?.location.href ?? '';
        const videoId = videoIdFromUrl(href);
        if (pageKind(href) !== 'watch' || !isPageDataCurrent(videoId, this.document)) {
            return undefined;
        }
        const key = readChannelKey(this.document);
        return key ? { key, name: readChannelName(this.document) } : undefined;
    }

    /**
     * Applies the rules to the video on screen. On a watch page this waits
     * until YouTube shows the new video's channel, so a rule never acts on
     * the previous video's channel.
     */
    private evaluate(): void {
        const href = this.document.defaultView?.location.href ?? '';
        const videoId = videoIdFromUrl(href);
        if (!videoId) {
            return;
        }
        const onWatchPage = pageKind(href) === 'watch';
        if (onWatchPage && !isPageDataCurrent(videoId, this.document)) {
            return;
        }

        const channel = onWatchPage ? this.currentChannel() : undefined;
        const channelRule: ChannelRule | undefined = channel
            ? this.settings.channelRules[channel.key]
            : undefined;
        const decision = resolveActivation({
            manual: this.manual.get(videoId),
            channelRule,
            autoActivate: this.settings.autoActivate,
            activatedByRule: this.activatedByRule,
        });

        const active = this.engine.getStatus().active;
        if (decision === 'on' && !active) {
            const status = this.engine.start();
            this.activatedByRule = true;
            this.toast(
                onText(
                    status,
                    this.settings,
                    channelRule === 'always' ? 'this channel' : 'every video',
                ),
            );
        } else if (decision === 'off' && active) {
            this.engine.stop();
            this.activatedByRule = false;
        }
    }

    private applySettings(settings: DarkviewSettings): void {
        this.settings = settings;
        this.engine.updateSettings(settings);
    }

    /** Re-applies the rules when YouTube's watch metadata switches to the new video. */
    private watchFlexy(): void {
        const flexy = getWatchFlexy(this.document);
        if (flexy === this.flexy) {
            return;
        }
        this.flexyObserver?.disconnect();
        this.flexy = flexy;
        const MutationObserverImplementation = this.document.defaultView?.MutationObserver;
        if (flexy && MutationObserverImplementation) {
            this.flexyObserver = new MutationObserverImplementation(() => this.evaluate());
            this.flexyObserver.observe(flexy, { attributes: true, attributeFilter: ['video-id'] });
        }
    }

    private readonly handleNavigation = (): void => {
        this.watchFlexy();
        this.evaluate();
    };

    private readonly handlePageHide = (): void => {
        this.engine.stop();
        this.activatedByRule = false;
    };

    private readonly handleKeyDown = (event: KeyboardEvent): void => {
        if (
            event.defaultPrevented ||
            !matchesShortcut(event, this.settings.shortcut) ||
            isEditableTarget(event.target)
        ) {
            return;
        }
        event.preventDefault();
        this.toggle();
    };

    private readonly handleStorageChange = (
        changes: Record<string, chrome.storage.StorageChange>,
        areaName: string,
    ): void => {
        const settings = settingsFromChanges(changes, areaName);
        if (settings) {
            this.applySettings(settings);
            this.evaluate();
        }
    };

    private readonly handleMessage = (
        message: unknown,
        _sender: chrome.runtime.MessageSender,
        sendResponse: (response: DarkviewResponse) => void,
    ): boolean => {
        if (!isDarkviewRequest(message)) {
            return false;
        }

        if (message.type === 'APPLY_CHANNEL_RULE') {
            const channelKey = message.channelKey.trim().toLowerCase();
            const channelRules = { ...this.settings.channelRules };
            // re-inserting keeps the newest rules when the list is capped
            delete channelRules[channelKey];
            if (message.rule) {
                channelRules[channelKey] = message.rule;
            }
            const next = normalizeSettings({ ...this.settings, channelRules });
            this.applySettings(next);
            this.evaluate();
            void this.save(next).catch((error: unknown) => {
                reportError('Could not save the channel rule', error);
            });
            sendResponse({ ok: true, status: this.getStatus() });
            return false;
        }

        const status = message.type === 'TOGGLE' ? this.toggle() : this.engine.getStatus();
        const channel = this.currentChannel();
        sendResponse({ ok: true, status: channel ? { ...status, channel } : status });
        return false;
    };
}
