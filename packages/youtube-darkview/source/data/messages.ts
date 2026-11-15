import type { ChannelRule } from './settings';

export type DarkviewEffect = 'off' | 'monitoring' | 'applied' | 'fallback';

export interface DarkviewChannel {
    /** the channel's URL path, the key of its rule */
    key: string;
    name: string;
}

export interface DarkviewStatus {
    active: boolean;
    effect: DarkviewEffect;
    /** the channel of the video on screen, once the page shows it */
    channel?: DarkviewChannel;
}

export type DarkviewRequest =
    | { type: 'GET_STATE' }
    | { type: 'TOGGLE' }
    | { type: 'APPLY_CHANNEL_RULE'; channelKey: string; rule: ChannelRule | null };

export interface DarkviewResponse {
    ok: true;
    status: DarkviewStatus;
}

export const isDarkviewRequest = (value: unknown): value is DarkviewRequest => {
    if (typeof value !== 'object' || value === null || !('type' in value)) {
        return false;
    }

    const request = value as { type: unknown; channelKey?: unknown; rule?: unknown };
    if (request.type === 'GET_STATE' || request.type === 'TOGGLE') {
        return true;
    }
    return (
        request.type === 'APPLY_CHANNEL_RULE' &&
        typeof request.channelKey === 'string' &&
        request.channelKey.trim().startsWith('/') &&
        (request.rule === 'always' || request.rule === 'never' || request.rule === null)
    );
};

export const isDarkviewResponse = (value: unknown): value is DarkviewResponse => {
    if (typeof value !== 'object' || value === null) {
        return false;
    }

    const response = value as Partial<DarkviewResponse>;
    return (
        response.ok === true &&
        typeof response.status?.active === 'boolean' &&
        ['off', 'monitoring', 'applied', 'fallback'].includes(response.status.effect)
    );
};
