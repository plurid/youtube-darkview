export const SETTINGS_STORAGE_KEY = 'youtubeDarkviewOptions';

export type DarkviewMode = 'adaptive' | 'always';
export type DarkviewSensitivity = 'low' | 'balanced' | 'high';
/**
 * Alt+D is also Chrome's "focus address bar" on Windows and Linux; users who
 * rely on that pick Alt+Shift+D, or turn the shortcut off.
 */
export type DarkviewShortcut = 'alt-d' | 'alt-shift-d' | 'off';
export type ChannelRule = 'always' | 'never';

export interface DarkviewSettings {
    version: 2;
    mode: DarkviewMode;
    sensitivity: DarkviewSensitivity;
    intensity: number;
    preanalysis: boolean;
    shortcut: DarkviewShortcut;
    /** switch on for every video */
    autoActivate: boolean;
    /** channel URL path (`/@handle`, `/channel/id`) to always or never */
    channelRules: Record<string, ChannelRule>;
}

export const SHORTCUTS: readonly DarkviewShortcut[] = ['alt-d', 'alt-shift-d', 'off'];
export const MAX_CHANNEL_RULES = 100;

export const DEFAULT_SETTINGS: Readonly<DarkviewSettings> = Object.freeze({
    version: 2,
    mode: 'adaptive',
    sensitivity: 'balanced',
    intensity: 0.9,
    preanalysis: true,
    shortcut: 'alt-d',
    autoActivate: false,
    channelRules: Object.freeze({}) as Record<string, ChannelRule>,
});

type StorageReader = Pick<chrome.storage.StorageArea, 'get'>;
type StorageWriter = Pick<chrome.storage.StorageArea, 'set'>;

const isRecord = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null;

const isMode = (value: unknown): value is DarkviewMode =>
    value === 'adaptive' || value === 'always';

const isSensitivity = (value: unknown): value is DarkviewSensitivity =>
    value === 'low' || value === 'balanced' || value === 'high';

const isShortcut = (value: unknown): value is DarkviewShortcut =>
    value === 'alt-d' || value === 'alt-shift-d' || value === 'off';

/** Lower-cased, trimmed, at most MAX_CHANNEL_RULES (the newest kept). */
export const normalizeChannelRules = (value: unknown): Record<string, ChannelRule> => {
    if (!isRecord(value) || Array.isArray(value)) {
        return {};
    }
    const rules: Record<string, ChannelRule> = {};
    const entries = Object.entries(value).slice(-MAX_CHANNEL_RULES);
    for (const [key, rule] of entries) {
        const channel = key.trim().toLowerCase();
        if (
            channel.startsWith('/') &&
            channel.length <= 200 &&
            (rule === 'always' || rule === 'never')
        ) {
            rules[channel] = rule;
        }
    }
    return rules;
};

const clampIntensity = (value: unknown): number => {
    if (typeof value !== 'number' || !Number.isFinite(value)) {
        return DEFAULT_SETTINGS.intensity;
    }

    return Math.round(Math.min(1, Math.max(0.65, value)) * 100) / 100;
};

const migrateThreshold = (value: unknown): DarkviewSensitivity => {
    if (typeof value !== 'number' || !Number.isFinite(value)) {
        return DEFAULT_SETTINGS.sensitivity;
    }
    if (value <= 0.5) {
        return 'high';
    }
    if (value >= 0.75) {
        return 'low';
    }
    return 'balanced';
};

const defaults = (): DarkviewSettings => ({ ...DEFAULT_SETTINGS, channelRules: {} });

export const normalizeSettings = (value: unknown): DarkviewSettings => {
    if (!isRecord(value)) {
        return defaults();
    }

    if (value.version === 2) {
        return {
            version: 2,
            mode: isMode(value.mode) ? value.mode : DEFAULT_SETTINGS.mode,
            sensitivity: isSensitivity(value.sensitivity)
                ? value.sensitivity
                : DEFAULT_SETTINGS.sensitivity,
            intensity: clampIntensity(value.intensity),
            preanalysis:
                typeof value.preanalysis === 'boolean'
                    ? value.preanalysis
                    : DEFAULT_SETTINGS.preanalysis,
            shortcut: isShortcut(value.shortcut) ? value.shortcut : DEFAULT_SETTINGS.shortcut,
            autoActivate:
                typeof value.autoActivate === 'boolean'
                    ? value.autoActivate
                    : DEFAULT_SETTINGS.autoActivate,
            channelRules: normalizeChannelRules(value.channelRules),
        };
    }

    if (value.type === 'invert' || value.type === 'content-aware') {
        return {
            version: 2,
            mode: value.type === 'content-aware' ? 'adaptive' : 'always',
            sensitivity: migrateThreshold(value.threshold),
            intensity: DEFAULT_SETTINGS.intensity,
            preanalysis: DEFAULT_SETTINGS.preanalysis,
            shortcut: DEFAULT_SETTINGS.shortcut,
            autoActivate: DEFAULT_SETTINGS.autoActivate,
            channelRules: {},
        };
    }

    return defaults();
};

export const loadSettings = async (
    storage: StorageReader = chrome.storage.local,
): Promise<DarkviewSettings> => {
    const result = await storage.get(SETTINGS_STORAGE_KEY);
    return normalizeSettings(result[SETTINGS_STORAGE_KEY]);
};

export const saveSettings = async (
    value: unknown,
    storage: StorageWriter = chrome.storage.local,
): Promise<DarkviewSettings> => {
    const settings = normalizeSettings(value);
    await storage.set({ [SETTINGS_STORAGE_KEY]: settings });
    return settings;
};

export const settingsFromChanges = (
    changes: Record<string, chrome.storage.StorageChange>,
    areaName: string,
): DarkviewSettings | undefined => {
    if (areaName !== 'local') {
        return undefined;
    }

    const change = changes[SETTINGS_STORAGE_KEY];
    return change ? normalizeSettings(change.newValue) : undefined;
};
