import AsyncStorage from '@react-native-async-storage/async-storage';
import { useCallback, useState } from 'react';
import { useFocusEffect } from '@react-navigation/native';
import type { Album, Playlist } from '../types';
import { createSerialTaskQueue } from '../services/asyncTools';
import { getImportedPlaylists, type ImportedPlaylist } from './importedPlaylists';

const KEY = 'groovix_liked_releases_v1';
const serializeWrite = createSerialTaskQueue();

export type LikedReleases = { likedAlbums: Album[]; likedPlaylists: Playlist[] };

export function importedRelease(item: ImportedPlaylist): Playlist {
    const art = item.tracks.find(row => row.resolved?.album?.cover)?.resolved?.album.cover;
    return {
        id: item.id, importedId: item.id, title: item.title, cover: item.cover || art || '',
        numberOfTracks: item.tracks.length, duration: 0,
    };
}

export async function importedSongs(id: string) {
    const playlist = (await getImportedPlaylists()).find(item => item.id === id);
    return playlist?.tracks.flatMap(row => row.resolved ? [row.resolved] : []) ?? [];
}

export async function getLikedReleases(): Promise<LikedReleases> {
    const raw = await AsyncStorage.getItem(KEY);
    let stored: Partial<LikedReleases> | null = null;
    try { if (raw) stored = JSON.parse(raw); } catch { /* unreadable old data */ }
    let likedPlaylists: Playlist[] = Array.isArray(stored?.likedPlaylists) ? stored.likedPlaylists : [];
    if (likedPlaylists.some(item => item.importedId)) {
        // Imports can be renamed or deleted in Profile. Never duplicate their tracks in likes.
        const imports = new Map((await getImportedPlaylists()).map(item => [item.id, item]));
        likedPlaylists = likedPlaylists.flatMap(item => {
            if (!item.importedId) return [item];
            const current = imports.get(item.importedId);
            return current ? [importedRelease(current)] : [];
        });
    }
    return {
        likedAlbums: Array.isArray(stored?.likedAlbums) ? stored.likedAlbums : [],
        likedPlaylists,
    };
}

export function isPlaylist(item: Album | Playlist): item is Playlist {
    return typeof item.id === 'string';
}

export function releaseKey(item: Album | Playlist): string {
    if (isPlaylist(item) && item.importedId) return `imported:${item.importedId}`;
    return item.ytBrowseId ? `yt:${item.ytBrowseId}` : `tidal:${item.id}`;
}

export function isReleaseLiked(profile: LikedReleases, item: Album | Playlist): boolean {
    const items = isPlaylist(item) ? profile.likedPlaylists : profile.likedAlbums;
    return items.some(saved => releaseKey(saved) === releaseKey(item));
}

// A menu can change a heart or shelf without a navigation focus event.
const releaseListeners = new Set<(profile: LikedReleases) => void>();
export function useLikedReleases(enabled = true) {
    const [likes, setLikes] = useState<LikedReleases | null>(null);
    useFocusEffect(useCallback(() => {
        if (!enabled) return;
        let pending = true;
        const update = (value: LikedReleases) => { pending = false; setLikes(value); };
        releaseListeners.add(update);
        getLikedReleases().then(value => { if (pending) update(value); }).catch(() => {});
        return () => { pending = false; releaseListeners.delete(update); };
    }, [enabled]));
    return likes;
}

export function toggleLikedRelease(item: Album | Playlist): Promise<boolean> {
    return serializeWrite(async () => {
        const profile = await getLikedReleases();
        const liked = isReleaseLiked(profile, item);
        const keep = (saved: Album | Playlist) => releaseKey(saved) !== releaseKey(item);
        if (isPlaylist(item)) {
            profile.likedPlaylists = liked ? profile.likedPlaylists.filter(keep) : [item, ...profile.likedPlaylists];
        } else {
            profile.likedAlbums = liked ? profile.likedAlbums.filter(keep) : [item, ...profile.likedAlbums];
        }
        await AsyncStorage.setItem(KEY, JSON.stringify(profile));
        releaseListeners.forEach(listener => listener(profile));
        return !liked;
    });
}
