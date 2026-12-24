import type { Track } from '../types';
import { trackIdentity } from './musicMatching';
import { artistSet, extend } from './queueBuilder';
import { musicBrowse, radio, seedVideoId, youtubeTrack, youtubeTrackId, type YtSong } from './ytmusic';

const SONG_CACHE_SIZE = 12;
const SONG_CACHE_TTL = 3 * 60 * 1000;
const songCache = new Map<string, { songs: YtSong[]; expiresAt: number }>();
const pendingSongs = new Map<string, Promise<YtSong[]>>();

/** Share provider results across callers. Queue-specific exclusions stay local. */
function loadSongs(key: string, load: () => Promise<YtSong[]>): Promise<YtSong[]> {
    const cached = songCache.get(key);
    if (cached && cached.expiresAt > Date.now()) return Promise.resolve(cached.songs);
    songCache.delete(key);

    const pending = pendingSongs.get(key);
    if (pending) return pending;

    const request = load().then(songs => {
        const validSongs = songs.filter(song => song.title.trim());
        if (validSongs.length > 0) {
            if (songCache.size >= SONG_CACHE_SIZE) {
                const oldest = songCache.keys().next();
                if (!oldest.done) songCache.delete(oldest.value);
            }
            songCache.set(key, { songs: validSongs, expiresAt: Date.now() + SONG_CACHE_TTL });
        }
        return validSongs;
    }).catch(() => []).finally(() => pendingSongs.delete(key));
    pendingSongs.set(key, request);
    return request;
}

function dedupe(tracks: Track[]): Track[] {
    const ids = new Set<number>();
    const identities = new Set<string>();
    return tracks.filter(track => {
        const identity = trackIdentity(track);
        if (!track.id || ids.has(track.id) || identities.has(identity)) return false;
        ids.add(track.id);
        identities.add(identity);
        return true;
    });
}

/**
 * A song's station: YouTube Music's own radio for the seed, de-duplicated and
 * artist-capped by QueueBuilder. If the station runs dry, use the seed's
 * YouTube Music artist page when we have one. Resolve audio only at play time.
 */
export async function getRadioRecommendations(seed: Track, excludedIds: Set<number>, limit = 60): Promise<Track[]> {
    if (limit <= 0) return [];
    const videoId = await seedVideoId(seed).catch(() => null);
    const seedSong = { id: videoId ?? String(seed.id), title: seed.title, artist: seed.artist?.name || '' };
    const pick = (songs: YtSong[]) => {
        const candidates = songs.filter(song => {
            const id = youtubeTrackId(song.videoId);
            return id !== seed.id && !excludedIds.has(id);
        }).map(song => ({ ...song, id: song.videoId }));
        return dedupe(extend([seedSong], candidates, limit).map(youtubeTrack));
    };
    const station = videoId ? pick(await loadSongs(`video:${videoId}`, () => radio(videoId))) : [];
    const artistBrowseId = seed.artist?.ytBrowseId;
    if (station.length || !artistBrowseId) return station;
    const seedArtists = artistSet(seedSong.artist);
    const artistSongs = await loadSongs(`artist:${artistBrowseId}`, () => musicBrowse(artistBrowseId).then(page => page.songs));
    const songs = artistSongs.filter(song => song.artistBrowseId === artistBrowseId
        || [...artistSet(song.artist)].some(name => seedArtists.has(name)));
    return pick(songs);
}
