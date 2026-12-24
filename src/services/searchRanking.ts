import type { Track } from '../types';
import { normalizeMusicText, recordingVariant } from './musicMatching';

/** Match complete words and the final typed prefix, across title and credits. */
export function matchesSearch(value: string, query: string): boolean {
    const words = normalizeMusicText(value).split(' ');
    const wanted = normalizeMusicText(query).split(' ').filter(Boolean);
    return wanted.length > 0 && wanted.every((word, index) => words.some(candidate =>
        index === wanted.length - 1 ? candidate.startsWith(word) : candidate === word));
}

/** An exact title alone cannot identify a recording. Keep provider order
 * within each tier, including when no provider supplies stronger evidence. */
export function rankExtraTracks(query: string, tracks: Track[]): Track[] {
    const requested = recordingVariant(query);
    const rank = (track: Track) => {
        if (recordingVariant(track.title) !== requested) return requested ? -1 : 0;
        if (!matchesSearch(track.title, query)) return 0;
        if ((track.popularity ?? 0) >= 50) return 2;
        // Tidal lists credits separately. Qobuz and Saavn join them.
        return (track.artists?.length ?? 0) > 1 || /, | & /.test(track.artist.name) ? 1 : 0;
    };
    return tracks.map(track => ({ track, rank: rank(track) }))
        .sort((a, b) => b.rank - a.rank).map(row => row.track);
}

export function searchTrackScore(query: string, track: Track): number {
    const q = normalizeMusicText(query);
    if (!q) return 0;
    const title = normalizeMusicText(track.title);
    const artist = normalizeMusicText([track.artist?.name, ...(track.artists || []).map(item => item.name)].filter(Boolean).join(' '));
    const album = normalizeMusicText(track.album?.title);
    let score = 0;
    if (title === q) score += 240;
    else if (title.startsWith(q)) score += 100;
    if (normalizeMusicText(track.artist?.name) === q) score += 180;
    if (matchesSearch(`${title} ${artist}`, q)) score += 160;
    else if (matchesSearch(`${title} ${artist} ${album}`, q)) score += 40;
    if (album === q) score += 30;
    const words = q.split(' ');
    for (const word of words) {
        if (title.split(' ').includes(word)) score += 8;
        if (artist.split(' ').includes(word)) score += 6;
    }
    const requested = recordingVariant(query);
    const actual = recordingVariant(track.title);
    if (actual !== requested && actual) score -= 100;
    if (requested && actual === requested) score += 100;
    return score + Math.max(0, Math.min(Number(track.popularity) || 0, 100)) / 20;
}
