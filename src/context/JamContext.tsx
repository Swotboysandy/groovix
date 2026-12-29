import { activity } from '../services/activity';
import React, {
    createContext, useContext, useState, useRef,
    useCallback, useEffect, useMemo,
} from 'react';
import { AppState } from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { supabase } from '../config/supabase';
import type { Track } from '../types';
import { usePlayer } from './PlayerContext';
import { playbackClock } from '../services/playbackClock';

// ─── Why a table, not realtime ──────────────────────────────────────────────────
// On React Native, Supabase Realtime is unreliable: broadcast messages aren't
// received, and presence *updates* don't propagate to already-connected clients
// (both verified on-device). Plain HTTP works fine, so room state lives in a
// `jam_members` table: each member writes its own row, everyone polls + merges.
// ───────────────────────────────────────────────────────────────────────────────

export interface JamTrack {
    id: string;
    track: Track;
    addedBy: string;
    votes: number;
    voters: string[];
}

export interface ChatMessage {
    id: string;
    sender: string;
    text: string;
    ts: number;
}

interface Playback {
    status: 'playing' | 'paused';
    track: Track | null;
    position_ms: number;
    ts: number;
}

// One member's contribution to the room (stored as the `data` jsonb of their row)
interface MemberData {
    name: string;
    isHost: boolean;
    playback?: Playback | null;
    adds: { id: string; track: Track; ts: number }[];
    votes: string[];
    removed: string[];
    chat: ChatMessage[];
}

// The room's shared "Now Playing" — what the host (DJ) is currently spinning.
export interface NowPlaying {
    track: Track;
    playing: boolean; // is the room actively playing (vs the host having paused)
}

interface JamContextType {
    room: { slug: string; isHost: boolean; participants: string[] } | null;
    myName: string;
    isHost: boolean;
    isConnected: boolean;
    sortedQueue: JamTrack[];
    messages: ChatMessage[];
    nowPlaying: NowPlaying | null;
    behind: boolean;            // this device has drifted/paused away from the room
    createRoom: (name: string) => Promise<string>;
    joinRoom: (code: string, name: string) => Promise<boolean>;
    leaveRoom: () => void;
    addToQueue: (track: Track) => void;
    addLikedToQueue: (tracks: Track[]) => void;
    vote: (jamTrackId: string) => void;
    removeFromQueue: (jamTrackId: string) => void;
    sendChat: (text: string) => void;
    playNow: (jamTrackId: string) => void;   // host: jump the room to this track
    skipNext: () => void;                     // host: advance to the next queued track
    syncToRoom: () => void;                   // anyone: catch up to the live position
}

const JamContext = createContext<JamContextType>({
    room: null, myName: '', isHost: false, isConnected: false, sortedQueue: [], messages: [],
    nowPlaying: null, behind: false,
    createRoom: async () => '',
    joinRoom: async () => false,
    leaveRoom: () => {},
    addToQueue: () => {},
    addLikedToQueue: () => {},
    vote: () => {},
    removeFromQueue: () => {},
    sendChat: () => {},
    playNow: () => {},
    skipNext: () => {},
    syncToRoom: () => {},
});

export const useJam = () => useContext(JamContext);

// ─── helpers ────────────────────────────────────────────────────────────────────

const TABLE = 'jam_members';
const POLL_MS = 1000;       // how often we read others' state
const HEARTBEAT_MS = 6000;  // how often we refresh our own row (keeps us "alive")
const BEHIND_S = 4;         // seconds of drift before we offer a "Sync" button

function sameTrack(left: Track | null | undefined, right: Track): boolean {
    return !!left && (
        (!!right.ytVideoId && left.ytVideoId === right.ytVideoId)
        || (left.id === right.id && (!left.ytVideoId || !right.ytVideoId))
    );
}

function makeCode(): string {
    return Math.random().toString(36).substring(2, 7).toUpperCase();
}
function rid(): string {
    return `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
}
function cleanName(value: string): string {
    return value.replace(/[\u0000-\u001F\u007F]/g, '').replace(/\s+/g, ' ').trim().slice(0, 24);
}
function minTrack(t: Track): Track {
    return {
        id: t.id,
        title: t.title,
        duration: t.duration,
        artist: { id: t.artist?.id || 0, name: t.artist?.name || '' },
        album: { id: t.album?.id || 0, title: t.album?.title || '', cover: t.album?.cover || '' },
        source: t.source,
        provider: t.provider,
        providerId: t.providerId,
        sourceUrl: t.sourceUrl,
        isrc: t.isrc,
        ytVideoId: t.ytVideoId,
        coverUrl: t.coverUrl,
        audioQuality: t.audioQuality,
        mediaMetadata: t.mediaMetadata,
        releaseDate: t.releaseDate,
        explicit: t.explicit,
    } as Track;
}

const MAX_ADDS = 40;
const MAX_CHAT = 40;
const MAX_CACHED_CHAT = 200;
const CHAT_CACHE_PREFIX = '@groovix/jam-chat/';

function isChatMessage(value: unknown): value is ChatMessage {
    if (!value || typeof value !== 'object') return false;
    const message = value as Partial<ChatMessage>;
    return typeof message.id === 'string'
        && typeof message.sender === 'string'
        && typeof message.text === 'string'
        && typeof message.ts === 'number';
}

async function readCachedChat(slug: string): Promise<ChatMessage[]> {
    try {
        const raw = await AsyncStorage.getItem(`${CHAT_CACHE_PREFIX}${slug}`);
        const parsed: unknown = raw ? JSON.parse(raw) : [];
        return Array.isArray(parsed) ? parsed.filter(isChatMessage).slice(-MAX_CACHED_CHAT) : [];
    } catch {
        return [];
    }
}

export function JamProvider({ children }: { children: React.ReactNode }) {
    const { currentTrack, isPlaying, isBuffering, playTrack, togglePlayPause, seek, setOnTrackEnd } = usePlayer();

    const [room, setRoom] = useState<{ slug: string; isHost: boolean; participants: string[] } | null>(null);
    const [myName, setMyName] = useState('');
    const [isConnected, setIsConnected] = useState(false);
    const [queue, setQueue] = useState<JamTrack[]>([]);
    const [messages, setMessages] = useState<ChatMessage[]>([]);
    const [nowPlaying, setNowPlaying] = useState<NowPlaying | null>(null);
    const [behind, setBehind] = useState(false);

    const clientIdRef = useRef('');
    const isHostRef = useRef(false);
    const slugRef = useRef('');
    const roomReadyRef = useRef(false);
    const me = useRef<MemberData>({ name: '', isHost: false, playback: null, adds: [], votes: [], removed: [], chat: [] });

    const pollTimer = useRef<ReturnType<typeof setInterval> | null>(null);
    const heartbeatTimer = useRef<ReturnType<typeof setInterval> | null>(null);
    const pollingClientRef = useRef<string | null>(null);

    // host: which queue entry is currently spinning; everyone: latest queue + now-playing mirrors
    const nowPlayingIdRef = useRef<string | null>(null);
    const queueRef = useRef<JamTrack[]>([]);
    const nowPlayingRef = useRef<NowPlaying | null>(null);
    const lastAutoSyncRef = useRef(0);
    const lastRequestedTrackRef = useRef<Track | null>(null);
    const followerEndedRef = useRef<{ track: Track; position: number } | null>(null);
    // perf: skip setState when the merged view hasn't actually changed (poll runs every 1s)
    const sigQueue = useRef('');
    const sigChat = useRef('');
    const sigParts = useRef('');
    const sigStoredChat = useRef('');
    const cachedMessagesRef = useRef<ChatMessage[]>([]);

    // latest player state in refs (no stale closures)
    const isPlayingRef = useRef(isPlaying);
    const currentTrackRef = useRef(currentTrack);
    const currentTimeRef = useRef(playbackClock.get());
    const isBufferingRef = useRef(isBuffering);
    const playTrackRef = useRef(playTrack);
    const togglePlayPauseRef = useRef(togglePlayPause);
    const seekRef = useRef(seek);
    useEffect(() => { isPlayingRef.current = isPlaying; }, [isPlaying]);
    useEffect(() => { currentTrackRef.current = currentTrack; }, [currentTrack]);
    const roomSlug = room?.slug;
    useEffect(() => {
        if (!roomSlug) return;
        currentTimeRef.current = playbackClock.get();
        return playbackClock.subscribe(() => { currentTimeRef.current = playbackClock.get(); });
    }, [roomSlug]);
    useEffect(() => { isBufferingRef.current = isBuffering; }, [isBuffering]);
    useEffect(() => { playTrackRef.current = playTrack; }, [playTrack]);
    useEffect(() => { togglePlayPauseRef.current = togglePlayPause; }, [togglePlayPause]);
    useEffect(() => { seekRef.current = seek; }, [seek]);

    const hostPosRef = useRef<{ trackId: number; pos: number; at: number } | null>(null);
    const behindRef = useRef(false);

    const startFollower = useCallback((track: Track, position: number) => {
        const client = clientIdRef.current;
        lastRequestedTrackRef.current = track;
        lastAutoSyncRef.current = Date.now();
        playTrackRef.current(track, position > 1 ? position : 0, () => {
            const hp = hostPosRef.current;
            const np = nowPlayingRef.current;
            if (!roomReadyRef.current || clientIdRef.current !== client || !hp || !np || !sameTrack(np.track, track)) return;
            lastAutoSyncRef.current = Date.now();
            return hp.pos + (np.playing ? Math.max(0, Date.now() - hp.at) / 1000 : 0);
        });
    }, []);

    // ── Write our own row (HTTP upsert) ───────────────────────────────────────
    const pushState = useCallback(async () => {
        if (!roomReadyRef.current || !slugRef.current) return;
        const slug = slugRef.current, cid = clientIdRef.current;
        try {
            const { error } = await supabase.from(TABLE).upsert({
                room: slug,
                client_id: cid,
                data: me.current,
                updated_at: new Date().toISOString(),
            });
            if (slugRef.current === slug && clientIdRef.current === cid) setIsConnected(!error);
        } catch {
            if (slugRef.current === slug && clientIdRef.current === cid) setIsConnected(false);
        }
    }, []);

    // ── Merge a set of member rows into the shared view ───────────────────────
    const applyMembers = useCallback((members: MemberData[]) => {
        // participants (only re-render when the set actually changes)
        const participants = [...new Set(members.map(m => m.name).filter(Boolean))];
        const pSig = participants.join('|');
        if (pSig !== sigParts.current) {
            sigParts.current = pSig;
            setRoom(prev => prev ? { ...prev, participants } : prev);
        }

        // Additions have immutable IDs. Ignore playback timestamps and chat
        // when deciding whether to rebuild the queue, but include voter names.
        const qSig = JSON.stringify(members.map(m => [
            m.name, (m.adds || []).map(a => [a.id, a.ts]), m.removed, m.votes,
        ]));
        if (qSig !== sigQueue.current) {
            const removed = new Set(members.flatMap(m => m.removed || []));
            const votes = new Map<string, string[]>();
            const byId = new Map<string, { row: JamTrack; ts: number }>();
            for (const member of members) {
                for (const id of new Set(member.votes || [])) {
                    const voters = votes.get(id);
                    if (voters) voters.push(member.name);
                    else votes.set(id, [member.name]);
                }
                for (const add of member.adds || []) {
                    if (removed.has(add.id) || byId.has(add.id)) continue;
                    byId.set(add.id, { ts: add.ts, row: {
                        id: add.id, track: add.track, addedBy: member.name, votes: 0, voters: [],
                    } });
                }
            }
            const entries = [...byId.values()];
            for (const { row } of entries) {
                row.voters = votes.get(row.id) ?? [];
                row.votes = row.voters.length;
            }
            entries.sort((a, b) => b.row.votes - a.row.votes || a.ts - b.ts);
            const jamTracks = entries.map(entry => entry.row);
            sigQueue.current = qSig;
            queueRef.current = jamTracks;
            setQueue(jamTracks);
        }

        // chat: dedupe + sort, re-render only on a new message
        const seen = new Set<string>();
        const chat = [...cachedMessagesRef.current, ...members.flatMap(m => m.chat || [])]
            .filter(c => (seen.has(c.id) ? false : (seen.add(c.id), true)))
            .sort((x, y) => x.ts - y.ts)
            .slice(-MAX_CACHED_CHAT);
        cachedMessagesRef.current = chat;
        const cSig = `${chat.length}:${chat[chat.length - 1]?.id ?? ''}`;
        if (cSig !== sigChat.current) {
            sigChat.current = cSig;
            setMessages(chat);
        }
        if (cSig !== sigStoredChat.current && slugRef.current) {
            sigStoredChat.current = cSig;
            AsyncStorage.setItem(`${CHAT_CACHE_PREFIX}${slugRef.current}`, JSON.stringify(chat)).catch(() => {});
        }

        // ── shared playback: the host is the DJ; everyone sees the same Now Playing ──
        const host = members.find(m => m.isHost);
        const hp = host?.playback;
        // Host writes can finish out of order. A late loading snapshot must
        // not rewind an already playing listener or restore the previous song.
        if (!isHostRef.current && hp && hostPosRef.current && hp.ts < hostPosRef.current.at) return;
        const np: NowPlaying | null = hp?.track ? { track: hp.track, playing: hp.status === 'playing' } : null;
        const previous = nowPlayingRef.current;
        const npSig = np ? `${np.track.id}:${np.playing}` : '';
        const npPrev = previous ? `${previous.track.id}:${previous.playing}` : '';
        nowPlayingRef.current = np;
        if (npSig !== npPrev) {
            setNowPlaying(np);
        }

        // Adopt a new recording immediately. The sync timer handles transport
        // changes and drift on the current recording.
        if (!isHostRef.current) {
            if (hp?.track) {
                const position = hp.position_ms / 1000;
                const now = Date.now();
                const live = position + (hp.status === 'playing' ? Math.max(0, now - hp.ts) / 1000 : 0);
                hostPosRef.current = { trackId: hp.track.id, pos: position, at: hp.ts };
                const finished = followerEndedRef.current;
                const finishedThisTrack = sameTrack(finished?.track, hp.track);
                const restarted = finished !== null && finishedThisTrack
                    && hp.status === 'playing' && live < finished.position - BEHIND_S;
                if (!finishedThisTrack || restarted) followerEndedRef.current = null;
                // Set the cooldown here as well so a poll and the timer cannot
                // both launch the same track before React reports the change.
                const needsTrack = !finishedThisTrack && !sameTrack(currentTrackRef.current, hp.track);
                const canRequest = !sameTrack(lastRequestedTrackRef.current, hp.track)
                    || (!isBufferingRef.current && now - lastAutoSyncRef.current > 5000);
                if (hp.status === 'playing' && (restarted || (needsTrack && canRequest))) {
                    startFollower(hp.track, live);
                } else if (hp.status === 'paused' && previous?.playing && isPlayingRef.current
                    && sameTrack(currentTrackRef.current, previous.track) && !sameTrack(previous.track, hp.track)) {
                    // The host switched tracks but the new audio isn't ready yet.
                    togglePlayPauseRef.current();
                }
            } else {
                hostPosRef.current = null;
                followerEndedRef.current = null;
                lastRequestedTrackRef.current = null;
                if (previous?.playing && isPlayingRef.current && sameTrack(currentTrackRef.current, previous.track)) {
                    togglePlayPauseRef.current();
                }
            }
        }
    }, [startFollower]);

    // remember the most recent "other members" so optimistic local recompute keeps them
    const lastOthers = useRef<MemberData[]>([]);

    // recompute locally right away (optimistic) + push our row
    const pushAndReflect = useCallback(() => {
        if (!roomReadyRef.current) return;
        applyMembers([me.current, ...lastOthers.current]);
        pushState();
    }, [applyMembers, pushState]);

    // ── Read all rows for our room and merge ──────────────────────────────────
    const pollAndRemember = useCallback(async () => {
        if (!roomReadyRef.current || !slugRef.current) return;
        const slug = slugRef.current, cid = clientIdRef.current;
        if (pollingClientRef.current === cid) return;
        pollingClientRef.current = cid;
        try {
            // Membership is explicit: Android may pause timers while an app is
            // backgrounded, so heartbeat age must never make a person vanish.
            // leaveRoom deletes the member row when they actually exit JAM.
            const { data, error } = await supabase
                .from(TABLE)
                .select('client_id,data,updated_at')
                .eq('room', slug);
            if (slugRef.current !== slug || clientIdRef.current !== cid) return;
            if (error) { setIsConnected(false); return; }
            setIsConnected(true);
            const rows = (data || []) as { client_id: string; data: MemberData }[];
            lastOthers.current = rows.filter(r => r.client_id !== clientIdRef.current).map(r => r.data).filter(Boolean);
            applyMembers([...lastOthers.current, me.current]);
        } catch {
            if (slugRef.current === slug && clientIdRef.current === cid) setIsConnected(false);
        } finally {
            if (pollingClientRef.current === cid) pollingClientRef.current = null;
        }
    }, [applyMembers]);

    // ── Start / stop the room ─────────────────────────────────────────────────
    const startTimers = useCallback(() => {
        if (pollTimer.current) clearInterval(pollTimer.current);
        if (heartbeatTimer.current) clearInterval(heartbeatTimer.current);
        pollTimer.current = setInterval(pollAndRemember, POLL_MS);
        heartbeatTimer.current = setInterval(() => {
            // keep our row fresh; host also refreshes its play position
            if (isHostRef.current && isPlayingRef.current && !isBufferingRef.current && currentTrackRef.current) {
                me.current = {
                    ...me.current,
                    playback: {
                        status: 'playing',
                        track: minTrack(currentTrackRef.current),
                        position_ms: Math.round(currentTimeRef.current * 1000),
                        ts: Date.now(),
                    },
                };
            }
            pushState();
        }, HEARTBEAT_MS);
    }, [pollAndRemember, pushState]);

    const enterRoom = useCallback(async (slug: string, name: string, host: boolean) => {
        roomReadyRef.current = false;
        if (pollTimer.current) { clearInterval(pollTimer.current); pollTimer.current = null; }
        if (heartbeatTimer.current) { clearInterval(heartbeatTimer.current); heartbeatTimer.current = null; }
        const safeName = cleanName(name) || 'Guest';
        clientIdRef.current = `${safeName}-${rid()}`;
        const cid = clientIdRef.current;
        isHostRef.current = host;
        slugRef.current = slug;
        lastOthers.current = [];
        queueRef.current = [];
        nowPlayingIdRef.current = null;
        nowPlayingRef.current = null;
        lastRequestedTrackRef.current = null;
        lastAutoSyncRef.current = 0;
        followerEndedRef.current = null;
        hostPosRef.current = null;
        prevSig.current = null;
        behindRef.current = false;
        sigQueue.current = ''; sigChat.current = ''; sigParts.current = ''; sigStoredChat.current = '';
        const cached = await readCachedChat(slug);
        if (slugRef.current !== slug || clientIdRef.current !== cid) return;
        cachedMessagesRef.current = cached;
        me.current = { name: safeName, isHost: host, playback: null, adds: [], votes: [], removed: [], chat: [] };
        roomReadyRef.current = true;
        setMyName(safeName);
        setRoom({ slug, isHost: host, participants: [safeName] });
        setQueue([]); setMessages(cachedMessagesRef.current); setNowPlaying(null); setBehind(false); setIsConnected(false);
        await pushState();      // announce ourselves
        if (slugRef.current !== slug || clientIdRef.current !== cid) return;
        await pollAndRemember(); // pull current state immediately
        if (slugRef.current !== slug || clientIdRef.current !== cid) return;
        startTimers();
    }, [pushState, pollAndRemember, startTimers]);

    const createRoom = useCallback(async (name: string): Promise<string> => {
        activity('jam_create');
        for (let attempt = 0; attempt < 6; attempt += 1) {
            const slug = makeCode();
            const { data, error } = await supabase
                .from(TABLE)
                .select('client_id')
                .eq('room', slug)
                .limit(1);
            if (error) throw error;
            if (!data || data.length === 0) {
                await enterRoom(slug, name, true);
                return slug;
            }
        }
        throw new Error('Could not reserve a unique JAM room');
    }, [enterRoom]);

    const joinRoom = useCallback(async (code: string, name: string): Promise<boolean> => {
        activity('jam_join');
        const slug = code.trim().toUpperCase();
        const { data, error } = await supabase
            .from(TABLE)
            .select('client_id,data')
            .eq('room', slug)
            .limit(50);
        const hasHost = !error && Array.isArray(data)
            && data.some(row => Boolean((row as { data?: Partial<MemberData> }).data?.isHost));
        if (!hasHost) return false;
        await enterRoom(slug, name, false);
        return true;
    }, [enterRoom]);

    const leaveRoom = useCallback(() => {
        const slug = slugRef.current, cid = clientIdRef.current;
        roomReadyRef.current = false;
        if (pollTimer.current) { clearInterval(pollTimer.current); pollTimer.current = null; }
        if (heartbeatTimer.current) { clearInterval(heartbeatTimer.current); heartbeatTimer.current = null; }
        if (slug) {
            const removal = supabase.from(TABLE).delete().eq('room', slug);
            (isHostRef.current ? removal : removal.eq('client_id', cid)).then(() => {}, () => {});
            AsyncStorage.removeItem(`${CHAT_CACHE_PREFIX}${slug}`).catch(() => {});
        }
        setOnTrackEnd(null);
        setRoom(null); setMyName(''); setIsConnected(false);
        setQueue([]); setMessages([]); setNowPlaying(null); setBehind(false);
        isHostRef.current = false; slugRef.current = '';
        nowPlayingIdRef.current = null; nowPlayingRef.current = null;
        lastRequestedTrackRef.current = null; behindRef.current = false;
        followerEndedRef.current = null;
        queueRef.current = [];
        hostPosRef.current = null;
        me.current = { name: '', isHost: false, playback: null, adds: [], votes: [], removed: [], chat: [] };
        lastOthers.current = [];
        cachedMessagesRef.current = [];
    }, [setOnTrackEnd]);

    // ── Host: publish playback whenever it changes ────────────────────────────
    const prevSig = useRef<string | null>(null);
    useEffect(() => {
        if (!roomReadyRef.current || !isHostRef.current) return;
        const playing = isPlaying && !isBuffering;
        const sig = `${playing ? 'playing' : 'paused'}:${currentTrack?.id ?? ''}`;
        if (sig === prevSig.current) return;
        prevSig.current = sig;
        if (!currentTrack) return;
        me.current = {
            ...me.current,
            playback: {
                status: playing ? 'playing' : 'paused',
                track: minTrack(currentTrack),
                position_ms: Math.round(currentTimeRef.current * 1000),
                ts: Date.now(),
            },
        };
        pushState();
    }, [isPlaying, isBuffering, currentTrack, pushState, room?.slug]);

    // ── Host: a seek (scrubbing the progress bar) is published straight away ──
    useEffect(() => {
        if (!room?.isHost || !isPlaying || isBuffering) return;
        const publishSeek = () => {
            if (!roomReadyRef.current || !isHostRef.current) return;
            const pb = me.current.playback;
            if (!pb || pb.status !== 'playing' || pb.track?.id !== currentTrack?.id) return;
            const currentTime = playbackClock.get();
            const expected = pb.position_ms / 1000 + (Date.now() - pb.ts) / 1000;
            if (Math.abs(currentTime - expected) < 2) return;
            me.current = { ...me.current, playback: { ...pb, position_ms: Math.round(currentTime * 1000), ts: Date.now() } };
            pushState();
        };
        publishSeek();
        return playbackClock.subscribe(publishSeek);
    }, [room?.isHost, isPlaying, isBuffering, currentTrack, pushState]);

    // ── Followers: stay on the host's song, play state and position automatically ──
    const followsRoom = !!room && !room.isHost;
    useEffect(() => {
        if (!followsRoom) return;
        const id = setInterval(() => {
            let b = false;
            if (roomReadyRef.current && !isHostRef.current) {
                const np = nowPlayingRef.current;
                const now = Date.now();
                // Give the player time to load/seek before acting again.
                const canAct = now - lastAutoSyncRef.current > 5000;
                const waitingForHost = np && sameTrack(followerEndedRef.current?.track, np.track);
                if (np && np.playing && !waitingForHost) {
                    const hp = hostPosRef.current;
                    const expected = hp && hp.trackId === np.track.id ? hp.pos + Math.max(0, now - hp.at) / 1000 : 0;
                    if (!sameTrack(currentTrackRef.current, np.track)) {
                        b = true;
                        if (canAct && !isBufferingRef.current) startFollower(np.track, expected);
                    } else if (!isBufferingRef.current) {
                        if (!isPlayingRef.current) {
                            b = true;
                            if (canAct) { lastAutoSyncRef.current = now; togglePlayPauseRef.current(); }
                        } else if (hp && Math.abs(currentTimeRef.current - expected) > BEHIND_S) {
                            b = true;
                            if (canAct) { lastAutoSyncRef.current = now; seekRef.current(expected); }
                        }
                    }
                } else if (np && !np.playing && sameTrack(currentTrackRef.current, np.track) && isPlayingRef.current && canAct) {
                    // Host paused: pause here too.
                    lastAutoSyncRef.current = now;
                    togglePlayPauseRef.current();
                }
            }
            if (b !== behindRef.current) { behindRef.current = b; setBehind(b); }
        }, 1500);
        return () => clearInterval(id);
    }, [followsRoom, startFollower]);

    // ── Host (DJ) playback control: play the queue, advance on end / skip ──────
    const advanceQueue = useCallback((finished = false) => {
        const playedId = nowPlayingIdRef.current;
        if (playedId && !me.current.removed.includes(playedId)) {
            me.current = { ...me.current, removed: [...me.current.removed, playedId] };
        }
        const next = (queueRef.current || []).find(jt => jt.id !== playedId && !me.current.removed.includes(jt.id));
        if (next) {
            nowPlayingIdRef.current = next.id;
            // Announce the selection without running the room clock before onLoad.
            me.current = { ...me.current, playback: { status: 'paused', track: minTrack(next.track), position_ms: 0, ts: Date.now() } };
            playTrackRef.current(next.track, 0);
        } else {
            nowPlayingIdRef.current = null;
            me.current = { ...me.current, playback: null };
            // Keep a stopped room idle until the host explicitly plays again.
            prevSig.current = `paused:${currentTrackRef.current?.id ?? ''}`;
            const wasPlaying = isPlayingRef.current;
            isPlayingRef.current = false;
            if (!finished && wasPlaying) togglePlayPauseRef.current();
        }
        pushAndReflect();
    }, [pushAndReflect]);

    const playNow = useCallback((jamTrackId: string) => {
        if (!isHostRef.current) return;
        const jt = (queueRef.current || []).find(j => j.id === jamTrackId);
        if (!jt) return;
        nowPlayingIdRef.current = jamTrackId;
        me.current = { ...me.current, playback: { status: 'paused', track: minTrack(jt.track), position_ms: 0, ts: Date.now() } };
        playTrackRef.current(jt.track, 0);
        pushAndReflect();
    }, [pushAndReflect]);

    const skipNext = useCallback(() => {
        if (!isHostRef.current) return;
        advanceQueue();
    }, [advanceQueue]);

    // ── Followers: catch up to the room's live position ───────────────────────
    const syncToRoom = useCallback(() => {
        const np = nowPlayingRef.current;
        if (!np || isHostRef.current) return;
        const hp = hostPosRef.current;
        const live = hp && hp.trackId === np.track.id ? hp.pos + (np.playing ? Math.max(0, Date.now() - hp.at) / 1000 : 0) : 0;
        const finished = sameTrack(followerEndedRef.current?.track, np.track);
        followerEndedRef.current = null;
        lastAutoSyncRef.current = Date.now();
        if (finished || !sameTrack(currentTrackRef.current, np.track)) {
            startFollower(np.track, live);
            if (!np.playing) togglePlayPauseRef.current();
        } else {
            seekRef.current(live > 1 ? live : 0);
            if (isPlayingRef.current !== np.playing) togglePlayPauseRef.current();
        }
        behindRef.current = false;
        setBehind(false);
    }, [startFollower]);

    // ── Register the track-end handler so the jam owns "what plays next" ───────
    const inRoom = !!room?.slug;
    useEffect(() => {
        if (!inRoom) { setOnTrackEnd(null); return; }
        setOnTrackEnd(() => {
            if (!roomReadyRef.current) return false;
            if (isHostRef.current) { advanceQueue(true); return true; }
            const np = nowPlayingRef.current;
            if (np && sameTrack(currentTrackRef.current, np.track)) {
                followerEndedRef.current = { track: np.track, position: currentTimeRef.current };
            }
            return true; // follower: don't personal-autoplay; wait for the host's next song
        });
        return () => setOnTrackEnd(null);
    }, [inRoom, advanceQueue, setOnTrackEnd]);

    // ── Queue / vote / chat — update our row, reflect instantly ───────────────
    const addToQueue = useCallback((track: Track) => {
        activity('jam_add');
        if (queueRef.current.some(item => item.track.id === track.id)) return;
        const entry = { id: `${track.id}-${rid()}`, track: minTrack(track), ts: Date.now() };
        me.current = { ...me.current, adds: [...me.current.adds, entry].slice(-MAX_ADDS) };
        pushAndReflect();
    }, [pushAndReflect]);

    const addLikedToQueue = useCallback((tracks: Track[]) => {
        if (!isHostRef.current || tracks.length === 0) return;
        const existingTrackIds = new Set([...me.current.adds.map(item => item.track.id), ...queueRef.current.map(item => item.track.id)]);
        const entries = tracks
            .filter(track => !existingTrackIds.has(track.id))
            .slice(0, MAX_ADDS)
            .map((track, index) => ({ id: `${track.id}-${rid()}`, track: minTrack(track), ts: Date.now() + index }));
        if (entries.length === 0) return;
        me.current = { ...me.current, adds: [...me.current.adds, ...entries].slice(-MAX_ADDS) };

        // A host starting a liked set expects it to flow without another tap.
        // The existing track-end handler advances through the remaining queue.
        if (!nowPlayingRef.current) {
            const first = entries[0];
            nowPlayingIdRef.current = first.id;
            me.current = {
                ...me.current,
                playback: { status: 'paused', track: first.track, position_ms: 0, ts: Date.now() },
            };
            playTrackRef.current(first.track, 0);
        }
        pushAndReflect();
    }, [pushAndReflect]);

    const vote = useCallback((jamTrackId: string) => {
        const has = me.current.votes.includes(jamTrackId);
        me.current = {
            ...me.current,
            votes: has ? me.current.votes.filter(v => v !== jamTrackId) : [...me.current.votes, jamTrackId],
        };
        pushAndReflect();
    }, [pushAndReflect]);

    const removeFromQueue = useCallback((jamTrackId: string) => {
        const mine = me.current.adds.some(a => a.id === jamTrackId);
        if (mine) {
            me.current = { ...me.current, adds: me.current.adds.filter(a => a.id !== jamTrackId) };
        } else if (isHostRef.current) {
            me.current = { ...me.current, removed: [...me.current.removed, jamTrackId] };
        } else { return; }
        pushAndReflect();
    }, [pushAndReflect]);

    const sendChat = useCallback((text: string) => {
        const cleanText = text.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '').trim().slice(0, 500);
        if (!cleanText) return;
        const msg: ChatMessage = { id: rid(), sender: me.current.name, text: cleanText, ts: Date.now() };
        me.current = { ...me.current, chat: [...me.current.chat, msg].slice(-MAX_CHAT) };
        pushAndReflect();
    }, [pushAndReflect]);

    const sortedQueue = queue;

    useEffect(() => () => {
        if (pollTimer.current) clearInterval(pollTimer.current);
        if (heartbeatTimer.current) clearInterval(heartbeatTimer.current);
    }, []);

    useEffect(() => {
        const subscription = AppState.addEventListener('change', state => {
            if (state !== 'active' || !roomReadyRef.current) return;
            pushState();
            pollAndRemember();
            startTimers();
        });
        return () => subscription.remove();
    }, [pollAndRemember, pushState, startTimers]);

    const value = useMemo<JamContextType>(() => ({
        room, myName, isHost: room?.isHost ?? false, isConnected, sortedQueue, messages,
        nowPlaying, behind,
        createRoom, joinRoom, leaveRoom,
        addToQueue, addLikedToQueue, vote, removeFromQueue, sendChat,
        playNow, skipNext, syncToRoom,
    }), [
        room, myName, isConnected, sortedQueue, messages, nowPlaying, behind, createRoom, joinRoom,
        leaveRoom, addToQueue, addLikedToQueue, vote, removeFromQueue, sendChat, playNow, skipNext, syncToRoom,
    ]);
    return <JamContext.Provider value={value}>{children}</JamContext.Provider>;
}
