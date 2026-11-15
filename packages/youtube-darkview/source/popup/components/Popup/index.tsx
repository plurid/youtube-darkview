import { dewiki } from '@plurid/plurid-themes';
import { Dropdown, LinkButton, Slider, Switch } from '@plurid/plurid-ui-components-react';
import { useEffect, useRef, useState } from 'react';

import { reportError } from '~common/utilities';
import { shortcutLabel } from '~contentscript/shortcut';
import {
    type ChannelRule,
    type DarkviewMode,
    type DarkviewRequest,
    type DarkviewSensitivity,
    type DarkviewSettings,
    type DarkviewShortcut,
    type DarkviewStatus,
    DEFAULT_SETTINGS,
    isDarkviewResponse,
    loadSettings,
    normalizeSettings,
    SHORTCUTS,
    saveSettings,
} from '~data';
import { getActiveTab } from '~logic/utilities';

import {
    Divider,
    Introduction,
    ModeButton,
    ModeControl,
    SettingLabel,
    SettingRow,
    StatusText,
    StyledPopup,
    SwitchButton,
} from './styled';

const SENSITIVITIES: readonly DarkviewSensitivity[] = ['low', 'balanced', 'high'];
const CHANNEL_CHOICES = ['default', 'always', 'never'] as const;
// sliders save once the hand rests, not on every step of a drag
const SLIDER_SAVE_DELAY_MS = 200;

const SHORTCUT_CHOICES = SHORTCUTS.map((id) => ({ id, value: shortcutLabel(id) }));

interface SwitchRowProperties {
    label: string;
    hint: string;
    checked: boolean;
    atChange: () => void;
}

/** A labelled switch laid out like the slider rows; the whole switch is one accessible button. */
const SwitchRow = ({ label, hint, checked, atChange }: SwitchRowProperties) => (
    <SettingRow>
        <SettingLabel>
            <span>{label}</span>
            <span>{hint}</span>
        </SettingLabel>
        <SwitchButton
            type="button"
            role="switch"
            aria-checked={checked}
            aria-label={label}
            onClick={atChange}
        >
            <Switch
                checked={checked}
                atChange={() => undefined}
                theme={dewiki}
                level={2}
                exclusive={true}
            />
        </SwitchButton>
    </SettingRow>
);

const sendToActiveTab = async (request: DarkviewRequest): Promise<DarkviewStatus> => {
    const tab = await getActiveTab();
    const response: unknown = await chrome.tabs.sendMessage(tab.id as number, request);
    if (!isDarkviewResponse(response)) {
        throw new Error('The active tab did not return a Darkview status');
    }
    return response.status;
};

const getStatusText = (status: DarkviewStatus | undefined, mode: DarkviewMode): string => {
    if (!status) {
        return 'open a YouTube video to activate darkview';
    }
    if (!status.active) {
        return 'ready on this page';
    }

    switch (status.effect) {
        case 'applied':
            return mode === 'adaptive'
                ? 'content-aware darkview active\nonly light regions are inverted'
                : 'the whole video is inverted';
        case 'fallback':
            return 'content-aware rendering unavailable: inverting the whole video';
        case 'monitoring':
            return 'waiting for a video on this page';
        default:
            return 'darkview is active on this page';
    }
};

const Popup = () => {
    const [error, setError] = useState<string>();
    const [loading, setLoading] = useState(true);
    const [settings, setSettingsState] = useState<DarkviewSettings>(() =>
        normalizeSettings(DEFAULT_SETTINGS),
    );
    const [status, setStatus] = useState<DarkviewStatus>();
    const latest = useRef(settings);
    const saved = useRef(settings);
    const saveCounter = useRef(0);
    const saveTimer = useRef<number | undefined>(undefined);
    const toggleInFlight = useRef(false);

    const setSettings = (next: DarkviewSettings): void => {
        latest.current = next;
        setSettingsState(next);
    };

    useEffect(() => {
        let cancelled = false;

        const load = async (): Promise<void> => {
            try {
                const storedSettings = await loadSettings();
                if (!cancelled) {
                    latest.current = storedSettings;
                    saved.current = storedSettings;
                    setSettingsState(storedSettings);
                }

                try {
                    const pageStatus = await sendToActiveTab({ type: 'GET_STATE' });
                    if (!cancelled) {
                        setStatus(pageStatus);
                    }
                } catch {
                    if (!cancelled) {
                        setStatus(undefined);
                    }
                }
            } catch (loadError: unknown) {
                reportError('Could not load popup settings', loadError);
                if (!cancelled) {
                    setError('could not load settings: close and reopen the popup');
                }
            } finally {
                if (!cancelled) {
                    setLoading(false);
                }
            }
        };

        void load();
        return () => {
            cancelled = true;
            // a slider change still waiting for its save is written as the popup closes
            if (saveTimer.current !== undefined) {
                window.clearTimeout(saveTimer.current);
                saveTimer.current = undefined;
                void saveSettings(latest.current).catch(() => undefined);
            }
        };
    }, []);

    const persist = async (): Promise<void> => {
        saveCounter.current += 1;
        const save = saveCounter.current;
        const next = latest.current;
        try {
            await saveSettings(next);
            saved.current = next;
        } catch (saveError: unknown) {
            reportError('Could not save popup settings', saveError);
            // a newer change supersedes this one; rolling back would revert it
            if (save === saveCounter.current) {
                setSettings(saved.current);
                setError('could not save that setting: try again');
            }
        }
    };

    const updateSettings = (patch: Partial<DarkviewSettings>, delayed = false): void => {
        setSettings(normalizeSettings({ ...latest.current, ...patch, version: 2 }));
        setError(undefined);

        if (saveTimer.current !== undefined) {
            window.clearTimeout(saveTimer.current);
            saveTimer.current = undefined;
        }
        if (delayed) {
            saveTimer.current = window.setTimeout(() => {
                saveTimer.current = undefined;
                void persist();
            }, SLIDER_SAVE_DELAY_MS);
            return;
        }
        void persist();
    };

    const toggle = async (): Promise<void> => {
        if (toggleInFlight.current) {
            return;
        }
        toggleInFlight.current = true;
        setError(undefined);
        try {
            setStatus(await sendToActiveTab({ type: 'TOGGLE' }));
        } catch (toggleError: unknown) {
            reportError('Could not toggle the active tab', toggleError);
            setStatus(undefined);
            setError('open a YouTube video before activating darkview');
        } finally {
            toggleInFlight.current = false;
        }
    };

    const applyChannelRule = async (channelKey: string, rule: ChannelRule | null) => {
        const channelRules = { ...latest.current.channelRules };
        delete channelRules[channelKey];
        if (rule) {
            channelRules[channelKey] = rule;
        }
        setSettings(normalizeSettings({ ...latest.current, channelRules }));
        try {
            // the page stores the rule and applies it to the open video at once
            setStatus(await sendToActiveTab({ type: 'APPLY_CHANNEL_RULE', channelKey, rule }));
        } catch {
            await persist();
        }
    };

    const setMode = (mode: DarkviewMode): void => {
        updateSettings({ mode });
    };

    const setSensitivity = (value: number): void => {
        const sensitivity = SENSITIVITIES[Math.round(value)];
        if (sensitivity) {
            updateSettings({ sensitivity }, true);
        }
    };

    if (loading) {
        return <StyledPopup $active={false} aria-label="Loading YouTube Darkview" />;
    }

    const shortcut = shortcutLabel(settings.shortcut);
    const channel = status?.channel;

    return (
        <StyledPopup $active={status?.active ?? false}>
            <div>
                <h1>YouTube Darkview</h1>
                <Introduction>
                    {settings.shortcut === 'off'
                        ? 'use the switch below to activate darkview on a YouTube page'
                        : `press ${shortcut} on a YouTube page to activate darkview`}
                </Introduction>
            </div>

            <SwitchRow
                label="this page"
                hint={settings.shortcut === 'off' ? 'no shortcut' : shortcut}
                checked={status?.active ?? false}
                atChange={() => void toggle()}
            />

            <StatusText $error={Boolean(error)} role={error ? 'alert' : 'status'}>
                {error ?? getStatusText(status, settings.mode)}
            </StatusText>

            <Divider />

            <ModeControl role="group" aria-label="Mode">
                <ModeButton
                    type="button"
                    $location="left"
                    $active={settings.mode === 'always'}
                    aria-pressed={settings.mode === 'always'}
                    onClick={() => setMode('always')}
                >
                    invert
                </ModeButton>
                <ModeButton
                    type="button"
                    $location="right"
                    $active={settings.mode === 'adaptive'}
                    aria-pressed={settings.mode === 'adaptive'}
                    onClick={() => setMode('adaptive')}
                >
                    content-aware
                </ModeButton>
            </ModeControl>

            {settings.mode === 'adaptive' && (
                <>
                    <SettingRow>
                        <SettingLabel>
                            <span>sensitivity</span>
                            <span>{settings.sensitivity}</span>
                        </SettingLabel>
                        <Slider
                            name="sensitivity"
                            value={SENSITIVITIES.indexOf(settings.sensitivity)}
                            atChange={setSensitivity}
                            min={0}
                            max={2}
                            step={1}
                            width={150}
                            theme={dewiki}
                            level={2}
                        />
                    </SettingRow>

                    <SwitchRow
                        label="pre-analysis"
                        hint="reads ahead"
                        checked={settings.preanalysis}
                        atChange={() => updateSettings({ preanalysis: !settings.preanalysis })}
                    />
                </>
            )}

            <SettingRow>
                <SettingLabel>
                    <span>intensity</span>
                    <span>{Math.round(settings.intensity * 100)}%</span>
                </SettingLabel>
                <Slider
                    name="intensity"
                    value={settings.intensity}
                    atChange={(intensity) => updateSettings({ intensity }, true)}
                    min={0.65}
                    max={1}
                    step={0.05}
                    width={150}
                    theme={dewiki}
                    level={2}
                />
            </SettingRow>

            <Divider />

            <SwitchRow
                label="every video"
                hint="on by itself"
                checked={settings.autoActivate}
                atChange={() => updateSettings({ autoActivate: !settings.autoActivate })}
            />

            {channel && (
                <SettingRow>
                    <SettingLabel>
                        <span>this channel</span>
                        <span>{channel.name || channel.key}</span>
                    </SettingLabel>
                    <Dropdown
                        selectables={[...CHANNEL_CHOICES]}
                        selected={settings.channelRules[channel.key] ?? 'default'}
                        atSelect={(selection) => {
                            void applyChannelRule(
                                channel.key,
                                selection === 'default' ? null : (selection as ChannelRule),
                            );
                        }}
                        selectAtHover={false}
                        theme={dewiki}
                        level={2}
                        width={110}
                    />
                </SettingRow>
            )}

            <SettingRow>
                <SettingLabel>
                    <span>shortcut</span>
                    <span>for this page</span>
                </SettingLabel>
                <Dropdown
                    selectables={SHORTCUT_CHOICES}
                    selected={
                        SHORTCUT_CHOICES.find((choice) => choice.id === settings.shortcut) ??
                        settings.shortcut
                    }
                    atSelect={(selection) =>
                        updateSettings({
                            shortcut: (typeof selection === 'string'
                                ? selection
                                : selection.id) as DarkviewShortcut,
                        })
                    }
                    selectAtHover={false}
                    theme={dewiki}
                    level={2}
                    width={110}
                />
            </SettingRow>

            <Divider />

            <LinkButton
                text="reset"
                atClick={() => updateSettings(normalizeSettings(DEFAULT_SETTINGS))}
                theme={dewiki}
                inline={true}
            />
        </StyledPopup>
    );
};

export default Popup;
