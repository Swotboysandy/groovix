import { API } from '../api';
import type { Album, Artist, CatalogSearchResult, Playlist, Track } from '../types';
import { looseSameRecording, normalizeMusicText, recordingTitle } from './musicMatching';
import { matchesSearch, rankExtraTracks } from './searchRanking';
import { searchMusic, searchVideos, type MusicSearchPage, type SearchCategory } from './ytmusic';

export type SearchPage = MusicSearchPage & { provider: 'youtube' | 'playback' };

const CACHE_MS = 5 * 60 * 1000;
const CACHE_ITEMS = 40;
type Pending<T> = { at: number; result: Promise<T>; controller: AbortController; users: number; done: boolean };
const cache = new Map<string, Pending<MusicSearchPage>>();

// A preview, a submitted search and Jam can share the same provider request.
function shared<T>(pool: Map<string, Pending<T>>, key: string, limit: number, ms: number,
    load: (signal: AbortSignal) => Promise<T>, caller?: AbortSignal, keep?: (result: T) => boolean): Promise<T> {
    if (caller?.aborted) return Promise.reject(new Error('Search cancelled'));
    let entry = pool.get(key);
    if (!entry || entry.controller.signal.aborted || Date.now() - entry.at >= CACHE_MS) {
        const controller = new AbortController();
        const result = deadline(load(controller.signal), ms, controller);
        const created = { at: Date.now(), controller, result, users: 0, done: false };
        pool.set(key, created);
        if (pool.size > limit) pool.delete(pool.keys().next().value!);
        const finish = (retain: boolean) => {
            created.done = true;
            if (!retain && pool.get(key) === created) pool.delete(key);
        };
        result.then(value => finish(!keep || keep(value)), () => finish(false));
        entry = created;
    }
    const task = entry;
    if (task.done) return task.result;
    task.users++;
    const release = () => {
        if (--task.users === 0 && !task.done) task.controller.abort();
    };
    caller?.addEventListener('abort', release, { once: true });
    const cleanup = () => caller?.removeEventListener('abort', release);
    task.result.then(cleanup, cleanup);
    return task.result;
}

/** Re-uploads and edits nobody asked for: kept, but below the real recordings. */
const EDITED = /\b(karaoke|slowed|reverb|lo ?fi|8d|sped up|nightcore|cover|instrumental|mashup|bass boosted)\b/;
function originalsFirst(tracks: Track[], query: string): Track[] {
    if (EDITED.test(normalizeMusicText(query))) return tracks;
    const edited = (track: Track) => EDITED.test(normalizeMusicText(track.title));
    return [...tracks.filter(track => !edited(track)), ...tracks.filter(edited)];
}

/**
 * YouTube's best answer is often the official video ("Pasoori", or "Firework"
 * for a line of its lyrics). Lead with that song: its audio release when there
 * is one, the video's own recording otherwise.
 */
async function withBestAnswer(page: MusicSearchPage, best: Track | undefined, signal: AbortSignal): Promise<MusicSearchPage> {
    if (!best) return page;
    const wanted = { title: best.title, artist: best.artist?.name || '' };
    const release = (tracks: Track[]) => tracks.find(track => looseSameRecording(wanted, track, Infinity));
    const lead = release(page.tracks)
        ?? release((await deadline(searchMusic(`${wanted.title} ${wanted.artist}`, 'songs', undefined, signal), 2500).catch(() => null))?.tracks ?? [])
        ?? best;
    return { ...page, tracks: [lead, ...page.tracks.filter(track => track.ytVideoId !== lead.ytVideoId)] };
}

/** First page of a search, remembered for a few minutes so submitting, going back and switching tabs are instant. */
export function searchYouTube(query: string, category: SearchCategory = 'all', caller?: AbortSignal): Promise<MusicSearchPage> {
    const key = `${category}:${normalizeMusicText(query) || query.trim()}`;
    return shared(cache, key, CACHE_ITEMS, 10000, async signal => {
        // The Songs tab has no "best answer" of its own; the full search does.
        const [page, all] = await Promise.all([
            searchMusic(query, category, undefined, signal),
            category === 'songs' ? deadline(searchYouTube(query, 'all', signal), 3000).catch(() => null) : null,
        ]);
        if (category !== 'all' && category !== 'songs') return page;
        return withBestAnswer({ ...page, tracks: originalsFirst(page.tracks, query) }, (all ?? page).topVideo, signal);
    }, caller);
}

type Browse = Album | Artist | Playlist;
type Section = keyof CatalogSearchResult;
type Batch = Partial<CatalogSearchResult>;

// Check the title prefix once per row before running the full recording
// matcher against hundreds of unrelated pairs on the JS thread.
const titles = new WeakMap<Track, string>();
function songTitle(track: Track) {
    let title = titles.get(track);
    if (title === undefined) {
        title = recordingTitle(track.title);
        const artist = normalizeMusicText(track.artist?.name);
        if (track.ytVideoId && artist && /\s[-–—]\s/.test(track.title) && title.startsWith(`${artist} `)) title = title.slice(artist.length + 1);
        titles.set(track, title);
    }
    return title;
}

// Index whole-word prefixes in both directions. A longer title can arrive first.
function songIndex() {
    const ids = new Set<string>();
    const exact = new Map<string, Track[]>();
    const extended = new Map<string, Track[]>();
    const add = (map: Map<string, Track[]>, key: string, track: Track) => {
        const group = map.get(key);
        if (group) group.push(track);
        else map.set(key, [track]);
    };
    return (track: Track, check: boolean) => {
        const keys: string[] = [];
        if (track.ytVideoId) keys.push('v:' + track.ytVideoId);
        if (track.source) keys.push(track.source + ':' + track.id);
        if (track.isrc) keys.push('i:' + track.isrc.toUpperCase());
        if (check && keys.some(key => ids.has(key))) return true;
        const title = songTitle(track);
        const matches = (other: Track) => looseSameRecording(
            { title, artist: track.artist?.name || '', duration: track.duration },
            { ...other, title: songTitle(other) });
        if (check && (exact.get(title)?.some(matches) || extended.get(title)?.some(matches))) return true;
        const prefixes: string[] = [];
        for (let i = title.indexOf(' '); i !== -1; i = title.indexOf(' ', i + 1)) {
            const prefix = title.slice(0, i);
            if (check && exact.get(prefix)?.some(matches)) return true;
            prefixes.push(prefix);
        }
        keys.forEach(key => ids.add(key));
        add(exact, title, track);
        prefixes.forEach(prefix => add(extended, prefix, track));
        return false;
    };
}

function browseText(item: Browse) {
    return 'name' in item ? item.name : [item.title, 'artist' in item ? item.artist?.name
        : 'creatorName' in item ? item.creatorName : ''].filter(Boolean).join(' ');
}

/** Also used when a continuation and a late catalogue batch overlap. */
export function appendSearchRows<T extends Track | Browse>(previous: T[], incoming: T[]): T[] {
    if (!incoming.length) return previous;
    const rows = previous.slice();
    const index = songIndex();
    if (incoming.some(row => 'album' in row)) {
        for (const row of previous) if ('album' in row) index(row, false);
    }
    for (const item of incoming) {
        const duplicate = 'album' in item ? index(item, true) : rows.some(other => {
            if ('album' in other) return false;
            if ((item.ytBrowseId ?? item.id) === (other.ytBrowseId ?? other.id)) return true;
            return !!item.ytBrowseId !== !!other.ytBrowseId && normalizeMusicText(browseText(item)) === normalizeMusicText(browseText(other));
        });
        if (!duplicate) rows.push(item);
    }
    return rows.length === previous.length ? previous : rows;
}

function matchingRows(batch: Batch, query: string): Batch {
    const tracks = (batch.tracks ?? []).filter(track => track.id && track.title && track.artist?.name
        && (track.ytVideoId || track.id > 0)
        && matchesSearch([track.title, track.artist.name, ...(track.artists ?? []).map(a => a.name), track.album?.title].join(' '), query));
    const matches = (item: Browse) => (typeof item.id === 'string' ? !!item.id.trim() : item.id > 0) && matchesSearch(browseText(item), query);
    return {
        tracks: originalsFirst(rankExtraTracks(query, tracks), query),
        albums: batch.albums?.filter(matches), artists: batch.artists?.filter(matches), playlists: batch.playlists?.filter(matches),
    };
}

function deadline<T>(request: Promise<T>, ms: number, controller?: AbortController): Promise<T> {
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => { reject(new Error('Search timed out')); controller?.abort(); }, ms);
        request.then(resolve, reject).finally(() => clearTimeout(timer));
    });
}

const extraCache = new Map<string, Pending<Batch>>();
function extra(key: string, load: (signal: AbortSignal) => Promise<Batch>, caller?: AbortSignal) {
    return shared(extraCache, key, CACHE_ITEMS * 8, 5500, signal => Promise.resolve().then(() => {
        if (signal.aborted) throw new Error('Search cancelled');
        return load(signal);
    }), caller, batch => Object.values(batch).some(rows => rows?.length));
}

const tidalHosts = ['direct', 'hifi', 'monochrome', 'rhythmax'] as const;
const catalogOrigins = new WeakMap<Track, string>();
export function searchRowID(track: Track) {
    return 'search-song-' + (catalogOrigins.get(track) ?? track.source ?? (track.ytVideoId ? 'youtube' : 'unknown')) + '-' + track.id;
}

function tidalRows(query: string, host: typeof tidalHosts[number], caller?: AbortSignal) {
    const key = normalizeMusicText(query) || query.trim();
    return extra(`${host}:tracks:${key}`, async signal => host === 'direct'
        ? { tracks: await API.searchTidalDirect(query, signal) }
        : host === 'rhythmax' ? { tracks: await API.searchRhythmax(query, signal) }
        : API.searchTidalHost(query, 'tracks', host, signal), caller).then(batch => {
            for (const track of batch.tracks ?? []) catalogOrigins.set(track, 'tidal-' + host);
            return batch;
        });
}

export async function searchPreview(query: string, signal?: AbortSignal): Promise<MusicSearchPage> {
    const requests = tidalHosts.map(host => tidalRows(query, host, signal).catch(() => ({} as Batch)));
    const music = searchYouTube(query, 'all', signal).catch(() => null);
    const batches = await Promise.all(requests.map(request => deadline(request, 900).catch(() => ({} as Batch))));
    if (signal?.aborted) throw new Error('Search cancelled');
    const tracks = batches.reduce<Track[]>((rows, batch) => appendSearchRows(rows, matchingRows(batch, query).tracks ?? []), []);
    const page = await deadline(music, tracks.length ? 100 : 10000).catch(() => null);
    return { albums: [], artists: [], playlists: [], continuation: null, ...page, tracks: appendSearchRows(tracks, page?.tracks ?? []) };
}

/** TIDAL leads song results, even when another catalogue responds sooner. */
export async function searchWithPlaybackFallback(query: string, category: SearchCategory = 'all', continuation?: string, onUpdate?: (page: SearchPage) => void, signal?: AbortSignal): Promise<SearchPage> {
    if (continuation) return { ...await deadline(searchMusic(query, category, continuation, signal), 12000), provider: 'youtube' };
    let page: SearchPage = { tracks: [], albums: [], artists: [], playlists: [], continuation: null, provider: 'youtube' };
    if (!query.trim()) return page;
    const key = normalizeMusicText(query) || query.trim();
    const sections: Section[] = category === 'all' ? ['tracks', 'artists', 'albums', 'playlists'] : [category === 'songs' ? 'tracks' : category];
    const hasRows = () => sections.some(section => page[section].length);
    let preferMusic = true;
    let musicAnswered = false;
    let extraAnswered = false;
    const priority: Track[][] = tidalHosts.map(() => []);
    let leading: Track[] = [];
    const publish = (extras: Batch, music?: MusicSearchPage, priorityChanged = false) => {
        if (signal?.aborted) return;
        const before = page;
        const base = music ?? page;
        const merged = appendSearchRows(base.tracks, extras.tracks ?? []);
        page = {
            ...base,
            provider: music ? 'youtube' : hasRows() ? page.provider : 'playback',
            tracks: leading.length && (music || priorityChanged) ? appendSearchRows(leading, merged) : merged,
            artists: appendSearchRows(base.artists, extras.artists ?? []),
            albums: appendSearchRows(base.albums, extras.albums ?? []),
            playlists: appendSearchRows(base.playlists, extras.playlists ?? []),
        };
        if (hasRows() && (music || sections.some(section => before[section] !== page[section]))) onUpdate?.(page);
    };

    // Start the grace period with the query, independent of when extras arrive.
    const waiting: Batch[] = [];
    const flush = () => {
        if (signal?.aborted) return;
        preferMusic = false;
        const batches = waiting.splice(0);
        if (batches.length) publish(matchingRows({
            tracks: batches.flatMap(b => b.tracks ?? []), albums: batches.flatMap(b => b.albums ?? []),
            artists: batches.flatMap(b => b.artists ?? []), playlists: batches.flatMap(b => b.playlists ?? []),
        }, query));
    };
    const tidalJobs = sections.includes('tracks') ? tidalHosts.map((host, index) =>
        tidalRows(query, host, signal).then(batch => {
            if (signal?.aborted) return;
            const tracks = matchingRows(batch, query).tracks ?? [];
            if (!tracks.length) return;
            priority[index] = tracks;
            leading = priority.reduce<Track[]>((rows, items) => appendSearchRows(rows, items), []);
            publish({}, undefined, true);
        })) : [];
    const music = searchYouTube(query, category, signal).then(result => {
        musicAnswered = true;
        publish(page, result);
    });
    const headStart = new Promise<void>(resolve => {
        const timer = setTimeout(resolve, 1200);
        music.then(() => {
            if (hasRows()) { clearTimeout(timer); resolve(); }
        }, () => { /* Collect extras until the timer expires on failure too. */ });
    }).then(flush);
    const jobs: Promise<void>[] = [music, headStart, ...tidalJobs];
    const add = (name: string, load: (request: AbortSignal) => Promise<Batch>) => {
        jobs.push(extra(`${name}:${key}`, load, signal).then(batch => {
            if (signal?.aborted) return;
            extraAnswered = true;
            if (!preferMusic) { publish(matchingRows(batch, query)); return; }
            waiting.push(batch);
        }));
    };
    if (sections.includes('tracks')) {
        add('videos', async request => ({ tracks: await searchVideos(query, request) }));
        add('qobuz', async request => ({ tracks: await API.searchQobuz(query, request) }));
        add('saavn', async request => ({ tracks: await API.searchSaavn(query, request) }));
    }
    for (const section of sections) {
        if (section === 'tracks') continue;
        for (const host of ['hifi', 'monochrome'] as const) {
            add(`${host}:${section}`, request => API.searchTidalHost(query, section, host, request));
        }
    }
    await Promise.allSettled(jobs);
    if (signal?.aborted) throw new Error('Search cancelled');
    if (hasRows()) return page;
    if (extraAnswered || onUpdate) {
        if (musicAnswered) return page;
        throw new Error('No search provider returned results');
    }

    // If every live catalogue request failed, the playback client may
    // still have a cached result from an earlier search.
    const fallback: SearchPage = { ...page, provider: 'playback' };
    const cached = await Promise.allSettled([
        sections.includes('tracks') ? deadline(API.search(query), 1500) : [],
        sections.includes('albums') ? deadline(API.searchAlbums(query), 1500) : [],
        sections.includes('artists') ? deadline(API.searchArtists(query), 1500) : [],
        sections.includes('playlists') ? deadline(API.searchPlaylists(query), 1500) : [],
    ] as const);
    if (cached[0].status === 'fulfilled') fallback.tracks = cached[0].value;
    if (cached[1].status === 'fulfilled') fallback.albums = cached[1].value;
    if (cached[2].status === 'fulfilled') fallback.artists = cached[2].value;
    if (cached[3].status === 'fulfilled') fallback.playlists = cached[3].value;
    if (sections.some(section => fallback[section].length)) return fallback;
    if (musicAnswered) return page;
    throw new Error('No search provider returned results');
}
