import AsyncStorage from '@react-native-async-storage/async-storage';

import { sameRecording } from './musicMatching';
import type { StreamData } from '../api';
import type { Track } from '../types';

/**
 * Monochrome: a catalogue that hands back a direct FLAC URL for one GET, with
 * no headers of any kind. Search is open; resolving a stream needs a short-lived
 * session that is minted behind a Cloudflare Turnstile challenge, which is why
 * MonochromeSession mints it in a WebView on the site's own origin.
 *
 * Quality varies per track upstream, so only `lossless` answers are accepted
 * here: anything else is left to the YouTube path, which is no worse.
 */

const CONDUCTOR = 'https://conductor.monochrome.st';
export const MONOCHROME_ORIGIN = 'https://monochrome.st';
/** Read out of the site's own bundle; Turnstile checks it against the origin. */
export const MONOCHROME_SITEKEY = '0x4AAAAAAGmew3RJQYpSCpQZ';
const SESSION_KEY = 'monochrome.session';
/** Settings asks for a session; MonochromeSession answers with the result. */
export const MONOCHROME_CONNECT_EVENT = 'GroovixMonochromeConnect';
export const MONOCHROME_RESULT_EVENT = 'GroovixMonochromeResult';

const SEARCH_TIMEOUT_MS = 3000;
const RESOLVE_TIMEOUT_MS = 4000;
/**
 * Whole search-and-resolve budget. Playback races this against YouTube, so a
 * slow answer here must never be what keeps a song waiting: measured round
 * trips were about 0.8 s each, with 2.7 s seen on a cold one.
 */
const TOTAL_BUDGET_MS = 5000;
/** Mint again this long before expiry, so playback never waits on a challenge. */
const SESSION_MARGIN_MS = 10 * 60 * 1000;

export type MonochromeSessionValue = { session: string; expires: number };

type MonochromeTrack = {
    id?: string;
    trackId?: string;
    title?: string;
    albumTitle?: string;
    artistNames?: string[];
    duration?: number;
    playable?: boolean;
};

type PlayAnswer = { url?: string; rid?: string; exp?: number; quality?: string; source?: string };

let sessionCache: MonochromeSessionValue | null = null;
let sessionLoaded = false;
/** Last resolve per Groovix track, so a mid-song failure can be reported. */
const lastResolve = new Map<number, { trackId: string; rid: string }>();

async function fetchJson<T>(url: string, timeoutMs: number): Promise<T | null> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
        const res = await fetch(url, { signal: controller.signal, headers: { Accept: 'application/json' } });
        if (!res.ok) return null;
        return await res.json() as T;
    } catch {
        return null;
    } finally {
        clearTimeout(timer);
    }
}

export async function loadSession(): Promise<MonochromeSessionValue | null> {
    if (!sessionLoaded) {
        sessionLoaded = true;
        try {
            const raw = await AsyncStorage.getItem(SESSION_KEY);
            if (raw) sessionCache = JSON.parse(raw) as MonochromeSessionValue;
        } catch {
            sessionCache = null;
        }
    }
    return sessionCache;
}

export async function saveSession(value: MonochromeSessionValue): Promise<void> {
    sessionCache = value;
    sessionLoaded = true;
    try {
        await AsyncStorage.setItem(SESSION_KEY, JSON.stringify(value));
    } catch {
        // A session held only in memory still plays until the app restarts.
    }
}

/** `expires` is in seconds, as the site stores it. */
export function sessionIsFresh(value: MonochromeSessionValue | null): boolean {
    return !!value?.session && value.expires * 1000 - SESSION_MARGIN_MS > Date.now();
}

export async function needsSession(): Promise<boolean> {
    return !sessionIsFresh(await loadSession());
}

/** Groovix tracks carry seconds; Monochrome answers in milliseconds. */
function asCandidate(found: MonochromeTrack): Track {
    const names = found.artistNames ?? [];
    return {
        id: 0,
        title: found.title ?? '',
        duration: Math.round((found.duration ?? 0) / 1000),
        artist: { id: 0, name: names[0] ?? '' },
        artists: names.map(name => ({ id: 0, name })),
        album: { id: 0, title: found.albumTitle ?? '', cover: '' },
    } as unknown as Track;
}

/** The catalogue id of a strong title + artist match, or null. */
export async function findTrackId(track: Track): Promise<string | null> {
    const artist = track.artist?.name ?? '';
    const query = `${track.title} ${artist}`.trim();
    if (!query) return null;
    const found = await fetchJson<{ tracks?: MonochromeTrack[] }>(
        `${CONDUCTOR}/catalog/search?q=${encodeURIComponent(query)}`, SEARCH_TIMEOUT_MS);
    const source = { title: track.title, artist, duration: track.duration };
    for (const candidate of found?.tracks ?? []) {
        if (candidate.playable === false) continue;
        const id = candidate.trackId || candidate.id;
        if (id && sameRecording(source, asCandidate(candidate))) return id;
    }
    return null;
}

/**
 * A playable FLAC URL for this song, or null when Monochrome has no lossless
 * copy of it. The URL can be a presigned link that expires in six hours, so it
 * is resolved per playback and never stored.
 */
export async function monochromeStream(track: Track): Promise<StreamData | null> {
    return Promise.race([
        resolveLossless(track),
        new Promise<null>(resolve => setTimeout(() => resolve(null), TOTAL_BUDGET_MS)),
    ]);
}

async function resolveLossless(track: Track): Promise<StreamData | null> {
    const session = await loadSession();
    if (!sessionIsFresh(session) || !session) return null;
    const trackId = await findTrackId(track);
    if (!trackId) return null;
    const answer = await fetchJson<PlayAnswer>(
        `${CONDUCTOR}/v2/play/${encodeURIComponent(trackId)}?q=lossless&s=${encodeURIComponent(session.session)}`,
        RESOLVE_TIMEOUT_MS);
    if (!answer?.url || answer.quality !== 'lossless') return null;
    if (answer.rid) lastResolve.set(track.id, { trackId, rid: answer.rid });
    return {
        url: answer.url,
        isDash: false,
        format: { codec: 'FLAC', sampleRate: 44100, bitDepth: 16, bitrate: null },
        resolvedQuality: 'LOSSLESS',
    };
}

/**
 * Tell Monochrome the stream it gave for this song is dead and take the
 * replacement it offers, the way its own player does.
 */
export async function retryFailedStream(track: Track): Promise<StreamData | null> {
    const last = lastResolve.get(track.id);
    const session = await loadSession();
    if (!last || !session || !sessionIsFresh(session)) return null;
    const answer = await fetchJson<PlayAnswer>(
        `${CONDUCTOR}/v2/play/${encodeURIComponent(last.trackId)}?q=lossless`
        + `&failed=${encodeURIComponent(last.rid)}&s=${encodeURIComponent(session.session)}`,
        RESOLVE_TIMEOUT_MS);
    if (!answer?.url || answer.quality !== 'lossless') return null;
    if (answer.rid) lastResolve.set(track.id, { trackId: last.trackId, rid: answer.rid });
    return {
        url: answer.url,
        isDash: false,
        format: { codec: 'FLAC', sampleRate: 44100, bitDepth: 16, bitrate: null },
        resolvedQuality: 'LOSSLESS',
    };
}

/** Testing seam: drops the in-memory session and the resolve history. */
export function resetMonochromeState(): void {
    sessionCache = null;
    sessionLoaded = false;
    lastResolve.clear();
}
