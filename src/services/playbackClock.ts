import { useSyncExternalStore } from 'react';

/**
 * The playing position, in seconds, kept outside React state. It moves four
 * times a second, so only the views that draw it (seek bar, lyric line) may
 * re-render with it; the player context and everything else stay still.
 */
let position = 0;
const listeners = new Set<() => void>();

export const playbackClock = {
    get: () => position,
    set(next: number) {
        if (next === position) return;
        position = next;
        listeners.forEach(listener => listener());
    },
    subscribe(listener: () => void) {
        listeners.add(listener);
        return () => { listeners.delete(listener); };
    },
};

const idle = () => () => {};

/** The live position; with [active] false the view stops following it. */
export function usePlaybackTime(active = true): number {
    return useSyncExternalStore(active ? playbackClock.subscribe : idle, playbackClock.get);
}

/** A value derived from the position; re-renders only when that value changes. */
export function usePlaybackValue<T extends string | number | boolean>(select: (time: number) => T, active = true): T {
    return useSyncExternalStore(active ? playbackClock.subscribe : idle, () => select(position));
}
