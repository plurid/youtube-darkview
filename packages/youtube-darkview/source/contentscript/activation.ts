import type { ChannelRule } from '~data/settings';

export type ActivationDecision = 'on' | 'off' | 'keep';

export interface ActivationInput {
    /** the user's own toggle on this video, if any */
    manual: boolean | undefined;
    /** the current channel's rule, once the page shows the current video */
    channelRule: ChannelRule | undefined;
    /** switch on for every video */
    autoActivate: boolean;
    /** the tab is on because a rule switched it on (not the user) */
    activatedByRule: boolean;
}

/**
 * What the rules want for the video on screen. The user's own toggle wins
 * for that video; then the channel rule; then the every-video switch. A tab
 * the rules switched on switches off again on a video no rule covers; a tab
 * the user switched on stays on across videos, as it always has.
 */
export const resolveActivation = (input: ActivationInput): ActivationDecision => {
    if (input.manual !== undefined) {
        return input.manual ? 'on' : 'off';
    }
    if (input.channelRule === 'always') {
        return 'on';
    }
    if (input.channelRule === 'never') {
        return 'off';
    }
    if (input.autoActivate) {
        return 'on';
    }
    return input.activatedByRule ? 'off' : 'keep';
};
