import { describe, expect, it, jest } from '@jest/globals';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

import { DEFAULT_SETTINGS, SETTINGS_STORAGE_KEY } from '~data/settings';

jest.mock('@plurid/plurid-ui-components-react', () => ({
    Dropdown: ({
        atSelect,
        selectables,
        selected,
    }: {
        atSelect: (selection: string | { id: string; value: string }) => void;
        selectables: (string | { id: string; value: string })[];
        selected: string | { id: string; value: string };
    }) => (
        <select
            aria-label={
                selectables.some((item) => typeof item !== 'string') ? 'shortcut' : 'this channel'
            }
            value={typeof selected === 'string' ? selected : selected.id}
            onChange={(event) => {
                const choice = selectables.find(
                    (item) =>
                        (typeof item === 'string' ? item : item.id) === event.currentTarget.value,
                );
                atSelect(choice ?? event.currentTarget.value);
            }}
        >
            {selectables.map((item) =>
                typeof item === 'string' ? (
                    <option key={item} value={item}>
                        {item}
                    </option>
                ) : (
                    <option key={item.id} value={item.id}>
                        {item.value}
                    </option>
                ),
            )}
        </select>
    ),
    Switch: ({ checked }: { checked: boolean }) => <span data-checked={checked} />,
    LinkButton: ({ atClick, text }: { atClick: () => void; text: string }) => (
        <button type="button" onClick={atClick}>
            {text}
        </button>
    ),
    Slider: ({
        atChange,
        max,
        min,
        name,
        step,
        value,
    }: {
        atChange: (value: number) => void;
        max: number;
        min: number;
        name: string;
        step: number;
        value: number;
    }) => (
        <input
            aria-label={name}
            type="range"
            min={min}
            max={max}
            step={step}
            value={value}
            onChange={(event) => atChange(Number(event.currentTarget.value))}
        />
    ),
}));

jest.mock('@plurid/plurid-themes', () => ({
    dewiki: { backgroundColorTertiary: '#222' },
}));

import Popup from '~popup/components/Popup';

const setChrome = ({
    getResult = { [SETTINGS_STORAGE_KEY]: DEFAULT_SETTINGS },
    messageResult = { ok: true, status: { active: false, effect: 'off' } },
    rejectGet = false,
    rejectMessage = false,
    rejectSet = false,
}: {
    getResult?: Record<string, unknown>;
    messageResult?: unknown;
    rejectGet?: boolean;
    rejectMessage?: boolean;
    rejectSet?: boolean;
} = {}) => {
    const get = jest.fn<(keys?: string | string[] | null) => Promise<Record<string, unknown>>>(
        async () => {
            if (rejectGet) {
                throw new Error('Storage unavailable');
            }
            return getResult;
        },
    );
    const set = jest.fn<(items: Record<string, unknown>) => Promise<void>>(async () => {
        if (rejectSet) {
            throw new Error('Storage unavailable');
        }
    });
    const query = jest.fn<(queryInfo: chrome.tabs.QueryInfo) => Promise<chrome.tabs.Tab[]>>(
        async () => [{ id: 17 } as chrome.tabs.Tab],
    );
    const sendMessage = rejectMessage
        ? jest.fn<(tabId: number, message: unknown) => Promise<unknown>>(async () => {
              throw new Error('No receiver');
          })
        : jest.fn<(tabId: number, message: unknown) => Promise<unknown>>(async () => messageResult);
    globalThis.chrome = {
        storage: { local: { get, set } },
        tabs: { query, sendMessage },
    } as unknown as typeof chrome;
    return { get, query, sendMessage, set };
};

describe('Popup', () => {
    it('loads global preferences while displaying page-local state', async () => {
        const api = setChrome({
            getResult: {
                [SETTINGS_STORAGE_KEY]: {
                    ...DEFAULT_SETTINGS,
                    intensity: 0.8,
                    sensitivity: 'high',
                },
            },
        });
        render(<Popup />);

        expect(await screen.findByText(/ready on this page/)).toBeInTheDocument();
        expect(screen.getByText('80%')).toBeInTheDocument();
        expect(screen.getByText('high')).toBeInTheDocument();
        expect(api.query).toHaveBeenCalledWith({ active: true, lastFocusedWindow: true });
        expect(api.sendMessage).toHaveBeenCalledWith(17, { type: 'GET_STATE' });
    });

    it('saves mode, sensitivity, intensity, and reset preferences', async () => {
        const user = userEvent.setup();
        const api = setChrome();
        render(<Popup />);
        await screen.findByText(/ready on this page/);

        await user.click(screen.getByRole('switch', { name: 'pre-analysis' }));
        await waitFor(() =>
            expect(api.set).toHaveBeenLastCalledWith({
                [SETTINGS_STORAGE_KEY]: { ...DEFAULT_SETTINGS, preanalysis: false },
            }),
        );

        await user.click(screen.getByRole('button', { name: 'invert' }));
        await waitFor(() =>
            expect(api.set).toHaveBeenLastCalledWith({
                [SETTINGS_STORAGE_KEY]: { ...DEFAULT_SETTINGS, mode: 'always', preanalysis: false },
            }),
        );
        expect(screen.queryByRole('slider', { name: 'sensitivity' })).not.toBeInTheDocument();
        expect(screen.queryByRole('switch', { name: 'pre-analysis' })).not.toBeInTheDocument();

        await user.click(screen.getByRole('button', { name: 'content-aware' }));
        fireEvent.change(screen.getByRole('slider', { name: 'sensitivity' }), {
            target: { value: '2' },
        });
        fireEvent.change(screen.getByRole('slider', { name: 'intensity' }), {
            target: { value: '0.7' },
        });
        await waitFor(() => expect(screen.getByText('70%')).toBeInTheDocument());

        await user.click(screen.getByRole('button', { name: 'reset' }));
        await waitFor(() => expect(screen.getByText('90%')).toBeInTheDocument());
        expect(screen.getByText('balanced')).toBeInTheDocument();
    });

    it('toggles only the current tab and reports the resulting effect', async () => {
        const user = userEvent.setup();
        const api = setChrome({
            messageResult: { ok: true, status: { active: true, effect: 'monitoring' } },
        });
        render(<Popup />);
        await screen.findByText(/waiting for a video/);

        const page = screen.getByRole('switch', { name: 'this page' });
        expect(page).toHaveAttribute('aria-checked', 'true');
        await user.click(page);
        await waitFor(() =>
            expect(api.sendMessage).toHaveBeenLastCalledWith(17, { type: 'TOGGLE' }),
        );
    });

    it('ignores toggle clicks while one is in flight', async () => {
        const api = setChrome();
        render(<Popup />);
        await screen.findByText(/ready on this page/);

        let resolveMessage: ((value: unknown) => void) | undefined;
        api.sendMessage.mockImplementationOnce(
            () =>
                new Promise((resolve) => {
                    resolveMessage = resolve;
                }),
        );
        const switchButton = screen.getByRole('switch', { name: 'this page' });
        fireEvent.click(switchButton);
        fireEvent.click(switchButton);
        resolveMessage?.({ ok: true, status: { active: true, effect: 'applied' } });

        await waitFor(() => expect(api.sendMessage).toHaveBeenCalledTimes(2));
    });

    it('keeps preferences usable when the current page has no content script', async () => {
        setChrome({ rejectMessage: true });
        render(<Popup />);

        expect(await screen.findByText(/open a YouTube video/)).toBeInTheDocument();
    });

    it.each([
        ['applied', 'content-aware darkview active'],
        ['fallback', 'content-aware rendering unavailable'],
        ['off', 'darkview is active on this page'],
    ] as const)('describes an active %s effect', async (effect, text) => {
        setChrome({ messageResult: { ok: true, status: { active: true, effect } } });
        render(<Popup />);

        expect(await screen.findByText(new RegExp(text))).toBeInTheDocument();
    });

    it('treats malformed tab responses as unavailable', async () => {
        setChrome({ messageResult: { ok: true, status: { active: true, effect: 'invalid' } } });
        render(<Popup />);

        expect(await screen.findByText(/open a YouTube video/)).toBeInTheDocument();
    });

    it('reports storage load failures', async () => {
        setChrome({ rejectGet: true });
        render(<Popup />);

        expect(await screen.findByRole('alert')).toHaveTextContent('could not load settings');
    });

    it('rolls back an optimistic preference when saving fails', async () => {
        const user = userEvent.setup();
        setChrome({ rejectSet: true });
        render(<Popup />);
        await screen.findByText(/ready on this page/);

        await user.click(screen.getByRole('button', { name: 'invert' }));
        expect(await screen.findByRole('alert')).toHaveTextContent('could not save that setting');
        expect(screen.getByRole('button', { name: 'content-aware' })).toHaveAttribute(
            'aria-pressed',
            'true',
        );
    });

    it('shows a useful error when toggling fails', async () => {
        const user = userEvent.setup();
        setChrome({ rejectMessage: true });
        render(<Popup />);
        await screen.findByText(/open a YouTube video/);

        await user.click(screen.getByRole('switch', { name: 'this page' }));
        expect(await screen.findByRole('alert')).toHaveTextContent('open a YouTube video');
    });

    it('saves the shortcut choice and shows it in the introduction and the switch', async () => {
        const api = setChrome();
        render(<Popup />);
        await screen.findByText(/press ⌥ \+ D on a YouTube page/);

        fireEvent.change(screen.getByRole('combobox', { name: 'shortcut' }), {
            target: { value: 'alt-shift-d' },
        });
        await waitFor(() =>
            expect(api.set).toHaveBeenLastCalledWith({
                [SETTINGS_STORAGE_KEY]: { ...DEFAULT_SETTINGS, shortcut: 'alt-shift-d' },
            }),
        );
        expect(screen.getByText(/press ⌥ \+ ⇧ \+ D/)).toBeInTheDocument();
        // the page switch names the chosen chord
        expect(screen.getAllByText('⌥ + ⇧ + D').length).toBeGreaterThan(0);

        fireEvent.change(screen.getByRole('combobox', { name: 'shortcut' }), {
            target: { value: 'off' },
        });
        expect(await screen.findByText(/use the switch below/)).toBeInTheDocument();
        expect(screen.getByText('no shortcut')).toBeInTheDocument();
    });

    it('saves the every-video switch and sends a channel rule to the page', async () => {
        const user = userEvent.setup();
        const api = setChrome({
            messageResult: {
                ok: true,
                status: {
                    active: false,
                    effect: 'off',
                    channel: { key: '/@lectures', name: 'Lectures' },
                },
            },
        });
        render(<Popup />);
        await screen.findByText('Lectures');

        await user.click(screen.getByRole('switch', { name: 'every video' }));
        await waitFor(() =>
            expect(api.set).toHaveBeenLastCalledWith({
                [SETTINGS_STORAGE_KEY]: { ...DEFAULT_SETTINGS, autoActivate: true },
            }),
        );

        fireEvent.change(screen.getByRole('combobox', { name: 'this channel' }), {
            target: { value: 'always' },
        });
        await waitFor(() =>
            expect(api.sendMessage).toHaveBeenLastCalledWith(17, {
                type: 'APPLY_CHANNEL_RULE',
                channelKey: '/@lectures',
                rule: 'always',
            }),
        );
    });

    it('stores a channel rule itself when the page does not answer', async () => {
        const api = setChrome({
            messageResult: {
                ok: true,
                status: { active: false, effect: 'off', channel: { key: '/@lectures', name: '' } },
            },
        });
        render(<Popup />);
        await screen.findByText('/@lectures');
        api.sendMessage.mockRejectedValueOnce(new Error('No receiver'));

        fireEvent.change(screen.getByRole('combobox', { name: 'this channel' }), {
            target: { value: 'never' },
        });
        await waitFor(() =>
            expect(api.set).toHaveBeenLastCalledWith({
                [SETTINGS_STORAGE_KEY]: {
                    ...DEFAULT_SETTINGS,
                    channelRules: { '/@lectures': 'never' },
                },
            }),
        );
    });

    it('saves a slider once the drag rests, not on every step', async () => {
        const api = setChrome();
        const { unmount } = render(<Popup />);
        await screen.findByText(/ready on this page/);

        const intensity = screen.getByRole('slider', { name: 'intensity' });
        fireEvent.change(intensity, { target: { value: '0.85' } });
        fireEvent.change(intensity, { target: { value: '0.8' } });
        fireEvent.change(intensity, { target: { value: '0.75' } });
        expect(api.set).not.toHaveBeenCalled();
        await waitFor(() =>
            expect(api.set).toHaveBeenCalledWith({
                [SETTINGS_STORAGE_KEY]: { ...DEFAULT_SETTINGS, intensity: 0.75 },
            }),
        );
        expect(api.set).toHaveBeenCalledTimes(1);

        // a change still waiting when the popup closes is written anyway
        fireEvent.change(intensity, { target: { value: '0.7' } });
        unmount();
        expect(api.set).toHaveBeenLastCalledWith({
            [SETTINGS_STORAGE_KEY]: { ...DEFAULT_SETTINGS, intensity: 0.7 },
        });
    });
});
