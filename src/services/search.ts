import { API } from '../api';
import type { Track } from '../types';
import { looseSameRecording, normalizeMusicText } from './musicMatching';
import { searchMusic, type MusicSearchPage, type SearchCategory } from './ytmusic';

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
        ?? release((await searchMusic(`${wanted.title} ${wanted.artist}`, 'songs').catch(() => null))?.tracks ?? [])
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
            category === 'songs' ? searchYouTube(query).catch(() => null) : null,
        ]);
        if (category !== 'all' && category !== 'songs') return page;
        return withBestAnswer({ ...page, tracks: originalsFirst(page.tracks, query) }, (all ?? page).topVideo);
    };
    const page = load();
    cache.set(key, { at: Date.now(), page });
    if (cache.size > CACHE_ITEMS) cache.delete(cache.keys().next().value as string);
    page.catch(() => { if (cache.get(key)?.page === page) cache.delete(key); });
    return page;
}

/** Keep BitChord relevance first; the playback catalog remains searchable during outages/gaps. */
export async function searchWithPlaybackFallback(query: string, category: SearchCategory = 'all', continuation?: string): Promise<SearchPage> {
    if (!query.trim() && !continuation) return { tracks: [], albums: [], artists: [], playlists: [], continuation: null, provider: 'youtube' };
    let emptyYoutubePage: MusicSearchPage | undefined;
    try {
        const page = await (continuation ? searchMusic(query, category, continuation) : searchYouTube(query, category));
        const count = category === 'all'
            ? page.tracks.length + page.albums.length + page.artists.length + page.playlists.length
            : page[category === 'songs' ? 'tracks' : category].length;
        if (count || continuation) return { ...page, provider: 'youtube' };
        emptyYoutubePage = page;
    } catch (error) {
        // A YouTube continuation cannot be replayed against another provider.
        if (continuation) throw error;
    }
    const page: SearchPage = { tracks: [], albums: [], artists: [], playlists: [], continuation: null, provider: 'playback' };
    const calls = [
        category === 'all' || category === 'songs' ? API.search(query) : Promise.resolve([]),
        category === 'all' || category === 'albums' ? API.searchAlbums(query) : Promise.resolve([]),
        category === 'all' || category === 'artists' ? API.searchArtists(query) : Promise.resolve([]),
        category === 'all' || category === 'playlists' ? API.searchPlaylists(query) : Promise.resolve([]),
    ] as const;
    const results = await Promise.allSettled(calls);
    if (results[0].status === 'fulfilled') page.tracks = results[0].value;
    if (results[1].status === 'fulfilled') page.albums = results[1].value;
    if (results[2].status === 'fulfilled') page.artists = results[2].value;
    if (results[3].status === 'fulfilled') page.playlists = results[3].value;
    const count = page.tracks.length + page.albums.length + page.artists.length + page.playlists.length;
    if (!count) {
        if (emptyYoutubePage) return { ...emptyYoutubePage, provider: 'youtube' };
        // The fallback clients also return [] on failure. Without a successful primary search, this is inconclusive.
        throw new Error('No search provider returned results');
    }
    return page;
}
