import React, { forwardRef, useEffect, useImperativeHandle, useLayoutEffect, useRef, useState } from 'react';
import { AppState } from 'react-native';
import Video, { type VideoRef } from 'react-native-video';

type Props = React.ComponentProps<typeof Video>;
type Source = { uri: string; type?: 'mpd'; metadata?: { title: string; artist: string; imageUri?: string } };
type Loaded = Parameters<NonNullable<Props['onLoad']>>[0];
type DeckProps = Omit<Props, 'source'> & {
    source: Source;
    standby?: Source;
    waiting: boolean;
    smooth: boolean;
    expectedDuration?: number;
    loadedDuration?: number;
};

// Keep a prepared decoder mounted by URI when it becomes the active player.
// The standby has no notification, audio focus or progress callbacks.
const PlaybackDeck = forwardRef<VideoRef, DeckProps>(function PlaybackDeck(
    { source, standby, waiting, smooth, expectedDuration, loadedDuration = 0, ...props }, ref,
) {
    const [deck, setDeck] = useState({ source, key: 0 });
    const [hidden, setHidden] = useState(AppState.currentState !== 'active');
    useEffect(() => {
        const sub = AppState.addEventListener('change', state => setHidden(state !== 'active'));
        setHidden(AppState.currentState !== 'active');
        return () => sub.remove();
    }, []);
    // In the background, keep the already running native player and media session.
    // A paused standby or a JS fade timer may not wake up until the next screen frame.
    const background = hidden || AppState.currentState !== 'active';
    const active = background && !waiting ? source : deck.source;
    useLayoutEffect(() => {
        if (background && active.uri !== deck.source.uri) setDeck({ source: active, key: deck.key });
    }, [background, active, deck]);
    const [loaded, setLoaded] = useState<{ uri: string; data: Loaded }>();
    const [failed, setFailed] = useState<string>();
    const [ended, setEnded] = useState<string>();
    const players = useRef(new Map<string, VideoRef>());
    const callbacks = useRef(props);
    callbacks.current = props;
    const switching = !waiting && active.uri !== source.uri;
    const queued = useRef(standby);
    if (!waiting && !switching) queued.current = standby;
    // Keep the exact prepared source, including its buffer configuration.
    // Changing it here makes ExoPlayer discard the buffered audio.
    const target = background ? undefined : switching && queued.current?.uri !== source.uri ? source : queued.current;
    const candidate = target && target.uri !== active.uri && (switching || target.uri !== failed) ? target : undefined;
    const ready = loaded && loaded.uri === candidate?.uri ? loaded.data : undefined;
    const wasPlaying = useRef(false);
    if (!waiting && !switching) wasPlaying.current = !props.paused;
    const canFade = smooth && wasPlaying.current && ended !== active.uri && (waiting || !props.paused);
    const promoted = useRef<Loaded | undefined>(undefined);
    const level = props.volume ?? 1;
    useLayoutEffect(() => {
        if (background) players.current.get(active.uri)?.setVolume(level);
    }, [background, active.uri, level]);
    const remaining = useRef(Infinity);
    const autoStarted = useRef(false);
    // Fabric can defer the end event while the display sleeps. Read the
    // decoder clock directly, never infer completion from wall time.
    useEffect(() => {
        if (!background || waiting || props.paused || !(loadedDuration > 0)) return;
        let cancelled = false;
        let timer: ReturnType<typeof setTimeout>;
        const check = async () => {
            const player = players.current.get(active.uri);
            try {
                const position = await player?.getCurrentPosition();
                if (cancelled || autoStarted.current) return;
                if (position != null && Number.isFinite(position) && Math.abs(loadedDuration - position) <= 0.05) {
                    autoStarted.current = true;
                    callbacks.current.onEnd?.();
                    return;
                }
                if (position != null && Number.isFinite(position)) remaining.current = loadedDuration - position;
            } catch { /* View may be attaching during a track change. */ }
            if (!cancelled) timer = setTimeout(check, Math.max(300, Math.min(10000, remaining.current * 1000)));
        };
        timer = setTimeout(check, 350);
        return () => { cancelled = true; clearTimeout(timer); };
    }, [background, waiting, props.paused, active.uri, loadedDuration]);
    useImperativeHandle(ref, () => players.current.get(active.uri)!, [active.uri]);

    useLayoutEffect(() => {
        setEnded(undefined);
        autoStarted.current = false;
        remaining.current = Infinity;
        const data = promoted.current;
        promoted.current = undefined;
        if (data) callbacks.current.onLoad?.(data);
    }, [active.uri]);

    useEffect(() => {
        if (loaded && loaded.uri !== candidate?.uri) setLoaded(undefined);
        if (failed && failed !== target?.uri) setFailed(undefined);
    }, [candidate?.uri, target?.uri, failed, loaded]);

    useEffect(() => {
        if (!switching || !ready || !candidate) return;
        const out = players.current.get(active.uri);
        const duration = canFade ? Math.min(650, Math.max(0, remaining.current * 1000 - 80)) : 0;
        const start = Date.now();
        let timer: ReturnType<typeof setTimeout> | undefined;
        const fade = () => {
            const fraction = duration > 0 ? Math.min(1, (Date.now() - start) / duration) : 1;
            if (fraction < 1) {
                out?.setVolume(level * Math.cos(fraction * Math.PI / 2));
                timer = setTimeout(fade, 25);
                return;
            }
            out?.pause();
            promoted.current = ready;
            setDeck({ source: candidate, key: 1 - deck.key });
        };
        fade();
        return () => {
            if (timer !== undefined) clearTimeout(timer);
            if (players.current.get(active.uri) === out) out?.setVolume(level);
        };
    }, [active.uri, switching, ready, candidate, level, canFade, deck.key]);

    return <>{[active, candidate].map(item => {
        if (!item) return null;
        const primary = item.uri === active.uri;
        const outgoing = primary && (waiting || switching);
        const foreground = primary && !outgoing;
        return <Video
            key={primary ? deck.key : 1 - deck.key}
            ref={node => {
                if (node) players.current.set(item.uri, node);
                else players.current.delete(item.uri);
            }}
            source={item}
            style={props.style}
            playInBackground
            showNotificationControls={primary}
            paused={!primary || (outgoing ? !canFade : props.paused)}
            volume={primary ? level : 0}
            progressUpdateInterval={props.progressUpdateInterval}
            onLoad={data => {
                if (foreground) props.onLoad?.(data);
                else if (!primary) setLoaded({ uri: item.uri, data });
            }}
            onError={error => {
                if (foreground || (!primary && switching)) props.onError?.(error);
                else if (!primary) { setFailed(item.uri); setLoaded(undefined); }
            }}
            onBuffer={foreground ? props.onBuffer : undefined}
            onSeek={foreground ? props.onSeek : undefined}
            onPlaybackStateChanged={foreground ? props.onPlaybackStateChanged : undefined}
            onEnd={foreground ? () => {
                setEnded(item.uri);
                props.onEnd?.();
            } : undefined}
            onProgress={foreground ? event => {
                props.onProgress?.(event);
                if (ended === item.uri && event.currentTime < 1) setEnded(undefined);
                const left = event.seekableDuration - event.currentTime;
                remaining.current = left > 0 ? left : Infinity;
                const preview = ready && ready.duration <= 35 && (expectedDuration ?? 0) > ready.duration + 20;
                if (ready && !preview && canFade && !autoStarted.current && left > 0 && left <= 0.9 && event.currentTime > 2) {
                    autoStarted.current = true;
                    props.onEnd?.();
                }
            } : undefined}
        />;
    })}</>;
});
export default PlaybackDeck;
