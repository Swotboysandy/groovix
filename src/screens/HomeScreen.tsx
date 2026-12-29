import { activity } from '../services/activity';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { FlatList, Image, RefreshControl, ScrollView, StyleSheet, Text, View, useWindowDimensions } from 'react-native';
import { PromoCard, PromoBanner, usePromos, type Promo } from '../components/ProductPromos';
import LinearGradient from 'react-native-linear-gradient';
import AsyncStorage from '@react-native-async-storage/async-storage';
import Animated, { FadeIn } from 'react-native-reanimated';
import { SafeAreaView } from 'react-native-safe-area-context';
import Ionicons from 'react-native-vector-icons/Ionicons';
import { API } from '../api';
import TouchableScale from '../components/TouchableScale';
import Button from '../components/Button';
import SkeletonPulse from '../components/SkeletonPulse';
import { usePlayerSummary } from '../context/PlayerContext';
import { useTheme } from '../context/ThemeContext';
import { getListeningProfile, uniqueSongs } from '../store/listeningProfile';
import { getUserProfile } from '../store/userProfile';
import { appSettings } from '../store/appSettings';
import { useFocusEffect } from '@react-navigation/native';
import type { Album, Track } from '../types';
import { useScreenStatusBar } from '../hooks/useScreenStatusBar';
import { ProfileCircle } from '../components/GlassHeader';
import { useSongMenu } from '../components/SongMenu';
import { currentYouTubeUser, likedTracks, subscribedArtists } from '../services/youtubeAccount';
import { GX_DARK, GX_LIGHT, GX_TYPE, HERO_CARD_RATIO, PAGE_GUTTER, PLAYING_ACCENT, SHELF_CARD_WIDTH, heroCardWidth, trackColumnWidth, type GXColors } from '../theme/groovix';
import { HOME_SUPPLEMENT_BROWSE_IDS, home, homeSupplement, mapConcurrent, moreHome, youtubeAlbum, youtubeTrack, type YtShelf } from '../services/ytmusic';

/** A YouTube Music Home shelf once its items are matched to playable songs/albums. */
type Shelf = { key: string; title: string; tracks?: Track[]; albums?: Album[] };

const SHELF_ITEMS = 16;
/** The last Home that loaded, painted instantly on the next launch while it refreshes. */
const HOME_CACHE_KEY = 'groovix:home-cache-v1';
const MIN_SHELF_ITEMS = 4;
const SHELF_GAP = 14;

type HomeCard = Track | Album | Promo;

function uniqueTracks(tracks: Track[]): Track[] {
    const seen = new Set<number>();
    return tracks.filter(track => seen.has(track.id) ? false : (seen.add(track.id), true));
}

function cover(track: Track, size: number): string {
    return API.getCoverUrl(track.album?.cover, size);
}

/**
 * A YouTube shelf as it comes, the way BitChord paints Home: nothing is matched
 * up front, each song is matched to its playable recording when it plays.
 */
function toShelf(shelf: YtShelf, key: string): Shelf | null {
    if (shelf.kind === 'songs') {
        const tracks = uniqueTracks(shelf.items.slice(0, SHELF_ITEMS).map(youtubeTrack));
        return tracks.length >= MIN_SHELF_ITEMS ? { key, title: shelf.title, tracks } : null;
    }
    const albums = shelf.items.slice(0, SHELF_ITEMS).map(youtubeAlbum);
    return albums.length >= MIN_SHELF_ITEMS ? { key, title: shelf.title, albums } : null;
}

function toShelves(shelves: YtShelf[], prefix: string): Shelf[] {
    return shelves.map((shelf, index) => toShelf(shelf, `${prefix}-${index}`))
        .filter((shelf): shelf is Shelf => shelf !== null);
}

const NO_ITEMS: Track[] = [];

function CardSeparator() {
    return <View style={styles.cardSeparator} />;
}

/** Memoized with its cards, so scrolling Home never redraws rows that did not change. */
const CardRow = React.memo(function CardRow({ items, cardWidth, renderCard, currentId }: {
    items: HomeCard[];
    cardWidth: number;
    renderCard: (item: HomeCard, currentId?: number) => React.ReactElement;
    currentId?: number;
}) {
    const batchSize = cardWidth > SHELF_CARD_WIDTH ? 2 : 3;
    return (
        <FlatList
            horizontal
            showsHorizontalScrollIndicator={false}
            data={items}
            extraData={currentId}
            keyExtractor={(item, index) => `${item.id}-${index}`}
            renderItem={({ item }) => renderCard(item, currentId)}
            ItemSeparatorComponent={CardSeparator}
            contentContainerStyle={styles.cardRow}
            getItemLayout={(_, index) => ({
                index,
                length: cardWidth,
                offset: PAGE_GUTTER + index * (cardWidth + SHELF_GAP),
            })}
            initialNumToRender={batchSize}
            maxToRenderPerBatch={batchSize}
            windowSize={3}
        />
    );
});

/** The art rounds itself: clipping it with a rounded parent costs far more on every frame. */
const ShelfCard = React.memo(function ShelfCard({ item, current, onPress, onLongPress, c }: {
    item: Track | Album; current: boolean; c: GXColors;
    onPress: (item: Track | Album) => void; onLongPress: (item: Track | Album) => void;
}) {
    const art = 'album' in item ? cover(item, 320) : API.getCoverUrl((item as Album).cover, 320);
    return (
        <TouchableScale style={styles.shelfCard} activeScale={0.96} onPress={() => onPress(item)} onLongPress={() => onLongPress(item)} accessibilityRole="button" accessibilityLabel={'album' in item ? `Play ${item.title}` : item.title}>
            <Image source={{ uri: art }} style={[styles.shelfArt, { backgroundColor: c.surfaceVariant, borderColor: c.thumbnailBorder }]} />
            <Text style={[GX_TYPE.titleMedium, styles.shelfTitle, { color: current ? PLAYING_ACCENT : c.onBackground }]} numberOfLines={1}>{item.title}</Text>
            <Text style={[GX_TYPE.bodyMedium, { color: c.onSurfaceVariant }]} numberOfLines={1}>{item.artist?.name}</Text>
        </TouchableScale>
    );
});

const HeroCard = React.memo(function HeroCard({ track, width, current, onPress, onLongPress, c }: {
    track: Track; width: number; current: boolean; c: GXColors;
    onPress: (item: Track | Album) => void; onLongPress: (item: Track | Album) => void;
}) {
    return (
        <TouchableScale style={[styles.heroCard, { width }]} activeScale={0.97} onPress={() => onPress(track)} onLongPress={() => onLongPress(track)} accessibilityRole="button" accessibilityLabel={`Play ${track.title}`}>
            <Image source={{ uri: cover(track, 640) }} style={[StyleSheet.absoluteFill, styles.heroArt, { backgroundColor: c.surfaceVariant, borderColor: c.thumbnailBorder }]} />
            <LinearGradient colors={['transparent', 'rgba(0,0,0,0.78)']} style={styles.heroCaption}>
                <Text style={[GX_TYPE.titleLarge, { color: current ? PLAYING_ACCENT : '#FFFFFF' }]} numberOfLines={1}>{track.title}</Text>
                <Text style={[GX_TYPE.bodyMedium, { color: 'rgba(255,255,255,0.72)' }]} numberOfLines={2}>{track.artist?.name}</Text>
            </LinearGradient>
        </TouchableScale>
    );
});

export default function HomeScreen({ navigation }: any) {
    const { playTrack, currentTrack } = usePlayerSummary();
    const { colors, theme } = useTheme();
    useScreenStatusBar(theme === 'soundwave' ? 'dark-content' : 'light-content', colors.background);
    const c = theme === 'soundwave' ? GX_LIGHT : GX_DARK;
    const songMenu = useSongMenu();
    const { width } = useWindowDimensions();
    const heroWidth = heroCardWidth(width);
    const columnWidth = trackColumnWidth(width);

    const [recentTracks, setRecentTracks] = useState<Track[]>([]);
    const [recentsAsList, setRecentsAsList] = useState(true);
    // The heading greets the listener by first name, re-read when Home comes back
    // into view so a name changed in the profile shows up straight away.
    const [firstName, setFirstName] = useState('');
    useFocusEffect(useCallback(() => {
        getUserProfile().then(profile => {
            const first = profile.displayName === 'My Library' ? '' : profile.displayName.trim().split(/\s+/)[0] ?? '';
            setFirstName(first ? first.charAt(0).toLocaleUpperCase() + first.slice(1) : '');
        }).catch(() => {});
    }, []));
    const [shelves, setShelves] = useState<Shelf[]>([]);
    const [pending, setPending] = useState(0);
    const [loadingMore, setLoadingMore] = useState(false);
    const [failed, setFailed] = useState(false);
    const [refreshing, setRefreshing] = useState(false);
    const generation = useRef(0);
    const continuation = useRef<string | null>(null);
    const consumedContinuations = useRef(new Set<string>());

    // Keep the visible Home until the first nonempty response of a refresh.
    const shelvesRef = useRef<Shelf[]>([]);
    const freshFeed = useRef(false);
    const publish = useCallback((gen: number, incoming: Shelf[]) => {
        if (!incoming.length || gen !== generation.current) return;
        const base = freshFeed.current ? shelvesRef.current : [];
        const titles = new Set(base.map(shelf => shelf.title.toLocaleLowerCase()));
        const additions = incoming.filter(shelf => {
            const title = shelf.title.toLocaleLowerCase();
            if (titles.has(title)) return false;
            titles.add(title);
            return true;
        });
        if (!additions.length) return;
        freshFeed.current = true;
        shelvesRef.current = [...base, ...additions];
        setShelves(shelvesRef.current);
    }, []);

    // Home first, then New releases and Explore, each painted as soon as it lands.
    const loadHome = useCallback(async () => {
        const gen = ++generation.current;
        continuation.current = null;
        consumedContinuations.current.clear();
        freshFeed.current = false;
        // A page that was loading belongs to the old Home; don't let it block paging.
        setLoadingMore(false);
        setFailed(false);
        setPending(1 + HOME_SUPPLEMENT_BROWSE_IDS.length);
        getListeningProfile().then(profile => { if (gen === generation.current) setRecentTracks(uniqueSongs(profile.recentTracks).slice(0, 12)); }).catch(() => {});

        const settle = () => { if (gen === generation.current) setPending(count => Math.max(0, count - 1)); };
        const homePage = home().then(feed => {
            if (gen !== generation.current) return;
            continuation.current = feed.continuation;
            publish(gen, toShelves(feed.shelves, 'home'));
        }).finally(settle);
        const homeSettled = homePage.catch(() => {});
        const supplements = HOME_SUPPLEMENT_BROWSE_IDS.map(browseId => homeSupplement(browseId).then(async list => {
            await homeSettled;
            if (gen === generation.current) publish(gen, toShelves(list, browseId));
        }).finally(settle));
        const supplementsSettled = Promise.allSettled(supplements);
        // YouTube connected: the account's own likes and subscriptions.
        const personal = currentYouTubeUser().then(async user => {
            if (!user?.youtube || gen !== generation.current) return;
            const [likes, artists] = await Promise.all([likedTracks().catch(() => []), subscribedArtists().catch(() => [])]);
            await homeSettled;
            // When the primary feed has no hero, give public supplements the
            // first chance to supply it before showing account shelves.
            if (!freshFeed.current || !shelvesRef.current.some(shelf => shelf.tracks?.length)) await supplementsSettled;
            if (gen !== generation.current) return;
            if (likes.length >= MIN_SHELF_ITEMS) publish(gen, [{ key: 'yt-liked', title: 'Liked on YouTube', tracks: likes.slice(0, SHELF_ITEMS) }]);
            const fromArtists = await mapConcurrent(artists.slice(0, 6), 3, name => API.search(name).then(found => found.slice(0, 3)).catch(() => [] as Track[]));
            const tracks = uniqueTracks(fromArtists.flat());
            if (tracks.length >= MIN_SHELF_ITEMS) publish(gen, [{ key: 'yt-subs', title: 'From your subscriptions', tracks }]);
        }).catch(() => {});
        await Promise.all([homeSettled, supplementsSettled, personal]);
        if (gen !== generation.current) return;
        // YouTube Music gave nothing playable (blocked on this network, or no
        // matches): fill Home from the catalogue's own charts and searches.
        if (!freshFeed.current) {
            setPending(1);
            const fallback = await Promise.allSettled([
                API.getGlobalChart(SHELF_ITEMS, 0),
                API.search('top hits'),
                API.search('new music'),
            ]);
            if (gen !== generation.current) return;
            const titles = ['Top charts', 'Popular right now', 'New music'];
            const incoming = fallback.flatMap((result, index) => {
                const tracks = result.status === 'fulfilled' ? uniqueTracks(result.value).slice(0, SHELF_ITEMS) : [];
                return tracks.length >= MIN_SHELF_ITEMS ? [{ key: `fallback-${index}`, title: titles[index], tracks }] : [];
            });
            publish(gen, incoming);
            if (!freshFeed.current) setFailed(true);
        }
        if (freshFeed.current) AsyncStorage.setItem(HOME_CACHE_KEY, JSON.stringify(shelvesRef.current)).catch(() => {});
        setPending(0);
        setRefreshing(false);
    }, [publish]);

    useEffect(() => {
        let live = true;
        const gen = generation.current;
        AsyncStorage.getItem(HOME_CACHE_KEY).then(raw => {
            const cached: Shelf[] = raw ? JSON.parse(raw) : [];
            if (live && gen === generation.current && Array.isArray(cached) && cached.length) {
                shelvesRef.current = cached;
                setShelves(cached);
            }
        }).catch(() => {}).finally(() => { if (live && gen === generation.current) void loadHome(); });
        return () => { live = false; generation.current += 1; };
    }, [loadHome]);

    // More shelves past the first page, following Home's own continuation.
    const loadMore = useCallback(async () => {
        const token = continuation.current;
        if (!token || consumedContinuations.current.has(token) || loadingMore || pending > 0) return;
        const gen = generation.current;
        continuation.current = null;
        setLoadingMore(true);
        try {
            const feed = await moreHome(token);
            if (gen !== generation.current) return;
            const incoming = toShelves(feed.shelves, `more-${consumedContinuations.current.size}`);
            consumedContinuations.current.add(token);
            continuation.current = feed.continuation && !consumedContinuations.current.has(feed.continuation)
                ? feed.continuation : null;
            publish(gen, incoming);
        } catch {
            if (gen === generation.current) continuation.current = token;
        } finally {
            if (gen === generation.current) setLoadingMore(false);
        }
    }, [loadingMore, pending, publish]);

    const isCurrent = (track: Track) => currentTrack?.id === track.id;
    const heroShelf = shelves.find(shelf => shelf.tracks);
    const promos = usePromos();
    const heroTracks = useMemo(() => {
        const tracks: HomeCard[] = heroShelf?.tracks?.slice(0, 10) ?? [];
        if (promos && tracks.length >= 5) tracks.splice(3, 0, promos[0]);
        return tracks;
    }, [heroShelf, promos]);
    // Never put an ad into the music cache, queue or playback history.
    const rest = useMemo(() => {
        const rows = shelves.filter(shelf => shelf !== heroShelf);
        const albumIndex = rows.findIndex((row, index) => index !== 1 && index !== 5 && row.albums && row.albums.length >= 4);
        return rows.map((shelf, index) => {
            const items: HomeCard[] = shelf.tracks ?? shelf.albums ?? NO_ITEMS;
            return { ...shelf, items: promos && index === albumIndex
                ? [...items.slice(0, 2), promos[1], ...items.slice(2)] : items };
        });
    }, [shelves, heroShelf, promos]);

    const recentColumns = useMemo(() => {
        const columns: Track[][] = [];
        for (let i = 0; i < recentTracks.length; i += 4) columns.push(recentTracks.slice(i, i + 4));
        return columns;
    }, [recentTracks]);

    const renderSectionHeader = (title: string, trailing?: React.ReactNode) => (
        <View style={styles.sectionHeader}>
            <View style={styles.flex}>
                <Text style={[GX_TYPE.headlineMedium, styles.sectionTitle, { color: c.onBackground }]} numberOfLines={2}>{title}</Text>
            </View>
            {trailing}
        </View>
    );

    // The newest handlers behind callbacks that never change, so the cards stay memoized.
    const handlers = useRef({ playTrack, songMenu, navigation });
    handlers.current = { playTrack, songMenu, navigation };
    const openCard = useCallback((item: Track | Album) => {
        activity('album' in item ? 'home_track' : 'home_album');
        const { playTrack: play, navigation: nav } = handlers.current;
        if ('album' in item) { play(item); return; }
        const album = item as Album & { ytBrowseId?: string };
        nav.navigate('AlbumDetail', album.ytBrowseId
            ? { ytPlaylistId: album.ytBrowseId, ytPlaylistData: { browseId: album.ytBrowseId, title: album.title, subtitle: album.artist?.name ?? '', thumbnail: album.cover } }
            : { albumId: album.id, albumData: album });
    }, []);
    const openMenu = useCallback((item: Track | Album) => {
        const { songMenu: menu, navigation: nav } = handlers.current;
        if ('album' in item) menu({ kind: 'track', track: item }, nav);
        else menu({ kind: 'album', album: item as Album }, nav);
    }, []);
    const renderCard = useCallback((item: HomeCard, currentId?: number) => (
        'cta' in item ? <PromoCard item={item} c={c} /> :
        <ShelfCard item={item} current={'album' in item && item.id === currentId} onPress={openCard} onLongPress={openMenu} c={c} />
    ), [openCard, openMenu, c]);
    const renderHeroCard = useCallback((item: HomeCard, currentId?: number) => (
        'cta' in item ? <PromoCard item={item} c={c} heroWidth={heroWidth} /> :
        <HeroCard track={item as Track} width={heroWidth} current={item.id === currentId} onPress={openCard} onLongPress={openMenu} c={c} />
    ), [openCard, openMenu, c, heroWidth]);

    const renderProduct = useCallback((item: HomeCard) => (
        'cta' in item ? <PromoCard item={item} c={c} placement="products" /> : <View />
    ), [c]);
    const shownShelves = useRef(new Set<string>());
    const renderShelf = ({ item, index }: { item: typeof rest[number]; index: number }) => {
        const fresh = !shownShelves.current.has(item.key) && !appSettings().reduceAnimation;
        shownShelves.current.add(item.key);
        return (
            <>
            <Animated.View entering={fresh ? FadeIn.duration(280) : undefined} style={styles.shelf}>
                {renderSectionHeader(item.title)}
                <CardRow items={item.items} cardWidth={SHELF_CARD_WIDTH} renderCard={renderCard} currentId={item.tracks ? currentTrack?.id : undefined} />
            </Animated.View>
            {promos && index === 1 && <PromoBanner item={promos[2]} />}
            {promos && index === 5 && (
                <View style={styles.shelf}>
                    {renderSectionHeader('Products you might like')}
                    <CardRow items={promos.slice(4)} cardWidth={SHELF_CARD_WIDTH} renderCard={renderProduct} />
                </View>
            )}
            </>
        );
    };

    const skeletonBlock = { backgroundColor: c.surfaceVariant };
    const shelfSkeleton = (
        <View style={styles.shelf}>
            <View style={[styles.skeletonHeader, skeletonBlock]} />
            <View style={styles.shelfRow}>
                {[0, 1, 2].map(i => <View key={i} style={[styles.shelfArt, { width: SHELF_CARD_WIDTH, borderWidth: 0 }, skeletonBlock]} />)}
            </View>
        </View>
    );

    return (
        <SafeAreaView style={[styles.root, { backgroundColor: c.background }]} edges={['top']}>
            <FlatList
                data={rest}
                keyExtractor={item => item.key}
                renderItem={renderShelf}
                showsVerticalScrollIndicator={false}
                removeClippedSubviews
                onEndReached={loadMore}
                onEndReachedThreshold={0.8}
                initialNumToRender={3}
                maxToRenderPerBatch={3}
                windowSize={5}
                contentContainerStyle={styles.scrollContent}
                refreshControl={<RefreshControl refreshing={refreshing} onRefresh={() => { setRefreshing(true); void loadHome(); }} tintColor={c.onBackground} />}
                ListHeaderComponent={<>
                    <View style={styles.topBar}>
                        <ProfileCircle />
                    </View>
                    <View style={styles.homeTitle}>
                        <Ionicons name="musical-notes" size={31} color={c.onBackground} style={styles.mark} />
                        <Text style={[GX_TYPE.displayLarge, { color: c.onBackground }]}>{firstName ? `Hi ${firstName}` : 'Hi there'}</Text>
                    </View>

                    {recentColumns.length > 0 && (
                        <View style={styles.shelf}>
                            {renderSectionHeader('Recents', (
                                <TouchableScale style={styles.viewToggle} activeScale={0.9} onPress={() => setRecentsAsList(v => !v)} accessibilityRole="button" accessibilityLabel={recentsAsList ? 'Switch to grid view' : 'Switch to list view'}>
                                    <Ionicons name={recentsAsList ? 'grid-outline' : 'list-outline'} size={19} color={c.onSurfaceVariant} />
                                </TouchableScale>
                            ))}
                            {recentsAsList ? (
                                <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={[styles.shelfRow, styles.recentRow]}>
                                    {recentColumns.map((column, columnIndex) => (
                                        <View key={`recent-col-${columnIndex}`} style={{ width: columnWidth }}>
                                            {column.map(track => (
                                                <TouchableScale key={`recent-${track.id}`} style={styles.compactRow} activeScale={0.985} onPress={() => playTrack(track)} onLongPress={() => songMenu({ kind: 'track', track }, navigation)} accessibilityRole="button" accessibilityLabel={`Play ${track.title}`}>
                                                    <Image source={{ uri: cover(track, 140) }} style={[styles.compactArt, { backgroundColor: c.surfaceVariant, borderColor: c.thumbnailBorder }]} />
                                                    <View style={styles.flex}>
                                                        <Text style={[GX_TYPE.titleMedium, { color: isCurrent(track) ? PLAYING_ACCENT : c.onBackground }]} numberOfLines={1}>{track.title}</Text>
                                                        <Text style={[GX_TYPE.bodyMedium, { color: c.onSurfaceVariant }]} numberOfLines={1}>{track.artist?.name}</Text>
                                                    </View>
                                                </TouchableScale>
                                            ))}
                                        </View>
                                    ))}
                                </ScrollView>
                            ) : (
                                <CardRow items={recentTracks} cardWidth={heroWidth} renderCard={renderHeroCard} currentId={currentTrack?.id} />
                            )}
                        </View>
                    )}

                    {heroShelf?.tracks ? (
                        <Animated.View entering={appSettings().reduceAnimation ? undefined : FadeIn.duration(280)} style={styles.shelf}>
                            {renderSectionHeader(heroShelf.title)}
                            <CardRow items={heroTracks} cardWidth={heroWidth} renderCard={renderHeroCard} currentId={currentTrack?.id} />
                        </Animated.View>
                    ) : failed ? (
                        <View style={styles.messageState}>
                            <Text style={[GX_TYPE.titleMedium, { color: c.onBackground }]}>Couldn't load your music</Text>
                            <Button label="Retry" icon="refresh" variant="secondary" size="medium" onPress={loadHome} accessibilityLabel="Retry loading music" style={styles.retry} />
                        </View>
                    ) : (pending > 0 || shelves.length === 0) && (
                        <SkeletonPulse>
                            <View style={styles.shelf} accessibilityRole="progressbar" accessibilityLabel="Loading music">
                                <View style={[styles.skeletonHeader, skeletonBlock]} />
                                <View style={styles.shelfRow}>
                                    <View style={[styles.heroCard, { width: heroWidth, borderWidth: 0 }, skeletonBlock]} />
                                    <View style={[styles.heroCard, { width: heroWidth, borderWidth: 0 }, skeletonBlock]} />
                                </View>
                            </View>
                        </SkeletonPulse>
                    )}
                </>}
                ListFooterComponent={(
                    <>
                        {(pending > 0 || loadingMore) && heroShelf && <SkeletonPulse>{shelfSkeleton}</SkeletonPulse>}
                        <View style={styles.playerClearance} />
                    </>
                )}
            />
        </SafeAreaView>
    );
}

const styles = StyleSheet.create({
    root: { flex: 1 },
    flex: { flex: 1, minWidth: 0 },
    scrollContent: { paddingBottom: 24 },
    topBar: { alignItems: 'flex-end', paddingHorizontal: PAGE_GUTTER, paddingTop: 4, marginBottom: -26 },
    homeTitle: { paddingHorizontal: PAGE_GUTTER, paddingTop: 8, paddingBottom: 8 },
    mark: { marginBottom: 14 },
    shelf: { paddingBottom: 26 },
    sectionTitle: {},
    sectionHeader: { paddingHorizontal: PAGE_GUTTER, paddingVertical: 10, flexDirection: 'row', alignItems: 'center' },
    viewToggle: { width: 32, height: 32, borderRadius: 16, marginLeft: 8, alignItems: 'center', justifyContent: 'center' },
    shelfRow: { paddingHorizontal: PAGE_GUTTER, gap: SHELF_GAP, flexDirection: 'row' },
    cardRow: { paddingHorizontal: PAGE_GUTTER },
    cardSeparator: { width: SHELF_GAP },
    recentRow: { gap: 12 },
    shelfCard: { width: SHELF_CARD_WIDTH },
    shelfArt: { width: '100%', aspectRatio: 1, borderRadius: 12, borderWidth: 1 },
    shelfTitle: { marginTop: 10 },
    heroCard: { aspectRatio: HERO_CARD_RATIO, borderRadius: 18, justifyContent: 'flex-end' },
    heroArt: { borderRadius: 18, borderWidth: 1 },
    heroCaption: { borderBottomLeftRadius: 18, borderBottomRightRadius: 18, paddingHorizontal: 16, paddingTop: 34, paddingBottom: 14 },
    compactRow: { flexDirection: 'row', alignItems: 'center', paddingVertical: 4, gap: 12 },
    compactArt: { width: 48, height: 48, borderRadius: 7, borderWidth: 1 },
    messageState: { padding: 32, alignItems: 'center' },
    retry: { marginTop: 10 },
    skeletonHeader: { width: 180, height: 22, borderRadius: 6, marginHorizontal: PAGE_GUTTER, marginVertical: 14 },
    playerClearance: { height: 145 },
});
