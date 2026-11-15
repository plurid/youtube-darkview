import { getPlayer } from './page';

const TOAST_CLASS = 'youtube-darkview-toast';
const TOAST_STYLE_ID = 'youtube-darkview-toast-style';
const TOAST_DURATION_MS = 1_800;

let current: { element: HTMLElement; timer: number } | null = null;

const ensureStyle = (root: Document): void => {
    if (root.getElementById(TOAST_STYLE_ID)) {
        return;
    }
    const style = root.createElement('style');
    style.id = TOAST_STYLE_ID;
    style.textContent = `.${TOAST_CLASS} { position: absolute; top: 16px; left: 50%; z-index: 80; transform: translateX(-50%); padding: 6px 14px; border-radius: 16px; background: rgba(15, 15, 15, 0.85); color: #fff; font: 500 13px Roboto, Arial, sans-serif; pointer-events: none; }`;
    (root.head ?? root.documentElement).append(style);
};

/**
 * A short status line over the player, so activating on a dark scene (where
 * nothing visibly changes yet) still answers. Inside the player, so it shows
 * in fullscreen too; announced politely to screen readers.
 */
export const showToast = (text: string, root: Document = document): void => {
    const player = getPlayer(root);
    if (!player) {
        return;
    }
    ensureStyle(root);

    if (current) {
        window.clearTimeout(current.timer);
        current.element.remove();
    }

    const element = root.createElement('div');
    element.className = TOAST_CLASS;
    element.setAttribute('role', 'status');
    element.textContent = text;
    player.append(element);

    current = {
        element,
        timer: window.setTimeout(() => {
            element.remove();
            current = null;
        }, TOAST_DURATION_MS),
    };
};
