// The Jam's "Add songs" sheet. It uses the same search as the Search tab, so
// the same words find the same songs in both places.
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ActivityIndicator, FlatList, Image, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';
import Ionicons from 'react-native-vector-icons/Ionicons';
import { API } from '../api';
import { useTheme } from '../context/ThemeContext';
import { haptic } from '../services/haptics';
import { searchRowID, appendSearchRows, searchWithPlaybackFallback, type SearchPage } from '../services/search';
import { musicBrowse, searchSuggestions, trackIds, youtubeTrack } from '../services/ytmusic';
import { getListeningProfile } from '../store/listeningProfile';
import { ACCENT_RED, GX_DARK, GX_LIGHT, GX_TYPE, PAGE_GUTTER, SUCCESS, type GXColors } from '../theme/groovix';
import type { Album, Artist, Playlist, Track } from '../types';
import Button from './Button';
import DraggableBottomSheet from './DraggableBottomSheet';
import TouchableScale from './TouchableScale';

type Tab = 'songs' | 'albums' | 'artists' | 'playlists' | 'liked';
type Collection = Album | Artist | Playlist;

const TABS: { id: Tab; label: string }[] = [
    { id: 'songs', label: 'Songs' },
    { id: 'liked', label: 'Liked' },
    { id: 'albums', label: 'Albums' },
    { id: 'artists', label: 'Artists' },
    { id: 'playlists', label: 'Playlists' },
];
const QUICK = ['Hindi hits', 'Punjabi hits', 'Bollywood dance', 'Pop hits', 'Hip hop hits', 'Chill songs'];

const nameOf = (item: Collection) => 'name' in item ? item.name : item.title;
const artOf = (item: Collection) => 'name' in item ? item.picture : item.cover;

/** The same song played from two sources is listed once. */
function uniqueSongs(tracks: Track[]): Track[] {
    const seen = new Set<string>();
    return tracks.filter(track => {
        const key = `${track.title}|${track.artist?.name || ''}`.toLocaleLowerCase();
        return seen.has(key) ? false : (seen.add(key), true);
    });
}

async function songsIn(item: Collection): Promise<Track[]> {
    if (item.ytBrowseId) return (await musicBrowse(item.ytBrowseId)).songs.map(youtubeTrack);
    if ('name' in item) return (await API.getArtist(item.id)).topTracks;
    return (typeof item.id === 'string' ? await API.getPlaylist(item.id) : await API.getAlbum(item.id)).tracks;
}

const Row = React.memo(function Row({ testID, art, round, title, subtitle, state, onPress, c }: {
    testID?: string; art?: string; round?: boolean; title: string; subtitle: string; state: 'add' | 'added' | 'open'; onPress: () => void; c: GXColors;
}) {
    return (
        <TouchableScale testID={testID} style={styles.row} onPress={onPress} disabled={state === 'added'} activeScale={0.985} accessibilityRole="button" accessibilityLabel={state === 'open' ? `Open ${title}` : state === 'added' ? `${title}, added` : `Add ${title}`}>
            <Image source={{ uri: API.getCoverUrl(art, 160) }} style={[styles.art, round && styles.round, { backgroundColor: c.surfaceVariant }]} />
            <View style={styles.copy}>
                <Text style={[GX_TYPE.titleMedium, { color: c.onBackground }]} numberOfLines={1}>{title}</Text>
                <Text style={[GX_TYPE.bodyMedium, { color: c.onSurfaceVariant }]} numberOfLines={1}>{subtitle}</Text>
            </View>
            <Ionicons
                name={state === 'open' ? 'chevron-forward' : state === 'added' ? 'checkmark-circle' : 'add-circle'}
                size={state === 'open' ? 20 : 28}
                color={state === 'open' ? c.onSurfaceVariant : state === 'added' ? SUCCESS : ACCENT_RED}
            />
        </TouchableScale>
    );
});

export default function JamAddSongs({ visible, onClose, queued, onAdd, onPlayLiked }: {
    visible: boolean;
    onClose: () => void;
    /** Every id already in the queue. */
    queued: Set<number>;
    onAdd: (track: Track) => void;
    /** Host only: queue the liked songs and start them. */
    onPlayLiked?: (tracks: Track[]) => void;
}) {
    const { theme } = useTheme();
    const c = theme === 'soundwave' ? GX_LIGHT : GX_DARK;
    const [query, setQuery] = useState('');
    const [tab, setTab] = useState<Tab>('songs');
    const [items, setItems] = useState<(Track | Collection)[]>([]);
    const [opened, setOpened] = useState<{ title: string; tracks: Track[] } | null>(null);
    const [loading, setLoading] = useState(false);
    const [failed, setFailed] = useState(false);
    const [attempt, setAttempt] = useState(0);
    const [terms, setTerms] = useState<string[]>([]);
    const [more, setMore] = useState<string | null>(null);
    const [loadingMore, setLoadingMore] = useState(false);
    // What the shown results belong to: they stay up while the next words load.
    const shownTab = useRef<Tab | null>(null);
    /** The words were picked or submitted, so there is nothing left to complete. */
    const settled = useRef('');
    const [mine, setMine] = useState<{ recent: Track[]; liked: Track[] }>({ recent: [], liked: [] });
    const request = useRef(0);
    const activeSearch = useRef<AbortController | null>(null);
    const text = query.trim();

    useEffect(() => {
        if (!visible) return;
        getListeningProfile().then(profile => setMine({ recent: uniqueSongs(profile.recentTracks).slice(0, 20), liked: profile.likedTracks })).catch(() => {});
    }, [visible]);

    useEffect(() => {
        const controller = new AbortController();
        activeSearch.current = controller;
        const id = ++request.current;
        setOpened(null);
        setFailed(false);
        setMore(null);
        setLoadingMore(false);
        if (!visible || !text || tab === 'liked') { shownTab.current = null; setItems([]); setLoading(false); return; }
        if (shownTab.current !== tab) setItems([]);
        setLoading(true);
        const timer = setTimeout(async () => {
            try {
                let shown: SearchPage | undefined;
                const show = (page: SearchPage) => {
                    if (id !== request.current || shown === page) return;
                    shownTab.current = tab;
                    const key = tab === 'songs' ? 'tracks' : tab;
                    const last = shown?.provider === 'playback' && page.provider === 'youtube' ? undefined : shown;
                    const before = last?.[key];
                    const rows = page[key];
                    setItems(current => !before || current === before ? rows : appendSearchRows(rows, current.slice(before.length)));
                    if (!last?.continuation) setMore(page.continuation);
                    setLoading(false);
                    shown = page;
                };
                show(await searchWithPlaybackFallback(text, tab, undefined, show, controller.signal));
            } catch {
                if (id === request.current) { setItems([]); setFailed(true); }
            } finally {
                if (id === request.current) setLoading(false);
            }
        }, 300);
        return () => { controller.abort(); clearTimeout(timer); request.current += 1; };
    }, [visible, text, tab, attempt]);

    useEffect(() => {
        if (!visible || text.length < 2 || tab === 'liked' || text === settled.current) { setTerms([]); return; }
        const controller = new AbortController();
        let active = true;
        const timer = setTimeout(() => {
            searchSuggestions(text, controller.signal).catch(() => [] as string[]).then(found => {
                if (active) setTerms(found.filter(term => term.toLocaleLowerCase() !== text.toLocaleLowerCase()).slice(0, 3));
            });
        }, 180);
        return () => { active = false; controller.abort(); clearTimeout(timer); };
    }, [visible, text, tab]);

    const pick = (term: string) => { haptic('select'); settled.current = term.trim(); setTerms([]); setQuery(term); };

    const loadMore = async () => {
        if (!more || loadingMore || loading || opened || tab === 'liked') return;
        const id = request.current;
        setLoadingMore(true);
        try {
            const page = await searchWithPlaybackFallback(text, tab, more, undefined, activeSearch.current?.signal);
            if (id !== request.current) return;
            setItems(previous => appendSearchRows(previous, tab === 'songs' ? page.tracks : page[tab]));
            setMore(page.continuation === more ? null : page.continuation);
        } catch {
            if (id === request.current) setMore(null);
        } finally {
            if (id === request.current) setLoadingMore(false);
        }
    };

    const open = useCallback(async (item: Collection) => {
        activeSearch.current?.abort();
        const id = ++request.current;
        setOpened({ title: nameOf(item), tracks: [] });
        setLoading(true);
        setFailed(false);
        try {
            const tracks = await songsIn(item);
            if (id === request.current) setOpened({ title: nameOf(item), tracks });
        } catch {
            if (id === request.current) setFailed(true);
        } finally {
            if (id === request.current) setLoading(false);
        }
    }, []);

    const back = () => { request.current += 1; setOpened(null); setLoading(false); setFailed(false); setAttempt(value => value + 1); };
    const close = () => { request.current += 1; setQuery(''); setTab('songs'); onClose(); };

    const liked = useMemo(() => {
        const words = text.toLocaleLowerCase();
        return words ? mine.liked.filter(track => `${track.title} ${track.artist?.name || ''}`.toLocaleLowerCase().includes(words)) : mine.liked;
    }, [mine.liked, text]);

    const browsing = !opened && !text && tab !== 'liked';
    const data: (Track | Collection)[] = opened ? opened.tracks : tab === 'liked' ? liked : browsing ? (tab === 'songs' ? mine.recent : []) : items;
    const songs = Boolean(opened) || tab === 'songs' || tab === 'liked';

    const renderItem = ({ item }: { item: Track | Collection }) => {
        if (!songs) {
            const collection = item as Collection;
            const subtitle = 'name' in collection ? 'Artist' : 'creatorName' in collection || typeof collection.id === 'string'
                ? ['Playlist', (collection as Playlist).creatorName].filter(Boolean).join(' · ')
                : ['Album', (collection as Album).artist?.name].filter(Boolean).join(' · ');
            return <Row art={artOf(collection)} round={'name' in collection} title={nameOf(collection)} subtitle={subtitle} state="open" onPress={() => open(collection)} c={c} />;
        }
        const track = item as Track;
        const added = trackIds(track).some(id => queued.has(id));
        return <Row testID={searchRowID(track)} art={track.album?.cover || track.coverUrl} title={track.title} subtitle={track.artist?.name || ''} state={added ? 'added' : 'add'} onPress={() => { haptic('select'); onAdd(track); }} c={c} />;
    };

    const heading = opened ? null : browsing && tab === 'songs' && mine.recent.length ? 'Recently played' : null;
    const message = failed ? 'Could not load this. Check your connection and try again.'
        : tab === 'liked' && !opened ? (text ? `No liked songs match “${text}”` : 'Songs you like in the player show up here.')
            : opened ? 'No songs here.'
                : browsing ? 'Search for something to add.'
                    : `No ${tab} found for “${text}”`;

    return (
        <DraggableBottomSheet visible={visible} onClose={close} sheetStyle={[styles.sheet, { backgroundColor: c.surface }]} backdropLabel="Close add songs">
            <View style={styles.header}>
                <Text style={[GX_TYPE.headlineMedium, { color: c.onBackground }]}>Add songs</Text>
                <Button label="Done" variant="secondary" size="medium" onPress={close} style={styles.done} />
            </View>
            <View style={[styles.field, { backgroundColor: c.surfaceVariant }]}>
                <Ionicons name="search" size={20} color={c.onSurfaceVariant} />
                <TextInput
                    style={[GX_TYPE.bodyLarge, styles.input, { color: c.onBackground }]}
                    placeholder={tab === 'liked' ? 'Find in liked songs' : 'Songs, artists or lyrics'}
                    placeholderTextColor={c.onSurfaceVariant}
                    selectionColor={c.primary}
                    value={query}
                    onChangeText={setQuery}
                    autoCorrect={false}
                    returnKeyType="search"
                    onSubmitEditing={() => { settled.current = text; setTerms([]); }}
                    accessibilityLabel="Search songs to add"
                />
                {query ? (
                    <TouchableScale onPress={() => setQuery('')} hitSlop={10} accessibilityRole="button" accessibilityLabel="Clear search">
                        <Ionicons name="close" size={18} color={c.onSurfaceVariant} />
                    </TouchableScale>
                ) : null}
            </View>
            {opened ? (
                <TouchableScale style={styles.back} onPress={back} accessibilityRole="button" accessibilityLabel="Back to results">
                    <Ionicons name="chevron-back" size={20} color={c.onBackground} />
                    <Text style={[GX_TYPE.titleMedium, styles.backLabel, { color: c.onBackground }]} numberOfLines={1}>{opened.title}</Text>
                </TouchableScale>
            ) : (
                <ScrollView horizontal showsHorizontalScrollIndicator={false} style={styles.tabs} contentContainerStyle={styles.tabRow} keyboardShouldPersistTaps="handled">
                    {TABS.map(({ id, label }) => {
                        const selected = tab === id;
                        return (
                            <TouchableScale key={id} style={[styles.chip, { backgroundColor: selected ? c.primary : c.surfaceVariant }]} onPress={() => { haptic('select'); setTab(id); }} accessibilityRole="button" accessibilityState={{ selected }} accessibilityLabel={label}>
                                <Text style={[GX_TYPE.titleSmall, { color: selected ? c.onPrimary : c.onBackground }]}>{label}</Text>
                            </TouchableScale>
                        );
                    })}
                </ScrollView>
            )}
            <FlatList
                style={styles.list}
                data={loading && (opened || !items.length) ? [] : data}
                onEndReached={loadMore}
                onEndReachedThreshold={0.6}
                ListFooterComponent={loadingMore ? <ActivityIndicator color={c.onSurfaceVariant} style={styles.more} /> : null}
                keyExtractor={(item, index) => `${item.id}-${index}`}
                renderItem={renderItem}
                keyboardShouldPersistTaps="handled"
                keyboardDismissMode="on-drag"
                showsVerticalScrollIndicator={false}
                initialNumToRender={10}
                maxToRenderPerBatch={8}
                windowSize={7}
                contentContainerStyle={styles.content}
                ListHeaderComponent={<>
                    {!opened && terms.map(term => (
                        <View key={term} style={styles.term}>
                            <TouchableScale style={styles.termMain} onPress={() => pick(term)} activeScale={0.985} accessibilityRole="button" accessibilityLabel={`Search for ${term}`}>
                                <Ionicons name="search" size={20} color={c.onSurfaceVariant} />
                                <Text style={[GX_TYPE.bodyLarge, styles.termText, { color: c.onBackground }]} numberOfLines={1}>{term}</Text>
                            </TouchableScale>
                            <TouchableScale onPress={() => setQuery(`${term} `)} hitSlop={10} accessibilityRole="button" accessibilityLabel={`Fill ${term}`}>
                                <Ionicons name="arrow-up-outline" size={20} color={c.onSurfaceVariant} style={styles.fill} />
                            </TouchableScale>
                        </View>
                    ))}
                    {browsing ? (
                        <View style={styles.quick}>
                            {QUICK.map(label => (
                                <TouchableScale key={label} style={[styles.chip, styles.suggestion, { borderColor: c.outline }]} onPress={() => pick(label)} accessibilityRole="button" accessibilityLabel={`Search ${label}`}>
                                    <Ionicons name="search" size={14} color={c.onSurfaceVariant} />
                                    <Text style={[GX_TYPE.titleSmall, { color: c.onBackground }]}>{label}</Text>
                                </TouchableScale>
                            ))}
                        </View>
                    ) : null}
                    {tab === 'liked' && !opened && liked.length > 0 && onPlayLiked ? (
                        <Button label="Queue and play all" icon="play" size="medium" onPress={() => { onPlayLiked(liked); close(); }} style={styles.playAll} />
                    ) : null}
                    {heading ? <Text style={[GX_TYPE.titleLarge, styles.heading, { color: c.onBackground }]}>{heading}</Text> : null}
                </>}
                ListEmptyComponent={loading ? <ActivityIndicator color={c.onSurfaceVariant} style={styles.loading} /> : (
                    <View style={styles.empty}>
                        <Text style={[GX_TYPE.bodyMedium, styles.emptyText, { color: c.onSurfaceVariant }]}>{message}</Text>
                        {failed ? <Button label="Try again" icon="refresh" variant="secondary" size="medium" onPress={() => { setOpened(null); setAttempt(value => value + 1); }} /> : null}
                    </View>
                )}
            />
        </DraggableBottomSheet>
    );
}

const styles = StyleSheet.create({
    sheet: { height: '92%' },
    header: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingHorizontal: PAGE_GUTTER, paddingBottom: 12 },
    done: { height: 36, paddingHorizontal: 16 },
    field: { height: 46, borderRadius: 11, marginHorizontal: PAGE_GUTTER, paddingHorizontal: 12, flexDirection: 'row', alignItems: 'center', gap: 8 },
    input: { flex: 1, minWidth: 0, padding: 0, includeFontPadding: false },
    tabs: { flexGrow: 0, flexShrink: 0 },
    tabRow: { paddingHorizontal: PAGE_GUTTER, paddingVertical: 12, gap: 8 },
    chip: { borderRadius: 12, paddingHorizontal: 12, paddingVertical: 7 },
    suggestion: { flexDirection: 'row', alignItems: 'center', gap: 6, borderWidth: 1 },
    back: { flexDirection: 'row', alignItems: 'center', gap: 6, paddingHorizontal: PAGE_GUTTER, height: 54 },
    backLabel: { flex: 1 },
    list: { flex: 1 },
    content: { paddingBottom: 40 },
    quick: { flexDirection: 'row', flexWrap: 'wrap', gap: 8, paddingHorizontal: PAGE_GUTTER, paddingBottom: 8 },
    playAll: { marginHorizontal: PAGE_GUTTER, marginBottom: 8 },
    heading: { paddingHorizontal: PAGE_GUTTER, paddingTop: 12, paddingBottom: 6 },
    row: { flexDirection: 'row', alignItems: 'center', paddingHorizontal: PAGE_GUTTER, paddingVertical: 6 },
    art: { width: 52, height: 52, borderRadius: 8 },
    round: { borderRadius: 26 },
    copy: { flex: 1, minWidth: 0, marginHorizontal: 14 },
    loading: { marginTop: 48 },
    more: { marginVertical: 20 },
    term: { flexDirection: 'row', alignItems: 'center', paddingHorizontal: PAGE_GUTTER, minHeight: 48 },
    termMain: { flex: 1, flexDirection: 'row', alignItems: 'center' },
    termText: { flex: 1, marginLeft: 16 },
    fill: { transform: [{ rotate: '-45deg' }] },
    empty: { alignItems: 'center', gap: 16, paddingHorizontal: 32, paddingTop: 40 },
    emptyText: { textAlign: 'center' },
});
