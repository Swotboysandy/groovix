import NetInfo from '@react-native-community/netinfo';
import { appSettings, loadAppSettings, subscribeAppSettings } from '../store/appSettings';
import { scrobbleIfHeard, sendNowPlaying } from '../services/listenbrainz';
import { activity, trackActivity } from '../services/activity';
import { playbackClock } from '../services/playbackClock';
import React, { createContext, useContext, useState, useRef, useCallback, useEffect, useMemo } from 'react';
import { AppState, DeviceEventEmitter, NativeModules, StyleSheet } from 'react-native';
import type { VideoRef } from 'react-native-video';
import PlaybackDeck from '../components/PlaybackDeck';
import RNFS from 'react-native-fs';
import { API, getTidalProxyDashManifest, StreamData } from '../api';
import { getPrefs, savePrefs } from '../store/preferences';
import type { Track, VerifiedFormat } from '../types';
import { recordPlayedTrack } from '../store/listeningProfile';
import { recordListening } from '../store/playHistory';
import { getRadioRecommendations } from '../services/recommendations';
import { appendRadioTracks } from '../services/musicMatching';
import { monochromeStream, retryFailedStream } from '../services/monochrome';
import { isYouTubeOnly, resolveYouTubeTrack, seedVideoId, trackIds } from '../services/ytmusic';

function shuffled<T>(list: T[]): T[] {
    const out = list.slice();
    for (let i = out.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [out[i], out[j]] = [out[j], out[i]];
    }
    return out;
}

/**
 * Last resort, like BitChord: the song's audio straight from YouTube, fetched
 * on the phone by NewPipe Extractor (native YouTubeAudio module).
 */
async function youTubeStream(track: Track, active: () => boolean, speculative = false): Promise<StreamData | null> {
    const native = NativeModules.YouTubeAudio;
    if (!native?.resolve) return null;
    try {
        const videoId = track.ytVideoId || await seedVideoId(track);
        if (!videoId || !active()) return null;
        const got = speculative && native.prefetch ? await native.prefetch(videoId) : await native.resolve(videoId);
        if (!got?.url) return null;
        const codec = String(got.codec || '').toUpperCase();
        return {
            url: got.url,
            isDash: false,
            format: { codec: codec === 'M4A' ? 'AAC' : codec || null, sampleRate: null, bitDepth: null, bitrate: Number(got.bitrate) ? Number(got.bitrate) * 1000 : null },
            resolvedQuality: 'HIGH',
        };
    } catch {
        return null;
    }
}

/** Songs in a row that may fail before playback stops instead of skipping again. */
const MAX_UNPLAYABLE_SKIPS = 4;

/** Shown by PlayerNotices with the app's own dialog (this provider sits outside it). */
function notice(title: string, message: string, icon: string) {
    DeviceEventEmitter.emit('GroovixPlayerNotice', { title, message, icon });
}

// Request Android's foreground service in the play handler, before even a
// catalogue match. Older APKs only have the untitled keep-alive method.
function protectPlayback(track: Track) {
    const native = NativeModules.ApkInstaller;
    if (native?.beginPlayback) native.beginPlayback(track.title);
    else native?.startKeepAlive?.();
}
/** Fresh-stream retries for a song that fails after it has started playing. */
const MAX_MIDSONG_RETRIES = 2;
/** A stream that moves nowhere for this long is dead: get a new one. */
const STALL_TIMEOUT_MS = 12000;
/** How long a stream fetched ahead of time is trusted (signed URLs expire). */
const PREFETCH_TTL_MS = 4 * 60 * 1000;
/** Near the end of a song, the next one's stream is fetched again if it is older than this. */
const PREFETCH_REFRESH_AT_S = 60;
const PREFETCH_REFRESH_AGE_MS = 2 * 60 * 1000;
const RADIO_QUEUE_TARGET = 25;
const RADIO_SEEDS_PER_REFILL = 3;

export type StreamQuality = 'HI_RES_LOSSLESS' | 'LOSSLESS' | 'HIGH' | 'LOW';

function coverMetadata(currentTrack: Track) {
    const artist = currentTrack.artist?.name || '';
    const cover = currentTrack.album?.cover || currentTrack.coverUrl;
    const uri = cover && (cover.startsWith('content://') ? cover : API.getCoverUrl(cover, 640));
    return {
        title: currentTrack.title || '',
        artist,
        subtitle: currentTrack.album?.title || '',
        description: artist,
        imageUri: uri?.startsWith('/') ? 'file://' + uri : uri || undefined,
    };
}

type Prepared = { queued: Track; resolved: Track; quality: StreamQuality; at: number; data: StreamData };

// Formats the REAL, ffprobe-verified format of what's actually playing into a short label
// (e.g. "FLAC 16-bit/44.1kHz", "MP3 44.1kHz"). Returns null when the format isn't known
// yet - callers must show a neutral placeholder in that case and never a *claimed* quality,
// so the badge only ever states what we've actually verified is playing.
export function formatVerifiedQuality(vf: VerifiedFormat | null): string | null {
    if (!vf || !vf.codec) return null;
    const codec = vf.codec.toUpperCase();
    const khz = vf.sampleRate ? `${vf.sampleRate / 1000}kHz` : '';
    const lossless = codec === 'FLAC' || codec === 'ALAC' || codec === 'WAV' || codec === 'AIFF';
    if (lossless) {
        // Bit depth is meaningful for lossless — show it when ffprobe reported it.
        const bits = vf.bitDepth ? `${vf.bitDepth}-bit` : '';
        const specs = [bits, khz].filter(Boolean).join('/');
        return specs ? `${codec} ${specs}` : codec;
    }
    // Lossy (MP3/AAC): bit depth is meaningless, don't fabricate it.
    const nominalKbps = vf.bitrate ? Math.max(32, Math.round(vf.bitrate / 32000) * 32) : null;
    const bitrate = nominalKbps ? `${nominalKbps}kbps` : '';
    const specs = [bitrate, khz].filter(Boolean).join('/');
    return specs ? `${codec} ${specs}` : codec;
}

interface PlayerContextType {
    currentTrack: Track | null;
    isPlaying: boolean;
    isBuffering: boolean;
    duration: number;
    volume: number;
    quality: StreamQuality;
    playTrack: (track: Track, startAt?: number, livePosition?: () => number | undefined) => void;
    playPlaylist: (tracks: Track[], startIndex?: number) => void;
    togglePlayPause: () => void;
    seek: (time: number) => void;
    setVolume: (vol: number) => void;
    setQuality: (q: StreamQuality) => void;
    // Skip to the next track. With no arg: advances through the queue → auto-recommendations.
    // With a track: jumps straight to it (and remembers the current one in history).
    playNext: (track?: Track) => void;
    // Go back to the previously played track (from history); restarts current if none.
    playPrevious: () => void;
    // User-managed "up next" queue. These play (in order) before auto-recommendations.
    queue: Track[];
    // Actual playback order shown to the user: explicit queue first, then radio picks.
    upNext: Track[];
    /** Tracks already played this session, newest first. */
    history: Track[];
    /** Adds the next related station to AutoPlay (endless list). */
    loadMoreUpNext: () => void;
    isLoadingRecommendations: boolean;
    // Starts an item from the displayed Up Next list and preserves everything after it.
    playFromUpNext: (index: number) => void;
    addToQueue: (track: Track) => void;
    removeFromQueue: (index: number) => void;
    /** Reorders the explicit queue (drag-to-reorder). */
    moveInQueue: (from: number, to: number) => void;
    /** Puts a track at the front of the explicit queue ("Play next"). */
    playNextInQueue: (track: Track) => void;
    clearQueue: () => void;
    // Repeat: 'off' → advance normally, 'one' → replay current, 'all' → same as off but
    // the auto-recommender keeps it going forever (never stops).
    repeatMode: 'off' | 'one' | 'all';
    cycleRepeat: () => void;
    // Shuffle only affects how the auto-recommendation pool is ordered; the explicit user
    // queue always plays in the order it was added.
    shuffle: boolean;
    toggleShuffle: () => void;
    // Real, ffprobe-verified format of the currently playing lucida stream (null for other sources).
    verifiedFormat: VerifiedFormat | null;
    // Live status of an in-progress lucida rip+download (null once done/for other sources).
    lucidaProgress: { bytesWritten: number; totalBytes: number | null; startedAt: number } | null;
    // True when we gave up waiting on lucida (stuck at 0 bytes past the timeout) and fell
    // back to playing the same track from the original Tidal/Audiomack source instead.
    usingFallback: boolean;
    // When set, this overrides the default "autoplay a similar song" behaviour at
    // track end. Returning true means "handled" (skip personal autoplay). The jam
    // uses this so the room advances through the shared queue instead of a playlist.
    setOnTrackEnd: (fn: (() => boolean) | null) => void;
}

const PlayerContext = createContext<PlayerContextType>({
    currentTrack: null,
    isPlaying: false,
    isBuffering: false,
    duration: 0,
    volume: 0.7,
    quality: 'LOSSLESS',
    playTrack: () => { },
    playPlaylist: () => { },
    togglePlayPause: () => { },
    seek: () => { },
    setVolume: () => { },
    setQuality: () => { },
    playNext: () => { },
    playPrevious: () => { },
    queue: [],
    upNext: [],
    history: [],
    loadMoreUpNext: () => { },
    isLoadingRecommendations: false,
    playFromUpNext: () => { },
    addToQueue: () => { },
    removeFromQueue: () => { },
    moveInQueue: () => { },
    playNextInQueue: () => { },
    clearQueue: () => { },
    repeatMode: 'off',
    cycleRepeat: () => { },
    shuffle: false,
    toggleShuffle: () => { },
    setOnTrackEnd: () => { },
    verifiedFormat: null,
    lucidaProgress: null,
    usingFallback: false,
});

export const usePlayer = () => useContext(PlayerContext);

type PlayerSummaryContextType = Pick<PlayerContextType,
    'currentTrack' | 'isPlaying' | 'quality' | 'playTrack' | 'playPlaylist' | 'togglePlayPause'
    | 'setQuality' | 'addToQueue' | 'playNextInQueue'
>;

const PlayerSummaryContext = createContext<PlayerSummaryContextType>({
    currentTrack: null,
    isPlaying: false,
    quality: 'LOSSLESS',
    playTrack: () => { },
    playPlaylist: () => { },
    togglePlayPause: () => { },
    setQuality: () => { },
    addToQueue: () => { },
    playNextInQueue: () => { },
});

// Screens that do not display live progress use this narrower context. This prevents
// large lists such as Home from re-rendering every time the audio clock advances.
export const usePlayerSummary = () => useContext(PlayerSummaryContext);

// The Android Activity owns navigation. A second, application-context surface
// in the same JS runtime owns the one PlayerProvider, including its queue and
// Video ref. Reopening only subscribes to the existing contexts.
type Snapshot = { session: number; player: PlayerContextType; summary: PlayerSummaryContextType };
let snapshot: Snapshot | null = null;
const subscribers = new Set<() => void>();
function subscribePlayer(listener: () => void) {
    subscribers.add(listener);
    return () => { subscribers.delete(listener); };
}
function PublishPlayer({ session }: { session: number }) {
    const player = usePlayer();
    const summary = usePlayerSummary();
    React.useLayoutEffect(() => {
        snapshot = { session, player, summary };
        subscribers.forEach(listener => listener());
    }, [session, player, summary]);
    React.useLayoutEffect(() => () => {
        if (snapshot?.session === session) snapshot = null;
    }, [session]);
    return null;
}

export function PlaybackSurface({ session }: { session: number }) {
    return <PlayerProvider><PublishPlayer session={session} /></PlayerProvider>;
}

function PlayerSubscription({ children }: { children: React.ReactNode }) {
    const [session, setSession] = useState<number>();
    const state = React.useSyncExternalStore(subscribePlayer, () => snapshot);
    useEffect(() => {
        NativeModules.ApkInstaller.ensurePlayerSurface().then(setSession);
    }, []);
    if (!state || state.session !== session) return null;
    return (
        <PlayerSummaryContext.Provider value={state.summary}>
            <PlayerContext.Provider value={state.player}>{children}</PlayerContext.Provider>
        </PlayerSummaryContext.Provider>
    );
}

// iOS and older native builds still mount the provider in the normal tree.
export const AppPlayerProvider = NativeModules.ApkInstaller?.ensurePlayerSurface ? PlayerSubscription : PlayerProvider;

export function PlayerProvider({ children }: { children: React.ReactNode }) {
    const videoRef = useRef<VideoRef>(null);
    const [currentTrack, setCurrentTrack] = useState<Track | null>(null);
    const [isPlaying, setIsPlaying] = useState(false);
    const [isBuffering, setIsBuffering] = useState(false);
    const [duration, setDuration] = useState(0);
    const [volume, setVolumeState] = useState(0.7);
    const [quality, setQualityState] = useState<StreamQuality>('LOSSLESS');
    const [streamUrl, updateStreamUrl] = useState<string | null>(null);
    const [verifiedFormat, setVerifiedFormat] = useState<VerifiedFormat | null>(null);
    const [lucidaProgress, setLucidaProgress] = useState<{ bytesWritten: number; totalBytes: number | null; startedAt: number } | null>(null);
    const [usingFallback, setUsingFallback] = useState(false);
    const [queue, setQueue] = useState<Track[]>([]);
    const [upNext, setUpNext] = useState<Track[]>([]);
    const [history, setHistory] = useState<Track[]>([]);
    // Every song played or suggested this session, for "Don't repeat songs".
    const sessionSeenRef = useRef<Set<number>>(new Set());
    const [repeatMode, setRepeatMode] = useState<'off' | 'one' | 'all'>('off');
    const [shuffle, setShuffle] = useState(false);
    const [autoplay, setAutoplay] = useState(() => appSettings().autoplay);
    const [isLoadingRecommendations, setIsLoadingRecommendations] = useState(false);

    const currentTimeRef = useRef(0);
    const pendingSeekRef = useRef<number | null>(null);
    const livePositionRef = useRef<(() => number | undefined) | undefined>(undefined);
    const seekInFlightRef = useRef(false);
    const seekGuardTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const streamRequestIdRef = useRef(0);
    // The next song's stream, fetched while the current one plays.
    const prefetchRef = useRef<Prepared | null>(null);
    const [warm, setWarm] = useState<{ queued: Track; uri: string; quality: StreamQuality } | null>(null);
    const preparedUris = useRef(new WeakMap<StreamData, string>());
    const prefetchPendingRef = useRef<{ queued: Track; quality: StreamQuality; claimed: boolean; promise: Promise<Prepared | null> } | null>(null);
    // The prepared stream of the song now starting, kept while a YouTube song is matched.
    const carriedRef = useRef<Prepared | null>(null);
    /** Hands over what was prepared for a queued song, joining the work if it is still running. */
    const takePrepared = useCallback((track: Track): Promise<Prepared | null> | null => {
        const cached = prefetchRef.current;
        if (cached?.queued === track && Date.now() - cached.at < PREFETCH_TTL_MS) {
            prefetchRef.current = null;
            return Promise.resolve(cached);
        }
        const pending = prefetchPendingRef.current;
        if (pending?.queued !== track || pending.quality !== qualityRef.current) return null;
        pending.claimed = true;
        prefetchPendingRef.current = null;
        return pending.promise;
    }, []);
    const prefetchFailedRef = useRef<{ queued: Track; at: number } | null>(null);
    // The preference and the confirmed quality of this track are separate. A
    // per-track fallback must not silently downgrade the next track as well.
    const qualityRef = useRef<StreamQuality>('LOSSLESS');
    const resolvedQualityRef = useRef<StreamQuality>('LOSSLESS');
    // Keep the user's requested transport state separate from ExoPlayer's transient
    // callbacks. Replacing a stream briefly reports "paused" while the new source loads;
    // that must not undo a play tap or leave a quality switch paused.
    const desiredPlayingRef = useRef(false);
    const sourceLoadedRef = useRef(false);
    const streamReloadingRef = useRef(false);
    const streamReloadGuardTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const lastTransportIntentAtRef = useRef(0);
    const onTrackEndRef = useRef<(() => boolean) | null>(null);
    const setStreamUrl = useCallback((url: string | null) => {
        updateStreamUrl(url);
        // Send the command directly to the existing Android player even if Fabric
        // has deferred the next render. Never bypass the initial Jam seek.
        const player = videoRef.current;
        const track = currentTrackRef.current;
        if (!url || !track || !player || AppState?.currentState !== 'background'
            || !desiredPlayingRef.current || livePositionRef.current || pendingSeekRef.current) return;
        try {
            player.setSource({
                uri: url,
                ...(/\.mpd(?:[?#]|$)/i.test(url) ? { type: 'mpd' as const } : {}),
                metadata: coverMetadata(track),
            });
            player.resume();
        } catch { /* The normal source prop still applies if the view was detached. */ }
    }, []);
    const lucidaPollRef = useRef<ReturnType<typeof setInterval> | null>(null);
    const lucidaFallbackTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const lucidaBytesRef = useRef(0);
    const currentTrackRef = useRef<Track | null>(null);
    // The <Video> element reloads only when its URI changes. A new stream with
    // the same URI as the one held (a repeat, a quality switch, a fallback that
    // returns the same address, the same manifest path) would be silently
    // ignored and leave a spinner forever, so it gets a fragment: a different
    // URI to the player, the same request to the network or the file system.
    const heldUrlRef = useRef<string | null>(null);
    const lastUrlRef = useRef<string | null>(null);
    const playerGenerationRef = useRef(0);
    const streamGenRef = useRef(0);
    const manifestSeqRef = useRef(0);
    const freshUrl = (url: string) => (url.split('#')[0] === lastUrlRef.current?.split('#')[0])
        ? `${url.split('#')[0]}#g=${++streamGenRef.current}` : url;
    const lucidaRetriesRef = useRef(0);
    const previewRecoveryAttemptedRef = useRef(false);
    const directTidalDashUrlRef = useRef<string | null>(null);
    const tidalProxyAttemptedRef = useRef(false);
    // Queue + history live in refs (read inside async advance logic without stale closures);
    // the `queue` state above mirrors queueRef purely so the UI re-renders.
    const queueRef = useRef<Track[]>([]);
    // The playlist being played, in its own order, so Repeat All can start it over.
    const playlistRef = useRef<Track[]>([]);
    // The queue's order before shuffle was turned on, to put it back.
    const unshuffledRef = useRef<Track[] | null>(null);
    const historyRef = useRef<Track[]>([]);            // stack of previously-played tracks
    const autoQueueRef = useRef<Track[]>([]);          // algorithm-generated recommendations
    const recentIdsRef = useRef<number[]>([]);         // last ~40 played ids, to avoid repeats
    const repeatModeRef = useRef<'off' | 'one' | 'all'>('off');
    const shuffleRef = useRef(false);
    const loggedPlay = useRef(-1);
    const playSessionRef = useRef(0);
    const advanceTokenRef = useRef(0);
    const midSongRetriesRef = useRef(0);
    // Set at a song's natural end until the next stream loads.
    const endedRef = useRef(false);
    const radioGenerationRef = useRef(0);
    const radioRequestRef = useRef<{ session: number; generation: number; promise: Promise<void> } | null>(null);
    const fallbackRequestRef = useRef<number | null>(null);
    const fallbackStageRef = useRef<'monochrome' | 'youtube' | 'other' | null>(null);
    /** Track whose Monochrome stream just failed, so it is not offered again. */
    const monochromeBlockedRef = useRef<number | null>(null);

    useEffect(() => {
        let active = true;
        getPrefs().then(prefs => {
            const saved = prefs?.streamingQuality;
            if (!active || !saved || currentTrackRef.current) return;
            qualityRef.current = saved;
            resolvedQualityRef.current = saved;
            setQualityState(saved);
        });
        return () => { active = false; };
    }, []);

    const setQualityRef = useRef<(q: StreamQuality) => void>(() => {});
    useEffect(() => {
        let onWifi = true;
        let active = true;
        let appliedQuality: StreamQuality | null = null;
        const apply = () => {
            if (!active) return;
            const settings = appSettings();
            const configuredQuality = onWifi ? settings.qualityWifi : settings.qualityMobile;
            if (configuredQuality === appliedQuality) return;
            appliedQuality = configuredQuality;
            setQualityRef.current(configuredQuality);
        };
        const unsubscribeNet = NetInfo.addEventListener(state => {
            const wifi = state.type !== 'cellular';
            if (wifi !== onWifi) { onWifi = wifi; apply(); }
        });
        NetInfo.fetch().then(state => { onWifi = state.type !== 'cellular'; return loadAppSettings(); }).then(apply).catch(() => {});
        const unsubscribeSettings = subscribeAppSettings(apply);
        return () => { active = false; unsubscribeNet(); unsubscribeSettings(); };
    }, []);

    const clearRadioRequest = useCallback(() => {
        if (!radioRequestRef.current) return;
        radioRequestRef.current = null;
        setIsLoadingRecommendations(false);
    }, []);
    const syncUpNext = useCallback(() => {
        setUpNext([...queueRef.current, ...autoQueueRef.current]);
    }, []);
    const syncQueue = useCallback((next: Track[]) => {
        queueRef.current = next;
        setQueue(next);
        syncUpNext();
    }, [syncUpNext]);
    useEffect(() => {
        let enabled = appSettings().autoplay;
        setAutoplay(enabled);
        return subscribeAppSettings(settings => {
            if (enabled === settings.autoplay) return;
            enabled = settings.autoplay;
            radioGenerationRef.current += 1;
            clearRadioRequest();
            if (!enabled) {
                autoQueueRef.current = [];
                syncUpNext();
            }
            setAutoplay(enabled);
        });
    }, [clearRadioRequest, syncUpNext]);
    const rememberPlayed = useCallback((t: Track) => {
        const ids = trackIds(t);
        recentIdsRef.current = [...ids, ...recentIdsRef.current.filter(id => !ids.includes(id))].slice(0, 40);
    }, []);
    // A song no source can play skips to the next one instead of stopping the music.
    const skipUnplayableRef = useRef<() => void>(() => {});
    const unplayableSkipsRef = useRef(0);
    // The song the listener tapped themselves: if it can't play, say so rather
    // than quietly playing a different song in its place.
    const pickedTrackIdRef = useRef<number | null>(null);
    // A timeout can be delivered after AppState has already returned to active.
    // Remember the interruption across matching, provider fallbacks and onLoad.
    const loadingRef = useRef<{ backgrounded: boolean; retried: boolean } | null>(null);
    const retryLoadRef = useRef<(track: Track) => void>(() => {});
    useEffect(() => {
        const sub = AppState.addEventListener('change', state => {
            if (state !== 'active' && loadingRef.current) loadingRef.current.backgrounded = true;
        });
        return () => sub.remove();
    }, []);

    const stopPlayback = useCallback(() => {
        desiredPlayingRef.current = false;
        // A rapid Stop/Play can be batched into one render. Never reuse the
        // native view that was synchronously released by the terminal stop.
        playerGenerationRef.current += 1;
        heldUrlRef.current = null;
        loadingRef.current = null;
        sourceLoadedRef.current = false;
        streamReloadingRef.current = false;
        if (streamReloadGuardTimerRef.current) clearTimeout(streamReloadGuardTimerRef.current);
        if (seekGuardTimerRef.current) clearTimeout(seekGuardTimerRef.current);
        setStreamUrl(null);
        setIsBuffering(false);
        setIsPlaying(false);
        NativeModules.ApkInstaller?.stopKeepAlive?.();
    }, []);

    const skipUnplayable = useCallback(() => {
        if (!desiredPlayingRef.current) return false;
        const current = currentTrackRef.current;
        const load = loadingRef.current;
        if (current && load && !load.retried && (load.backgrounded || AppState?.currentState === 'background')) {
            load.retried = true;
            retryLoadRef.current(current);
            return true;
        }
        if (current && pickedTrackIdRef.current === current.id) {
            pickedTrackIdRef.current = null;
            const session = playSessionRef.current;
            const requestId = streamRequestIdRef.current;
            const stillCurrent = () => session === playSessionRef.current && requestId === streamRequestIdRef.current;
            // No connection is not "song not found": say which it is.
            NetInfo.fetch().then(state => {
                if (!stillCurrent()) return;
                if (state.isConnected === false || state.isInternetReachable === false) {
                    notice('No internet connection', `Connect to the internet to play "${current.title}".`, 'cloud-offline-outline');
                } else {
                    notice('Song not available', `"${current.title}" can't be played right now. Try another version of it.`, 'musical-notes-outline');
                }
            }).catch(() => {
                if (stillCurrent()) notice('Song not available', `"${current.title}" can't be played right now.`, 'musical-notes-outline');
            });
            return false;
        }
        if (unplayableSkipsRef.current >= MAX_UNPLAYABLE_SKIPS) return false;
        unplayableSkipsRef.current += 1;
        skipUnplayableRef.current();
        return true;
    }, []);

    const stopLucidaPoll = useCallback(() => {
        if (lucidaPollRef.current) { clearInterval(lucidaPollRef.current); lucidaPollRef.current = null; }
        if (lucidaFallbackTimerRef.current) { clearTimeout(lucidaFallbackTimerRef.current); lucidaFallbackTimerRef.current = null; }
    }, []);

    const setOnTrackEnd = useCallback((fn: (() => boolean) | null) => {
        onTrackEndRef.current = fn;
    }, []);

    const resolveStream = async (data: StreamData, trackId: number): Promise<string> => {
        const existing = preparedUris.current.get(data);
        if (existing) return existing;
        if (data.isDash && data.dashXml) {
            // One file per request: a late, obsolete request must never overwrite
            // the manifest the current stream is reading.
            const mpdPath = `${RNFS.TemporaryDirectoryPath}/stream_${trackId}_${++manifestSeqRef.current}.mpd`;
            await RNFS.writeFile(mpdPath, data.dashXml, 'utf8');
            preparedUris.current.set(data, `file://${mpdPath}`);
            return `file://${mpdPath}`;
        }
        return data.url;
    };

    // Credential-free fallback for a temporarily unavailable primary source. It only
    // accepts a strong title + artist match, so a similar title cannot play the wrong song.
    const fallbackToDefaultSource = useCallback(async (track: Track, requestId = streamRequestIdRef.current, skipYouTube = false) => {
        if (requestId !== streamRequestIdRef.current || (fallbackRequestRef.current === requestId && !skipYouTube)) return;
        // Its own id, so a late answer from the stream it replaces can't win.
        requestId = ++streamRequestIdRef.current;
        fallbackRequestRef.current = requestId;
        sourceLoadedRef.current = false;
        pendingSeekRef.current = currentTimeRef.current > 0 ? currentTimeRef.current : null;
        stopLucidaPoll();
        setLucidaProgress(null);
        setUsingFallback(true);
        setStreamUrl(null);
        setVerifiedFormat(null);
        setIsBuffering(true);
        try {
            const ready = carriedRef.current ?? prefetchRef.current;
            carriedRef.current = null;
            const readyData = ready && ready.resolved.id === track.id && ready.resolved.ytVideoId === track.ytVideoId
                && Date.now() - ready.at < PREFETCH_TTL_MS ? ready.data : null;
            if (readyData && prefetchRef.current === ready) prefetchRef.current = null;
            // Monochrome and YouTube are raced rather than tried in turn, so a
            // song Monochrome does not carry costs no extra wait. Monochrome
            // wins when it has one, because it answers with a direct FLAC.
            const [mono, yt] = await Promise.all([
                readyData || monochromeBlockedRef.current === track.id ? null : monochromeStream(track).catch(() => null),
                skipYouTube ? null : readyData ?? youTubeStream(track, () => requestId === streamRequestIdRef.current),
            ]);
            const data = mono ?? yt ?? (await API.getFreeFallbackStream(track));
            if (requestId !== streamRequestIdRef.current) return;
            fallbackStageRef.current = mono ? 'monochrome' : yt ? 'youtube' : 'other';
            if (!data) throw new Error('No matching free fallback is available');
            const url = await resolveStream(data, track.id);
            if (requestId !== streamRequestIdRef.current) return;
            if (data.format) setVerifiedFormat({ ...data.format, channels: 2, bytes: 0 });
            if (data.resolvedQuality) {
                resolvedQualityRef.current = data.resolvedQuality;
                setQualityState(data.resolvedQuality);
            }
            setStreamUrl(freshUrl(url));
        } catch {
            if (requestId !== streamRequestIdRef.current) return;
            setIsBuffering(false);
            streamReloadingRef.current = false;
            if (streamReloadGuardTimerRef.current) clearTimeout(streamReloadGuardTimerRef.current);
            if (skipUnplayable()) return;
            stopPlayback();
        }
    }, [stopLucidaPoll, skipUnplayable, stopPlayback]);

    const fetchStream = useCallback(async (track: Track, q: StreamQuality) => {
        const requestId = ++streamRequestIdRef.current;
        fallbackRequestRef.current = null;
        fallbackStageRef.current = null;
        sourceLoadedRef.current = false;
        try {
            currentTrackRef.current = track;
            lucidaRetriesRef.current = 0;
            seekInFlightRef.current = false;
            if (seekGuardTimerRef.current) clearTimeout(seekGuardTimerRef.current);
            if (streamReloadGuardTimerRef.current) clearTimeout(streamReloadGuardTimerRef.current);
            streamReloadingRef.current = true;
            setIsBuffering(true);
            setStreamUrl(null);
            setVerifiedFormat(null);
            stopLucidaPoll();
            setLucidaProgress(null);
            setUsingFallback(false);
            directTidalDashUrlRef.current = null;
            tidalProxyAttemptedRef.current = false;
            lucidaBytesRef.current = 0;
            if (track.localPath) {
                const local = track.localPath.startsWith('file://') ? track.localPath : `file://${track.localPath}`;
                setStreamUrl(freshUrl(local));
                setIsBuffering(false);
                return;
            }
            // Every track resolves through the Tidal manifest now. The old
            // route was a rip on our own VPS, which has been reporting
            // "downloading" at zero bytes and then 500ing — it only ever added a
            // wait before failing, so it is gone rather than kept as a fallback.
            // Use the stream fetched ahead of time for this song when it's still fresh.
            const carried = carriedRef.current;
            carriedRef.current = null;
            const ready = carried ?? await takePrepared(track);
            if (requestId !== streamRequestIdRef.current) return;
            const sameTrack = ready?.resolved.id === track.id && ready.resolved.source === track.source
                && ready.resolved.providerId === track.providerId && ready.resolved.ytVideoId === track.ytVideoId;
            const data = ready && sameTrack && ready.quality === q && Date.now() - ready.at < PREFETCH_TTL_MS
                ? ready.data : await API.getTrackStreamData(track, q);
            if (requestId !== streamRequestIdRef.current) return;
            if (/^https?:\/\/.*\.mpd(?:\?|$)/i.test(data.url)) {
                directTidalDashUrlRef.current = data.url;
            }
            const url = await resolveStream(data, track.id);
            if (requestId !== streamRequestIdRef.current) return;
            if (data.format) {
                setVerifiedFormat({ ...data.format, channels: 2, bytes: 0 });
            }
            if (track.source !== 'audius' && data.resolvedQuality) {
                resolvedQualityRef.current = data.resolvedQuality;
                setQualityState(data.resolvedQuality);
            }
            setStreamUrl(freshUrl(url));
        } catch (e: any) {
            if (requestId !== streamRequestIdRef.current) return;
            console.log('Stream error:', e);
            // API already tried every compatible tier, including LOSSLESS.
            // Do not replay that whole expensive provider chain a second time.
            if (track.source !== 'audius') {
                void fallbackToDefaultSource(track, requestId);
            } else {
                setIsBuffering(false);
                streamReloadingRef.current = false;
                if (streamReloadGuardTimerRef.current) clearTimeout(streamReloadGuardTimerRef.current);
                if (skipUnplayable()) return;
                stopPlayback();
            }
        }
    }, [fallbackToDefaultSource, stopLucidaPoll, skipUnplayable, takePrepared, stopPlayback]);

    // Core "start playing this track". recordHistory=false when we're navigating *into*
    // history (previous button) or replaying (repeat-one), so we don't re-push and loop.
    const listenStartedAtRef = useRef(Date.now());
    const listenedMsRef = useRef(0);
    const lastProgressRef = useRef(0);

    // While a YouTube song is being matched, the song that was playing before it.
    const resolvingFromRef = useRef<Track | null | undefined>(undefined);
    const startTrackRef = useRef<(track: Track, startAt?: number, recordHistory?: boolean, matched?: boolean, retry?: boolean) => void>(() => {});

    const startTrack = useCallback((track: Track, startAt: number = 0, recordHistory: boolean = true, matched = false, retry = false) => {
        if (!matched && !retry) {
            livePositionRef.current = undefined;
            protectPlayback(track);
            loadingRef.current = { backgrounded: AppState?.currentState === 'background', retried: false };
        }
        endedRef.current = false;
        if (!matched) carriedRef.current = null;
        clearRadioRequest();
        // A YouTube song shows straight away and is matched to its playable
        // recording only now that it is about to play, as BitChord does.
        if (isYouTubeOnly(track) && !matched) {
            const session = ++playSessionRef.current;
            if (resolvingFromRef.current === undefined) resolvingFromRef.current = currentTrackRef.current;
            currentTrackRef.current = track;
            streamRequestIdRef.current += 1;
            sourceLoadedRef.current = false;
            setCurrentTrack(track);
            desiredPlayingRef.current = true;
            setIsPlaying(true);
            setIsBuffering(true);
            setStreamUrl(null);
            playbackClock.set(startAt);
            currentTimeRef.current = startAt;
            pendingSeekRef.current = startAt > 0 ? startAt : null;
            setDuration(0);
            // Already matched ahead of time (or being matched now): use that.
            const prepared = takePrepared(track);
            const matching = prepared
                ? prepared.then(got => {
                    if (!got) return resolveYouTubeTrack(track);
                    if (playSessionRef.current === session) carriedRef.current = got;
                    return isYouTubeOnly(got.resolved) ? null : got.resolved;
                })
                : resolveYouTubeTrack(track);
            matching.catch(() => null).then(real => {
                if (playSessionRef.current !== session) return;
                // No catalogue match: try the song through the free fallback sources.
                // Keep the title, artist and cover that were tapped so the player doesn't
                // flicker to the catalogue's wording; only the audio source changes.
                const shown = real ? { ...real, title: track.title, artist: track.artist, coverUrl: track.coverUrl, album: { ...real.album, cover: track.album?.cover || real.album?.cover } } : { ...track };
                if (pickedTrackIdRef.current === track.id) pickedTrackIdRef.current = shown.id;
                if (!desiredPlayingRef.current) {
                    currentTrackRef.current = shown;
                    resolvingFromRef.current = undefined;
                    setCurrentTrack(shown);
                    return;
                }
                startTrackRef.current(shown, pendingSeekRef.current ?? startAt, recordHistory, true, retry);
            });
            return;
        }
        playSessionRef.current += 1;
        midSongRetriesRef.current = 0;
        const outgoing = resolvingFromRef.current !== undefined ? resolvingFromRef.current : currentTrackRef.current;
        resolvingFromRef.current = undefined;
        // Replay's log: what was actually heard of the outgoing track.
        if (outgoing && !retry) {
            recordListening(outgoing, listenStartedAtRef.current, listenedMsRef.current).catch(() => undefined);
            scrobbleIfHeard(appSettings().listenBrainzToken, outgoing, listenStartedAtRef.current, listenedMsRef.current);
        }
        trackIds(track).forEach(id => sessionSeenRef.current.add(id));
        if (!retry) sendNowPlaying(appSettings().listenBrainzToken, track);
        listenStartedAtRef.current = Date.now();
        listenedMsRef.current = 0;
        lastProgressRef.current = startAt;
        if (recordHistory && outgoing && outgoing.id !== track.id) {
            historyRef.current = [outgoing, ...historyRef.current].slice(0, 50);
            setHistory(historyRef.current);
        }
        rememberPlayed(track);
        if (!retry) recordPlayedTrack(track).catch(() => undefined);
        setCurrentTrack(track);
        desiredPlayingRef.current = true;
        lastTransportIntentAtRef.current = Date.now();
        setIsPlaying(true);
        playbackClock.set(startAt);
        setDuration(0);
        previewRecoveryAttemptedRef.current = false;
        currentTimeRef.current = startAt;
        // onLoad seeks to a pending position once the stream is ready (used for jam late-join sync).
        pendingSeekRef.current = startAt > 0 ? startAt : null;
        if (isYouTubeOnly(track)) {
            currentTrackRef.current = track;
            void fallbackToDefaultSource(track, ++streamRequestIdRef.current);
        } else {
            fetchStream(track, qualityRef.current);
        }
    }, [clearRadioRequest, fetchStream, fallbackToDefaultSource, rememberPlayed, takePrepared]);
    startTrackRef.current = startTrack;
    retryLoadRef.current = track => {
        prefetchRef.current = null;
        pendingSeekRef.current = currentTimeRef.current || null;
        previewRecoveryAttemptedRef.current = false;
        if (isYouTubeOnly(track)) startTrack(track, currentTimeRef.current, false, false, true);
        else void fetchStream(track, qualityRef.current);
    };

    const playTrack = useCallback((track: Track, startAt: number = 0, livePosition?: () => number | undefined) => {
        pickedTrackIdRef.current = track.id;
        playlistRef.current = [];
        autoQueueRef.current = [];
        syncUpNext();
        startTrack(track, startAt, true);
        livePositionRef.current = livePosition;
    }, [startTrack, syncUpNext]);

    const playPlaylist = useCallback((tracks: Track[], startIndex = 0) => {
        if (!Number.isInteger(startIndex) || startIndex < 0 || !tracks[startIndex]) return;
        pickedTrackIdRef.current = tracks[startIndex].id;
        autoQueueRef.current = [];
        playlistRef.current = tracks.slice();
        unshuffledRef.current = null;
        let rest = shuffleRef.current ? tracks.filter((_, index) => index !== startIndex) : tracks.slice(startIndex + 1);
        if (shuffleRef.current) {
            unshuffledRef.current = rest;
            rest = shuffled(rest);
        }
        syncQueue(rest);
        startTrack(tracks[startIndex], 0, true);
    }, [startTrack, syncQueue]);

    const togglePlayPause = useCallback(() => {
        const next = !desiredPlayingRef.current;
        activity(next ? 'resume' : 'pause');
        if (!next) advanceTokenRef.current += 1;
        const track = currentTrackRef.current;
        if (next && !track) return;
        if (next && track && (endedRef.current || !sourceLoadedRef.current)) {
            pickedTrackIdRef.current = track.id;
            startTrack(track, endedRef.current ? 0 : currentTimeRef.current, false);
            return;
        }
        if (next && track) protectPlayback(track);
        if (!next && !sourceLoadedRef.current) {
            streamRequestIdRef.current += 1;
            videoRef.current?.pause();
            stopPlayback();
            return;
        }
        desiredPlayingRef.current = next;
        lastTransportIntentAtRef.current = Date.now();

        // Send the transport command straight to the native player. Updating the
        // React state as well keeps every control and the Android media session in sync.
        if (next) {
            if (sourceLoadedRef.current) videoRef.current?.resume();
        } else {
            videoRef.current?.pause();
            const native = NativeModules.ApkInstaller;
            if (native?.pauseKeepAlive) native.pauseKeepAlive();
            else native?.stopKeepAlive?.();
        }
        setIsPlaying(next);
    }, [startTrack, stopPlayback]);

    const seek = useCallback((time: number, activeDuration = duration) => {
        if (!currentTrackRef.current || !Number.isFinite(time)) return;
        livePositionRef.current = undefined;
        const target = Math.max(0, sourceLoadedRef.current && activeDuration > 0 ? Math.min(time, activeDuration) : time);
        playbackClock.set(target);
        currentTimeRef.current = target;
        if (!sourceLoadedRef.current) {
            pendingSeekRef.current = target;
            return;
        }
        seekInFlightRef.current = true;
        if (seekGuardTimerRef.current) clearTimeout(seekGuardTimerRef.current);
        videoRef.current?.seek(target);
        // Some containers do not emit onSeek. End the guard safely without allowing
        // a transient native pause to become the user's requested transport state.
        seekGuardTimerRef.current = setTimeout(() => {
            seekInFlightRef.current = false;
            if (!sourceLoadedRef.current) return;
            const shouldPlay = desiredPlayingRef.current;
            lastTransportIntentAtRef.current = Date.now();
            setIsPlaying(shouldPlay);
            if (shouldPlay) videoRef.current?.resume();
            else videoRef.current?.pause();
        }, 1500);
    }, [duration]);

    const setVolume = useCallback((v: number) => {
        setVolumeState(v);
    }, []);

    const setQuality = useCallback((q: StreamQuality) => {
        if (q === qualityRef.current && q === resolvedQualityRef.current) return;
        const track = currentTrackRef.current;
        qualityRef.current = q;
        void getPrefs().then(prefs => savePrefs({
            genres: prefs?.genres ?? [],
            artists: prefs?.artists ?? [],
            ...prefs,
            streamingQuality: q,
        }));
        // Fixed-quality sources keep their current audio. A match still in
        // progress will pick up the preference when it loads.
        if (!desiredPlayingRef.current || track?.localPath || track?.source === 'audius' || resolvingFromRef.current !== undefined) return;
        pendingSeekRef.current = currentTimeRef.current;
        if (track) fetchStream(track, q);
    }, [fetchStream]);
    setQualityRef.current = setQuality;

    const prefetchNextRef = useRef<(maxAgeMs: number) => void>(() => {});
    const onProgress = useCallback((data: any) => {
        if (!sourceLoadedRef.current || seekInFlightRef.current) return;
        // Audio is moving on the new source: stop treating paused events as stale,
        // so a pause from the notification in the first seconds is honoured.
        if (streamReloadingRef.current && data.currentTime > 0.5) {
            streamReloadingRef.current = false;
            if (streamReloadGuardTimerRef.current) clearTimeout(streamReloadGuardTimerRef.current);
        }
        // Only steady forward ticks count as listening; seeks and stalls do not.
        const delta = data.currentTime - lastProgressRef.current;
        if (delta > 0 && delta <= 2.5 && desiredPlayingRef.current && loggedPlay.current !== playSessionRef.current && currentTrackRef.current) {
            loggedPlay.current = playSessionRef.current;
            trackActivity('track_play', currentTrackRef.current);
        }
        if (delta > 0 && desiredPlayingRef.current) loadingRef.current = null;
        if (delta > 0 && delta <= 2.5) listenedMsRef.current += delta * 1000;
        lastProgressRef.current = data.currentTime;
        playbackClock.set(data.currentTime);
        currentTimeRef.current = data.currentTime;
        const left = Number(data.seekableDuration) - data.currentTime;
        if (left > 0 && left < PREFETCH_REFRESH_AT_S) prefetchNextRef.current(PREFETCH_REFRESH_AGE_MS);
    }, []);

    const onLoad = useCallback((data: any) => {
        if (!streamUrl || !desiredPlayingRef.current) return;
        sourceLoadedRef.current = true;
        unplayableSkipsRef.current = 0;
        endedRef.current = false;
        const loadedDuration = Number(data.duration) || 0;
        const activeTrack = currentTrackRef.current;
        // Some upstream manifests are codec-valid FLAC but contain only a
        // 30-second preview. Never present that as the requested full song.
        // Recover once through the exact-match public source, which reports
        // its real MP3 format and provides the complete track when available.
        // Only when the song is known to be much longer: real short tracks and
        // downloaded files are left alone.
        const expected = Number(activeTrack?.duration) || 0;
        if (
            loadedDuration > 0
            && loadedDuration <= 35
            && expected > loadedDuration + 20
            && !previewRecoveryAttemptedRef.current
            && activeTrack
            && !activeTrack.localPath
        ) {
            previewRecoveryAttemptedRef.current = true;
            if (activeTrack.localPath) {
                const onlineTrack = { ...activeTrack, localPath: undefined };
                currentTrackRef.current = onlineTrack;
                setCurrentTrack(onlineTrack);
                fetchStream(onlineTrack, qualityRef.current);
            } else {
                fallbackToDefaultSource(activeTrack);
            }
            return;
        }
        setDuration(loadedDuration);
        setIsBuffering(false);
        // Re-assert intent after a source replacement. ExoPlayer may emit a stale
        // paused callback while detaching the old source.
        setIsPlaying(desiredPlayingRef.current);
        if (streamReloadGuardTimerRef.current) clearTimeout(streamReloadGuardTimerRef.current);
        if (!desiredPlayingRef.current) {
            streamReloadingRef.current = false;
        } else {
            // ExoPlayer can deliver several delayed paused callbacks while replacing
            // a DASH preview with the full fallback. Keep the user's play intent
            // authoritative until the old decoder and AudioTrack are fully detached.
            streamReloadGuardTimerRef.current = setTimeout(() => {
                setIsPlaying(desiredPlayingRef.current);
                streamReloadingRef.current = false;
            }, 8000);
        }
        // Resolve a Jam join once, after matching and buffering. Starting at
        // the old poll position would require a second audible correction.
        const live = livePositionRef.current?.();
        livePositionRef.current = undefined;
        if (live !== undefined && Number.isFinite(live)) {
            pendingSeekRef.current = live > 1 ? live : null;
        }
        if (pendingSeekRef.current !== null) {
            const seekTo = pendingSeekRef.current;
            pendingSeekRef.current = null;
            seek(seekTo, loadedDuration);
        } else if (desiredPlayingRef.current) {
            videoRef.current?.resume();
        } else {
            videoRef.current?.pause();
        }
    }, [fallbackToDefaultSource, fetchStream, seek, streamUrl]);

    const onSeek = useCallback((data: { currentTime: number; seekTime: number }) => {
        if (!sourceLoadedRef.current) return;
        if (seekGuardTimerRef.current) clearTimeout(seekGuardTimerRef.current);
        const settledTime = Number.isFinite(data.currentTime) ? data.currentTime : data.seekTime;
        playbackClock.set(settledTime);
        currentTimeRef.current = settledTime;
        seekInFlightRef.current = false;

        // Seeking is a position change, not a play/pause instruction. Re-assert the
        // state the user had before the seek and reject the extractor's stale callback.
        const shouldPlay = desiredPlayingRef.current;
        lastTransportIntentAtRef.current = Date.now();
        setIsPlaying(shouldPlay);
        if (shouldPlay) videoRef.current?.resume();
        else videoRef.current?.pause();
    }, []);

    // ExoPlayer may have its own load-timeout shorter than lucida's server-side rip time,
    // so a fresh (still-downloading) track can error out before any bytes exist yet. Retry
    // reconnecting to the same tailing stream a few times rather than treating it as fatal.
    const onVideoError = useCallback(async (e: any) => {
        console.log('Audio error:', JSON.stringify(e));
        // While the next song resolves the old stream is only held; its errors don't count.
        if (!streamUrl || !desiredPlayingRef.current || endedRef.current || streamUrl !== heldUrlRef.current) return;
        sourceLoadedRef.current = false;
        // A song that was already playing is never skipped for an error (its URL
        // most likely expired): fetch a fresh stream and resume where it was.
        const failing = currentTrackRef.current;
        if (failing && currentTimeRef.current > 3 && midSongRetriesRef.current < MAX_MIDSONG_RETRIES) {
            midSongRetriesRef.current += 1;
            const requestId = streamRequestIdRef.current;
            pendingSeekRef.current = currentTimeRef.current;
            prefetchRef.current = null;
            setTimeout(() => {
                if (requestId !== streamRequestIdRef.current || currentTrackRef.current !== failing) return;
                fetchStream(failing, qualityRef.current);
            }, 350);
            return;
        }
        const track = currentTrackRef.current;
        const directDashUrl = directTidalDashUrlRef.current;
        if (track && directDashUrl && !tidalProxyAttemptedRef.current) {
            tidalProxyAttemptedRef.current = true;
            const requestId = streamRequestIdRef.current;
            streamReloadingRef.current = true;
            setIsBuffering(true);
            pendingSeekRef.current = currentTimeRef.current > 0 ? currentTimeRef.current : null;
            try {
                const manifest = await getTidalProxyDashManifest(directDashUrl);
                if (requestId !== streamRequestIdRef.current) return;
                if (manifest) {
                    const proxiedUrl = await resolveStream({ url: '', isDash: true, dashXml: manifest }, track.id);
                    if (requestId !== streamRequestIdRef.current) return;
                    setStreamUrl(null);
                    setTimeout(() => {
                        if (requestId === streamRequestIdRef.current) setStreamUrl(freshUrl(proxiedUrl));
                    }, 0);
                    return;
                }
            } catch (error) {
                console.log('TIDAL proxy fallback error:', error);
            }
            if (requestId === streamRequestIdRef.current) fallbackToDefaultSource(track, requestId);
            return;
        }
        if (track?.source === 'lucida' && lucidaPollRef.current && lucidaRetriesRef.current < 5) {
            lucidaRetriesRef.current += 1;
            const url = streamUrl;
            setStreamUrl(null);
            const requestId = streamRequestIdRef.current;
            setTimeout(() => {
                if (requestId === streamRequestIdRef.current) setStreamUrl(url);
            }, 2000);
            return;
        }
        // Progressive AAC/MP3 failures used to fall through without clearing
        // the spinner. Recover once, keep position, and stop cleanly if it fails.
        if (track && fallbackRequestRef.current !== streamRequestIdRef.current) {
            void fallbackToDefaultSource(track);
            return;
        }
        // The Monochrome link died: ask it once for the replacement it offers,
        // and if that fails too, leave this song to YouTube for the session.
        if (track && fallbackStageRef.current === 'monochrome') {
            fallbackStageRef.current = 'other';
            void (async () => {
                const replacement = await retryFailedStream(track).catch(() => null);
                if (replacement) {
                    fallbackStageRef.current = 'monochrome';
                    setStreamUrl(freshUrl(replacement.url));
                    return;
                }
                monochromeBlockedRef.current = track.id;
                void fallbackToDefaultSource(track);
            })();
            return;
        }
        // The YouTube stream itself failed (e.g. 403): JioSaavn is still left to try.
        if (track && fallbackStageRef.current === 'youtube') {
            fallbackStageRef.current = 'other';
            void fallbackToDefaultSource(track, streamRequestIdRef.current, true);
            return;
        }
        setIsBuffering(false);
        streamReloadingRef.current = false;
        if (skipUnplayable()) return;
        stopPlayback();
    }, [fallbackToDefaultSource, fetchStream, streamUrl, skipUnplayable, stopPlayback]);

    // A dropped connection gives no error: React Native's network client has no
    // timeouts, so the player would wait on it for ever. Treat it as a failure.
    const onVideoErrorRef = useRef(onVideoError);
    onVideoErrorRef.current = onVideoError;
    useEffect(() => {
        if (!isPlaying || !isBuffering || !streamUrl) return;
        const stuckAt = currentTimeRef.current;
        const timer = setTimeout(() => {
            if (desiredPlayingRef.current && currentTimeRef.current === stuckAt) void onVideoErrorRef.current({ error: 'stalled' });
        }, STALL_TIMEOUT_MS);
        return () => clearTimeout(timer);
    }, [isPlaying, isBuffering, streamUrl]);

    // Playback and the queue share one refill. Stop at the first useful batch
    // so an empty station cannot stall Next behind a long chain of lookups.
    const loadMoreUpNext = useCallback(async () => {
        const cur = currentTrackRef.current;
        if (!cur || !appSettings().autoplay || autoQueueRef.current.length >= RADIO_QUEUE_TARGET) return;
        const session = playSessionRef.current;
        const generation = radioGenerationRef.current;
        const pending = radioRequestRef.current;
        if (pending?.session === session && pending.generation === generation) return pending.promise;
        const request = (async () => {
            const beganWithoutExplicitQueue = queueRef.current.length === 0;
            const seenSeeds = new Set<string>();
            const seeds = [...autoQueueRef.current.slice(-2).reverse(), cur, ...queueRef.current.slice(-1), ...historyRef.current.slice(0, 3)]
                .filter(seed => {
                    const key = seed.ytVideoId || `${seed.source}:${seed.id}`;
                    if (seenSeeds.has(key)) return false;
                    seenSeeds.add(key);
                    return true;
                })
                .slice(0, RADIO_SEEDS_PER_REFILL);
            for (const seed of seeds) {
                const excluded = new Set([...trackIds(seed), ...trackIds(cur), ...recentIdsRef.current,
                    ...queueRef.current.flatMap(trackIds), ...autoQueueRef.current.flatMap(trackIds),
                    ...(appSettings().noRepeatInSession ? sessionSeenRef.current : [])]);
                const items = await getRadioRecommendations(seed, excluded, RADIO_QUEUE_TARGET).catch(() => []);
                if (playSessionRef.current !== session || radioGenerationRef.current !== generation || !appSettings().autoplay) return;
                if (beganWithoutExplicitQueue && queueRef.current.length > 0) return;
                if (!items.length) continue;

                const previous = autoQueueRef.current;
                const reserved = new Set([...trackIds(cur), ...recentIdsRef.current, ...queueRef.current.flatMap(trackIds)]);
                const fresh = items.filter(track => !appSettings().noRepeatInSession || !sessionSeenRef.current.has(track.id));
                const ordered = shuffleRef.current ? shuffled(fresh) : fresh;
                const next = appendRadioTracks(previous, ordered, reserved).slice(0, RADIO_QUEUE_TARGET);
                if (next.length !== previous.length || next.some((track, index) => track !== previous[index])) {
                    autoQueueRef.current = next;
                    syncUpNext();
                }
                const added = next.filter(track => !previous.includes(track));
                if (!added.length) continue;
                added.forEach(track => trackIds(track).forEach(id => sessionSeenRef.current.add(id)));
                return;
            }
        })().catch(() => { /* A later skip or track change can retry the refill. */ });
        radioRequestRef.current = { session, generation, promise: request };
        setIsLoadingRecommendations(true);
        try {
            await request;
        } finally {
            if (radioRequestRef.current?.promise === request) clearRadioRequest();
        }
    }, [clearRadioRequest, syncUpNext]);

    // Prepare the next songs as soon as a track starts. The next/skip button can then
    // react immediately instead of waiting for recommendation network calls on press.
    useEffect(() => {
        if (!autoplay || !currentTrack || resolvingFromRef.current !== undefined) return;
        if (autoQueueRef.current.length < 15) void loadMoreUpNext();
    }, [autoplay, currentTrack, loadMoreUpNext]);

    // Shared "what plays next" logic, used by both natural track-end and manual skip.
    // Priority: repeat-one → user queue → repeat-all playlist → auto-recommendations → stop.
    const advanceToNextTrack = useCallback(async (skippingUnplayable: boolean = false, manual: boolean = false) => {
        // Every call supersedes the one before it, so a Next pressed while an
        // earlier one is still fetching is never dropped.
        const token = ++advanceTokenRef.current;
        const session = playSessionRef.current;
        const stale = () => token !== advanceTokenRef.current || session !== playSessionRef.current;
        try {
        const cur = currentTrackRef.current;
        // Repeat One replays only when the song ends by itself; Next still moves on.
        if (repeatModeRef.current === 'one' && cur && !skippingUnplayable && !manual) { startTrack(cur, 0, false); return; }

        if (queueRef.current.length > 0) {
            const [next, ...rest] = queueRef.current;
            syncQueue(rest);
            startTrack(next, 0, true);
            return;
        }

        // Repeat All with a playlist: start the playlist over (before any radio).
        if (repeatModeRef.current === 'all' && playlistRef.current.length > 0) {
            const playlist = playlistRef.current;
            let order = playlist;
            if (shuffleRef.current) {
                const indices = shuffled(playlist.map((_, index) => index));
                order = indices.map(index => playlist[index]);
                unshuffledRef.current = playlist.filter((_, index) => index !== indices[0]);
            }
            const [first, ...rest] = order;
            syncQueue(rest);
            startTrack(first, 0, true);
            return;
        }

        // AutoPlay off: after your own queue, repeat-all or stop.
        if (!appSettings().autoplay) {
            if (repeatModeRef.current === 'all' && cur) { startTrack(cur, 0, false); return; }
            stopPlayback();
            return;
        }

        if (autoQueueRef.current.length === 0) {
            await loadMoreUpNext();
            if (stale()) return;
        }
        // A song can be explicitly queued while recommendations are loading.
        // Re-check that priority after awaiting, rather than skipping past it.
        if (queueRef.current.length > 0) {
            const [queued, ...rest] = queueRef.current;
            syncQueue(rest);
            startTrack(queued, 0, true);
            return;
        }
        const next = appSettings().autoplay ? autoQueueRef.current.shift() : undefined;
        syncUpNext();
        // The next track's effect refills using its own session token, so an
        // obsolete request cannot insert songs after a manual playlist switch.
        if (next) { startTrack(next, 0, true); return; }

        if (repeatModeRef.current === 'all' && cur) { startTrack(cur, 0, false); return; }
        stopPlayback();
        } catch {
            if (!stale()) stopPlayback();
        }
    }, [startTrack, syncQueue, syncUpNext, loadMoreUpNext, stopPlayback]);

    const playNext = useCallback((track?: Track) => {
        activity('next');
        // Manual skip shouldn't hand control to the jam owner — that's only for natural
        // end-of-track. A track arg jumps straight to it; otherwise advance the queue.
        if (track) { autoQueueRef.current = []; syncUpNext(); startTrack(track, 0, true); return; }
        advanceToNextTrack(false, true);
    }, [startTrack, advanceToNextTrack, syncUpNext]);
    skipUnplayableRef.current = () => { void advanceToNextTrack(true); };

    const playFromUpNext = useCallback((index: number) => {
        if (index < 0) return;

        const explicitCount = queueRef.current.length;
        if (index < explicitCount) {
            const selected = queueRef.current[index];
            if (!selected) return;
            // Skip the entries above the selected song, consume the selected song, and
            // retain both the explicit songs and Radio recommendations that follow it.
            syncQueue(queueRef.current.slice(index + 1));
            startTrack(selected, 0, true);
            return;
        }

        const autoIndex = index - explicitCount;
        const selected = autoQueueRef.current[autoIndex];
        if (!selected) return;
        // A Radio row appears after the explicit queue, so choosing it intentionally skips
        // those earlier entries while preserving every later recommendation.
        queueRef.current = [];
        setQueue([]);
        autoQueueRef.current = autoQueueRef.current.slice(autoIndex + 1);
        syncUpNext();
        startTrack(selected, 0, true);
    }, [startTrack, syncQueue, syncUpNext]);

    const playPrevious = useCallback(() => {
        activity('previous');
        // Apple-Music behaviour: >4s in, first press restarts the current track; otherwise
        // pop the history stack. Restart when there's nothing to go back to.
        // Like BitChord: more than 10 seconds in, Previous restarts the song.
        if (currentTimeRef.current > 10) { seek(0); return; }
        const prev = historyRef.current[0];
        if (prev) {
            historyRef.current = historyRef.current.slice(1);
            setHistory(historyRef.current);
            // Next from here returns to the song we came from.
            const cur = currentTrackRef.current;
            if (cur) syncQueue([cur, ...queueRef.current]);
            startTrack(prev, 0, false);
        } else {
            seek(0);
        }
    }, [seek, startTrack, syncQueue]);

    // Resolve only the head of the queue. Edits further down the list should not
    // trigger extra catalogue lookups or invalidate a usable prefetched stream.
    const nextTrack = upNext[0];
    const requestedQuality = qualityRef.current;
    const activePlaySession = playSessionRef.current;
    prefetchNextRef.current = (maxAgeMs: number) => {
        if (!nextTrack || nextTrack.localPath || nextTrack.source === 'audius') {
            prefetchRef.current = null;
            prefetchPendingRef.current = null;
            return;
        }
        const cached = prefetchRef.current;
        if (cached?.queued === nextTrack && cached.quality === requestedQuality && Date.now() - cached.at < maxAgeMs) return;
        const pending = prefetchPendingRef.current;
        if (pending?.queued === nextTrack && pending.quality === requestedQuality) return;
        // Offline or refused a moment ago: progress ticks must not retry at once.
        const failed = prefetchFailedRef.current;
        if (failed?.queued === nextTrack && Date.now() - failed.at < 15000) return;
        if (cached?.queued !== nextTrack || cached.quality !== requestedQuality) prefetchRef.current = null;
        const request = { queued: nextTrack, quality: requestedQuality, claimed: false, promise: Promise.resolve<Prepared | null>(null) };
        prefetchPendingRef.current = request;
        // Claimed: its song has started and is waiting for this answer.
        const stillNext = () => request.claimed || (prefetchPendingRef.current === request && qualityRef.current === requestedQuality
            && (queueRef.current[0] ?? autoQueueRef.current[0]) === nextTrack);
        request.promise = (async () => {
            let ready: Prepared | null = null;
            try {
                const real = await resolveYouTubeTrack(nextTrack) ?? nextTrack;
                if (!stillNext()) return null;
                // The same order as playing it: the lossless sources, then YouTube.
                const data = (isYouTubeOnly(real) ? null : await API.getTrackStreamData(real, requestedQuality).catch(() => null))
                    ?? (stillNext() ? await youTubeStream(real, stillNext, true) : null);
                if (data && stillNext()) {
                    ready = { queued: nextTrack, quality: requestedQuality, resolved: real, at: Date.now(), data };
                    if (!request.claimed) {
                        prefetchRef.current = ready;
                        const uri = await resolveStream(data, real.id).catch(() => null);
                        if (uri && !request.claimed && stillNext() && prefetchRef.current === ready) {
                            setWarm({ queued: nextTrack, uri, quality: requestedQuality });
                        }
                    }
                }
            } catch { /* The normal playback path will resolve the track. */ }
            finally {
                if (!ready) prefetchFailedRef.current = { queued: nextTrack, at: Date.now() };
                if (prefetchPendingRef.current === request) prefetchPendingRef.current = null;
            }
            return ready;
        })();
    };
    useEffect(() => { prefetchNextRef.current(PREFETCH_TTL_MS); }, [nextTrack, requestedQuality, activePlaySession]);

    // Next / Previous from the notification, lock screen, headphones or car.
    const remoteRef = useRef({ next: () => playNext(), previous: playPrevious, toggle: togglePlayPause });
    remoteRef.current = { next: () => playNext(), previous: playPrevious, toggle: togglePlayPause };
    useEffect(() => {
        const sub = DeviceEventEmitter.addListener('GroovixRemoteControl', (action: string) => {
            if (action === 'next') remoteRef.current.next();
            else if (action === 'previous') remoteRef.current.previous();
            // Explicit session commands and permanent focus loss must win even
            // during a seek, a stream handoff or the stale-callback guard.
            else if (action === 'pause' && desiredPlayingRef.current) remoteRef.current.toggle();
            else if (action === 'play' && !desiredPlayingRef.current) remoteRef.current.toggle();
            else if (action === 'stop') {
                playSessionRef.current += 1;
                streamRequestIdRef.current += 1;
                advanceTokenRef.current += 1;
                endedRef.current = true;
                stopPlayback();
            }
        });
        return () => {
            sub.remove();
            // Only the playback surface unmounts here. Invalidate pending
            // matches, retries and advances before a fresh session can start.
            playSessionRef.current += 1;
            streamRequestIdRef.current += 1;
            advanceTokenRef.current += 1;
            if (seekGuardTimerRef.current) clearTimeout(seekGuardTimerRef.current);
            if (streamReloadGuardTimerRef.current) clearTimeout(streamReloadGuardTimerRef.current);
            stopLucidaPoll();
        };
    }, [stopLucidaPoll, stopPlayback]);

    const addToQueue = useCallback((track: Track) => {
        syncQueue([...queueRef.current, track]);
    }, [syncQueue]);

    const removeFromQueue = useCallback((index: number) => {
        syncQueue(queueRef.current.filter((_, i) => i !== index));
    }, [syncQueue]);

    const moveInQueue = useCallback((from: number, to: number) => {
        const next = queueRef.current.slice();
        if (from < 0 || from >= next.length || to < 0 || to >= next.length || from === to) return;
        const [moved] = next.splice(from, 1);
        next.splice(to, 0, moved);
        syncQueue(next);
    }, [syncQueue]);

    const playNextInQueue = useCallback((track: Track) => {
        syncQueue([track, ...queueRef.current.filter(item => item.id !== track.id)]);
    }, [syncQueue]);

    const clearQueue = useCallback(() => syncQueue([]), [syncQueue]);

    const cycleRepeat = useCallback(() => {
        setRepeatMode(prev => {
            const next = prev === 'off' ? 'all' : prev === 'all' ? 'one' : 'off';
            repeatModeRef.current = next;
            return next;
        });
    }, []);

    const toggleShuffle = useCallback(() => {
        const on = !shuffleRef.current;
        shuffleRef.current = on;
        setShuffle(on);
        // Reorder what is already waiting, not only future radio batches.
        if (on) {
            unshuffledRef.current = queueRef.current.slice();
            syncQueue(shuffled(queueRef.current));
            autoQueueRef.current = shuffled(autoQueueRef.current);
        } else if (unshuffledRef.current) {
            const remaining = new Map<Track, number>();
            queueRef.current.forEach(track => remaining.set(track, (remaining.get(track) ?? 0) + 1));
            const take = (track: Track) => {
                const count = remaining.get(track) ?? 0;
                if (count === 0) return false;
                remaining.set(track, count - 1);
                return true;
            };
            const kept = unshuffledRef.current.filter(take);
            syncQueue([...kept, ...queueRef.current.filter(take)]);
            unshuffledRef.current = null;
        }
        syncUpNext();
    }, [syncQueue, syncUpNext]);

    const onEnd = useCallback(async () => {
        // One end per song. A second "ended" from the old stream (sent while the
        // next song loads, or while the old stream is only held) must not skip
        // the song that just started; neither must one in its first seconds.
        if (endedRef.current || !streamUrl || !sourceLoadedRef.current || !desiredPlayingRef.current) return;
        // A stale end from the old stream arrives in the new song's first seconds,
        // while it is still near its start; a seek to the end is a real end.
        const nearEnd = duration > 0 && currentTimeRef.current >= duration - 3;
        if (Date.now() - listenStartedAtRef.current < 4000 && !nearEnd) return;
        // ExoPlayer reports "not playing" at the end of a song; that is not the
        // listener pausing, so it must not stop the background keep-alive.
        endedRef.current = true;
        if (currentTrackRef.current) trackActivity('track_end', currentTrackRef.current);
        lastTransportIntentAtRef.current = Date.now();
        // Jam (or any registered owner) gets first say on what happens at track end.
        if (onTrackEndRef.current) {
            const session = playSessionRef.current;
            try {
                if (onTrackEndRef.current()) {
                    if (session === playSessionRef.current) {
                        stopPlayback();
                    }
                    return;
                }
            } catch { /* fall through */ }
        }
        advanceToNextTrack();
    }, [advanceToNextTrack, streamUrl, duration, stopPlayback]);

    // Metadata for the OS media session — drives the lock screen, notification-bar
    // controls, and iOS Control Center / Dynamic Island Now Playing card. imageUri must
    // be an absolute URL (remote cover) or a file:// path for local downloads.
    const mediaMetadata = useMemo(() => {
        if (!currentTrack) return undefined;
        return coverMetadata(currentTrack);
    }, [currentTrack]);

    const playerSummary = useMemo<PlayerSummaryContextType>(() => ({
        currentTrack,
        isPlaying,
        quality,
        playTrack,
        playPlaylist,
        togglePlayPause,
        setQuality,
        addToQueue,
        playNextInQueue,
    }), [addToQueue, currentTrack, isPlaying, playNextInQueue, playPlaylist, playTrack, quality, setQuality, togglePlayPause]);

    // The player stays mounted between songs, paused on the last stream, so the
    // media session and its foreground service survive the switch. Without it
    // Android drops the app's media status and, in the background, the next
    // song never starts.
    if (streamUrl) lastUrlRef.current = heldUrlRef.current = streamUrl;
    const playerUrl = streamUrl ?? heldUrlRef.current;
    // The native player does not need a new source object on every progress tick.
    const videoSource = useMemo(() => playerUrl ? {
        uri: playerUrl,
        ...(/\.mpd(?:[?#]|$)/i.test(playerUrl) ? { type: 'mpd' as const } : {}),
        metadata: mediaMetadata,
    } : undefined, [playerUrl, mediaMetadata]);
    const smooth = !onTrackEndRef.current && !livePositionRef.current && !pendingSeekRef.current;
    const standby = useMemo(() => {
        if (!smooth || !nextTrack || repeatMode === 'one' || !duration || !streamUrl || !isPlaying) return undefined;
        const path = nextTrack.localPath;
        const uri = path ? (path.startsWith('file://') ? path : 'file://' + path)
            : warm?.queued === nextTrack && warm.quality === requestedQuality ? warm.uri : undefined;
        if (!uri || uri === streamUrl) return undefined;
        return {
            uri,
            ...(/\.mpd(?:[?#]|$)/i.test(uri) ? { type: 'mpd' as const } : {}),
            metadata: coverMetadata(nextTrack),
            bufferConfig: { minBufferMs: 4500, maxBufferMs: 15000, bufferForPlaybackMs: 900, bufferForPlaybackAfterRebufferMs: 2500 },
        };
    }, [smooth, nextTrack, repeatMode, duration, streamUrl, isPlaying, warm, requestedQuality]);
    const onBuffer = useCallback(({ isBuffering: buffering }: { isBuffering: boolean }) => {
        if (streamUrl && (buffering || sourceLoadedRef.current)) setIsBuffering(buffering);
    }, [streamUrl]);

    return (
        <PlayerSummaryContext.Provider value={playerSummary}>
            <PlayerContext.Provider value={{
                currentTrack, isPlaying, isBuffering, duration,
                volume, quality, playTrack, playPlaylist, togglePlayPause, seek, setVolume, setQuality,
                playNext, playPrevious, queue, upNext, history, loadMoreUpNext, playFromUpNext, addToQueue, removeFromQueue, moveInQueue, playNextInQueue, clearQueue,
                isLoadingRecommendations,
                repeatMode, cycleRepeat, shuffle, toggleShuffle,
                setOnTrackEnd, verifiedFormat, lucidaProgress, usingFallback,
            }}>
                {children}
                {videoSource && (
                    <PlaybackDeck
                    standby={standby}
                    expectedDuration={nextTrack?.duration}
                    loadedDuration={duration}
                    waiting={!streamUrl}
                    smooth={smooth && isPlaying}
                    key={playerGenerationRef.current}
                    ref={videoRef}
                    // A remote .mpd is DASH — tell the player explicitly, because
                    // it does not reliably infer DASH from the URL alone (the
                    // manifest would load but never start, stuck at 0:00).
                    source={videoSource}
                    // A Jam listener should never hear the intro before the initial seek.
                    paused={!isPlaying || !streamUrl || !!livePositionRef.current}
                    volume={volume}
                    onProgress={onProgress}
                    progressUpdateInterval={250}
                    onLoad={onLoad}
                    onSeek={onSeek}
                    onBuffer={onBuffer}
                    onError={onVideoError}
                    onEnd={onEnd}
                    // OS-level media controls (lock screen, notification bar, Control Center).
                    // play/pause/seek are wired to the underlying player automatically.
                    showNotificationControls
                    onPlaybackStateChanged={({ isPlaying: playing }: any) => {
                        // Keep our state in sync when the user hits play/pause from the
                        // notification or lock screen rather than the in-app button. Ignore
                        // stale native state while a source is being replaced or immediately
                        // after an in-app tap; the user's intent is authoritative then.
                        if (typeof playing !== 'boolean') return;
                        // Between songs the old stream is only held: a "play" from the
                        // notification must not restart it, and its "stopped" is not a pause.
                        if (!streamUrl || endedRef.current) {
                            if (playing && !streamUrl) videoRef.current?.pause();
                            return;
                        }
                        const contradictsRecentTap = Date.now() - lastTransportIntentAtRef.current < 600
                            && playing !== desiredPlayingRef.current;
                        const contradictsSeek = seekInFlightRef.current
                            && playing !== desiredPlayingRef.current;
                        const contradictsReload = streamReloadingRef.current
                            && playing !== desiredPlayingRef.current;
                        if (contradictsRecentTap || contradictsSeek || contradictsReload) return;
                        // Android delivers explicit transport commands through
                        // GroovixRemoteControl. A late decoder callback must
                        // never restart a cancelled request or stop a new one.
                        if (!NativeModules.ApkInstaller?.beginPlayback && playing !== desiredPlayingRef.current) {
                            togglePlayPause();
                        }
                    }}
                    playInBackground
                    style={styles.hidden}
                    />
                )}
            </PlayerContext.Provider>
        </PlayerSummaryContext.Provider>
    );
}

const styles = StyleSheet.create({
    hidden: { width: 0, height: 0, position: 'absolute', opacity: 0 },
});
