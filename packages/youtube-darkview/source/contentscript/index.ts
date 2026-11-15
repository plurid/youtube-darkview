import { reportError } from '~common/utilities';

import { DarkviewController } from './controller';
import { DarkviewEngine } from './engine';
import { cachedTimelineFactory } from './mapcache';
import { shouldRun } from './page';

const isTopFrame = (): boolean => {
    try {
        return window.top === window;
    } catch {
        // a cross-origin parent: this is a subframe
        return false;
    }
};

if (shouldRun(isTopFrame(), window.location.href)) {
    const engine = new DarkviewEngine({
        timelineFactory: (videoId) => cachedTimelineFactory(videoId),
    });
    void new DarkviewController(engine).start().catch((error: unknown) => {
        reportError('Could not initialize the content script', error);
    });
}
