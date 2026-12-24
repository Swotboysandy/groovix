import { API } from '../api';
import type { Album, Artist, CatalogSearchResult, Playlist, Track } from '../types';
import { looseSameRecording, normalizeMusicText, recordingTitle } from './musicMatching';
import { matchesSearch, rankExtraTracks } from './searchRanking';
import { searchMusic, searchVideos, type MusicSearchPage, type SearchCategory } from './ytmusic';

export type SearchPage = MusicSearchPage & { provider: 'youtube' | 'playback' };

const CACHE_MS = 5 * 60 * 1000;
const CACHE_ITEMS = 40;
const cache = new Map<string, { at: number; page: Promise<MusicSearchPage> }>();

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
async function withBestAnswer(page: MusicSearchPage, best: Track | undefined): Promise<MusicSearchPage> {
    if (!best) return page;
    const wanted = { title: best.title, artist: best.artist?.name || '' };
    const release = (tracks: Track[]) => tracks.find(track => looseSameRecording(wanted, track, Infinity));
    const lead = release(page.tracks)
        ?? release((await deadline(searchMusic(`${wanted.title} ${wanted.artist}`, 'songs'), 2500).catch(() => null))?.tracks ?? [])
        ?? best;
    return { ...page, tracks: [lead, ...page.tracks.filter(track => track.ytVideoId !== lead.ytVideoId)] };
}

/** First page of a search, remembered for a few minutes so submitting, going back and switching tabs are instant. */
export function searchYouTube(query: string, category: SearchCategory = 'all'): Promise<MusicSearchPage> {
    const key = `${category}:${normalizeMusicText(query) || query.trim()}`;
    const known = cache.get(key);
    if (known && Date.now() - known.at < CACHE_MS) return known.page;
    const load = async () => {
        // The Songs tab has no "best answer" of its own; the full search does.
        const [page, all] = await Promise.all([
            searchMusic(query, category),
            category === 'songs' ? deadline(searchYouTube(query), 3000).catch(() => null) : null,
        ]);
        if (category !== 'all' && category !== 'songs') return page;
        return withBestAnswer({ ...page, tracks: originalsFirst(page.tracks, query) }, (all ?? page).topVideo);
    };
    const page = deadline(load(), 10000);
    cache.set(key, { at: Date.now(), page });
    if (cache.size > CACHE_ITEMS) cache.delete(cache.keys().next().value as string);
    page.catch(() => { if (cache.get(key)?.page === page) cache.delete(key); });
    return page;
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

function sameSong(a: Track, b: Track) {
    if (a.ytVideoId && a.ytVideoId === b.ytVideoId) return true;
    if (a.source && a.source === b.source && a.id === b.id) return true;
    if (a.isrc && a.isrc.toUpperCase() === b.isrc?.toUpperCase()) return true;
    const left = songTitle(a);
    const right = songTitle(b);
    if (left !== right && !left.startsWith(`${right} `) && !right.startsWith(`${left} `)) return false;
    return looseSameRecording({ title: left, artist: a.artist?.name || '', duration: a.duration }, { ...b, title: right });
}

function browseText(item: Browse) {
    return 'name' in item ? item.name : [item.title, 'artist' in item ? item.artist?.name
        : 'creatorName' in item ? item.creatorName : ''].filter(Boolean).join(' ');
}

/** Also used when a continuation and a late catalogue batch overlap. */
export function appendSearchRows<T extends Track | Browse>(previous: T[], incoming: T[]): T[] {
    if (!incoming.length) return previous;
    const rows = previous.slice();
    for (const item of incoming) {
        const duplicate = rows.some(other => {
            if ('album' in item && 'album' in other) return sameSong(item, other);
            if ('album' in item || 'album' in other) return false;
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

function deadline<T>(request: Promise<T>, ms: number): Promise<T> {
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('Search timed out')), ms);
        request.then(resolve, reject).finally(() => clearTimeout(timer));
    });
}

const extraCache = new Map<string, { at: number; result: Promise<Batch> }>();
function extra(key: string, load: () => Promise<Batch>) {
    const cached = extraCache.get(key);
    if (cached && Date.now() - cached.at < CACHE_MS) return cached.result;
    const result = deadline(Promise.resolve().then(load), 5500);
    extraCache.set(key, { at: Date.now(), result });
    if (extraCache.size > CACHE_ITEMS * 8) extraCache.delete(extraCache.keys().next().value as string);
    const forget = () => { if (extraCache.get(key)?.result === result) extraCache.delete(key); };
    result.then(batch => { if (!Object.values(batch).some(rows => rows?.length)) forget(); }, forget);
    return result;
}

/** Only the first Music page can move published rows. Later extras append. */
export async function searchWithPlaybackFallback(query: string, category: SearchCategory = 'all', continuation?: string, onUpdate?: (page: SearchPage) => void): Promise<SearchPage> {
    if (continuation) return { ...await deadline(searchMusic(query, category, continuation), 12000), provider: 'youtube' };
    let page: SearchPage = { tracks: [], albums: [], artists: [], playlists: [], continuation: null, provider: 'youtube' };
    if (!query.trim()) return page;
    const key = normalizeMusicText(query) || query.trim();
    const sections: Section[] = category === 'all' ? ['tracks', 'artists', 'albums', 'playlists'] : [category === 'songs' ? 'tracks' : category];
    const hasRows = () => sections.some(section => page[section].length);
    let preferMusic = true;
    let musicAnswered = false;
    let extraAnswered = false;
    const publish = (extras: Batch, music?: MusicSearchPage) => {
        const before = page;
        const base = music ?? page;
        page = {
            ...base,
            provider: music ? 'youtube' : hasRows() ? page.provider : 'playback',
            tracks: appendSearchRows(base.tracks, extras.tracks ?? []),
            artists: appendSearchRows(base.artists, extras.artists ?? []),
            albums: appendSearchRows(base.albums, extras.albums ?? []),
            playlists: appendSearchRows(base.playlists, extras.playlists ?? []),
        };
        if (hasRows() && (music || sections.some(section => before[section] !== page[section]))) onUpdate?.(page);
    };

    // Start the grace period with the query, independent of when extras arrive.
    const waiting: Batch[] = [];
    const flush = () => {
        preferMusic = false;
        const batches = waiting.splice(0);
        if (batches.length) publish(matchingRows({
            tracks: batches.flatMap(b => b.tracks ?? []), albums: batches.flatMap(b => b.albums ?? []),
            artists: batches.flatMap(b => b.artists ?? []), playlists: batches.flatMap(b => b.playlists ?? []),
        }, query));
    };
    const music = searchYouTube(query, category).then(result => {
        musicAnswered = true;
        publish(page, result);
    });
    const headStart = new Promise<void>(resolve => {
        const timer = setTimeout(resolve, 1200);
        music.then(() => {
            if (hasRows()) { clearTimeout(timer); resolve(); }
        }, () => { /* Collect extras until the timer expires on failure too. */ });
    }).then(flush);
    const jobs: Promise<void>[] = [music, headStart];
    const add = (name: string, load: () => Promise<Batch>) => {
        jobs.push(extra(`${name}:${key}`, load).then(batch => {
            extraAnswered = true;
            if (!preferMusic) { publish(matchingRows(batch, query)); return; }
            waiting.push(batch);
        }));
    };
    if (sections.includes('tracks')) {
        add('videos', async () => ({ tracks: await searchVideos(query) }));
        add('qobuz', async () => ({ tracks: await API.searchQobuz(query) }));
        add('rhythmax', async () => ({ tracks: await API.searchRhythmax(query) }));
        add('saavn', async () => ({ tracks: await API.searchSaavn(query) }));
    }
    for (const section of sections) {
        for (const host of ['hifi', 'monochrome'] as const) {
            add(`${host}:${section}`, () => API.searchTidalHost(query, section, host));
        }
    }
    await Promise.allSettled(jobs);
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
