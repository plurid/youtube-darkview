import type { DarkviewShortcut } from '~data/settings';

export interface ShortcutEvent {
    altKey: boolean;
    code: string;
    ctrlKey: boolean;
    metaKey: boolean;
    repeat: boolean;
    shiftKey?: boolean;
    isComposing?: boolean;
}

// AltGr chords report ctrlKey together with altKey, so layouts that type
// characters through AltGr+D must not trigger the shortcut
export const matchesShortcut = (event: ShortcutEvent, shortcut: DarkviewShortcut): boolean => {
    if (
        shortcut === 'off' ||
        !event.altKey ||
        event.ctrlKey ||
        event.metaKey ||
        event.repeat ||
        event.isComposing === true ||
        event.code !== 'KeyD'
    ) {
        return false;
    }
    return shortcut === 'alt-shift-d' ? event.shiftKey === true : event.shiftKey !== true;
};

/** The default chord, Alt/Option + D. */
export const isDarkviewShortcut = (event: ShortcutEvent): boolean =>
    matchesShortcut(event, 'alt-d');

export const shortcutLabel = (shortcut: DarkviewShortcut): string => {
    switch (shortcut) {
        case 'alt-shift-d':
            return '⌥ + ⇧ + D';
        case 'off':
            return 'off';
        default:
            return '⌥ + D';
    }
};

const EDITABLE_TARGET_SELECTOR =
    'input, textarea, select, [contenteditable=""], [contenteditable="true"], [contenteditable="plaintext-only"]';

export const isEditableTarget = (target: unknown): boolean =>
    target instanceof Element && target.closest(EDITABLE_TARGET_SELECTOR) !== null;
