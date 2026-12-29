import React, { useMemo, useSyncExternalStore } from 'react';
import { Image, Linking, Pressable, StyleSheet, Text, View } from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import Ionicons from 'react-native-vector-icons/Ionicons';
import TouchableScale from './TouchableScale';
import { useAppDialog } from '../context/DialogContext';
import { GX_TYPE, PAGE_GUTTER, SHELF_CARD_WIDTH, type GXColors } from '../theme/groovix';
import { activity } from '../services/activity';

const PROMOS = [
    { id: 'walls-free', title: 'PracandyWalls', cta: 'Download APK', url: 'https://walls.pracandy.com/api/walls/download', brand: 'Walls', line: 'Fresh 4K wallpapers', tint: '#452351', art: require('../assets/home-promos/walls-free.webp') },
    { id: 'fresta', title: 'Fresta', cta: 'Start free', url: 'https://fresta.pracandy.com/login', brand: 'Fresta', line: 'Turn long videos into Shorts', tint: '#502153', art: require('../assets/home-promos/fresta.webp') },
    { id: 'gamingcap', title: 'GamingCap', cta: 'Create account', url: 'https://pracandy.com/membership/gamingcap', brand: 'GamingCap', line: 'Save your best plays', tint: '#22422b', art: require('../assets/home-promos/gamingcap.webp') },
    { id: 'instalaz', title: 'Instalaz', cta: 'Join waitlist', url: 'https://instalaz.pracandy.com/signup', brand: 'Instalaz', line: 'Plan your next Reel', tint: '#602533', art: require('../assets/home-promos/instalaz.webp') },
    { id: 'anyway', title: 'Anyway', cta: 'Sign up', url: 'https://anyway.pracandy.com/signup', brand: 'Anyway', line: 'Set a goal for today', tint: '#183559', art: require('../assets/home-promos/anyway.webp') },
    { id: 'flix', title: 'PracandyFlix', cta: 'Newsletter', url: 'https://flix.pracandy.com/newsletter', brand: 'Flix', line: 'Find your next movie', tint: '#572919', art: require('../assets/home-promos/flix.webp') },
    { id: 'pracandy', title: 'Pracandy', cta: 'Your account', url: 'https://pracandy.com/membership', brand: 'Pracandy', line: 'Explore creator tools', tint: '#192c53', art: require('../assets/home-promos/pracandy.webp') },
    { id: 'gamingcap-esports', title: 'GamingCap', cta: 'Create account', url: 'https://pracandy.com/membership/gamingcap', brand: 'GamingCap', line: 'Clip your best match', tint: '#284220', art: require('../assets/home-promos/gamingcap-esports.webp') },
    { id: 'walls', title: 'PracandyWalls', cta: 'Download APK', url: 'https://walls.pracandy.com/api/walls/download', brand: 'Walls', line: 'Give your phone a new look', tint: '#462556', art: require('../assets/home-promos/walls.webp') },
];
export type Promo = typeof PROMOS[number];

const key = 'groovix:promo-snooze';
const day = 86400000;
let until: number | undefined;
let loading = false;
const listeners = new Set<() => void>();
function notify() { listeners.forEach(fn => fn()); }
function subscribe(fn: () => void) {
    listeners.add(fn);
    if (!loading) {
        loading = true;
        AsyncStorage.getItem(key).catch(() => null).then(raw => {
            until ??= Number(raw) || 0;
            notify();
        });
    }
    return () => { listeners.delete(fn); };
}
function dismiss() {
    until = Date.now() + day;
    notify();
    void AsyncStorage.setItem(key, String(until)).catch(() => {});
    activity('promo_hide');
}

export function usePromos() {
    const hiddenUntil = useSyncExternalStore(subscribe, () => until);
    const today = Math.floor(Date.now() / day);
    return useMemo(() => {
        if (hiddenUntil === undefined || hiddenUntil > Date.now()) return null;
        const rotation = [...PROMOS.slice(today % PROMOS.length), ...PROMOS.slice(0, today % PROMOS.length)];
        const brands = new Set<string>();
        return rotation.filter(({ brand }) => {
            if (brands.has(brand)) return false;
            brands.add(brand);
            return true;
        });
    }, [today, hiddenUntil]);
}

function useLink(item: Promo, placement: string) {
    const { showDialog } = useAppDialog();
    return {
        accessibilityRole: 'link' as const,
        accessibilityLabel: ['Ad', item.title, item.cta].join(', '),
        accessibilityHint: 'Long press to hide promotions for a day',
        onLongPress: () => showDialog({
            title: 'Hide promotions for 24 hours?',
            actions: [{ text: 'Cancel' }, { text: 'Hide', onPress: dismiss, tone: 'primary' }],
        }),
        onPress: () => {
            activity('promo_open', { product: item.id, placement });
            Linking.openURL(item.url).catch(() => showDialog({ title: 'Couldn’t open website' }));
        },
    };
}

export function PromoCard({ item, c, heroWidth, placement }: { item: Promo; c: GXColors; heroWidth?: number; placement?: string }) {
    const link = useLink(item, placement ?? (heroWidth ? 'hero' : 'album'));
    const width = heroWidth ?? SHELF_CARD_WIDTH;
    return (
        <TouchableScale {...link} activeScale={0.96} style={{ width }}>
            <Image source={item.art} style={{ width, height: width, borderRadius: heroWidth ? 18 : 12, borderWidth: 1, borderColor: c.thumbnailBorder }} />
            {heroWidth ? (
                <Text numberOfLines={1} style={[GX_TYPE.labelMedium, { color: c.onSurfaceVariant, marginTop: 4 }]}>Ad · {item.title} · {item.cta} ↗</Text>
            ) : <>
                <Text numberOfLines={1} style={[GX_TYPE.titleMedium, { color: c.onBackground, marginTop: 10 }]}>{item.title}</Text>
                <Text numberOfLines={1} style={[GX_TYPE.bodyMedium, { color: c.onSurfaceVariant }]}>Ad · {item.cta} ↗</Text>
            </>}
        </TouchableScale>
    );
}

export const PromoBanner = React.memo(function PromoBanner({ item, placement = 'banner' }: { item: Promo; placement?: 'banner' | 'search' }) {
    const link = useLink(item, placement);
    return (
        <View style={[styles.banner, placement === 'search' && styles.searchBanner, { backgroundColor: item.tint }]}>
            <TouchableScale {...link} style={styles.content} activeScale={0.98}>
                <Image source={item.art} style={styles.cover} />
                <View style={styles.copy}>
                    <Text style={[GX_TYPE.labelMedium, styles.dim]}>Ad · {item.title}</Text>
                    <Text style={[GX_TYPE.titleMedium, styles.white]}>{item.line}</Text>
                    <Text style={[GX_TYPE.labelMedium, styles.action]}>{item.cta} ↗</Text>
                </View>
            </TouchableScale>
            <Pressable accessibilityRole="button" accessibilityLabel="Hide promotions for 24 hours" onPress={dismiss} style={styles.close}>
                <Ionicons name="close" size={19} color="#FFFFFF" />
            </Pressable>
        </View>
    );
});

export function ExplorePromo({ item, width, height }: { item: Promo; width: number; height: number }) {
    const link = useLink(item, 'explore');
    return (
        <TouchableScale {...link} style={[styles.tile, { width, height, backgroundColor: item.tint }]}>
            <Image source={item.art} style={[styles.tileArt, { width: height, height }]} />
            <Text style={[GX_TYPE.labelSmall, styles.dim]}>Ad ↗</Text>
            <Text style={[GX_TYPE.titleMedium, styles.white]} numberOfLines={1}>{item.brand}</Text>
        </TouchableScale>
    );
}

const styles = StyleSheet.create({
    banner: { marginHorizontal: PAGE_GUTTER, marginBottom: 26, flexDirection: 'row', borderRadius: 18 },
    searchBanner: { marginVertical: 12 },
    content: { flex: 1, flexDirection: 'row', alignItems: 'center', padding: 12, paddingRight: 0, gap: 12 },
    cover: { width: 86, height: 86, borderRadius: 12 },
    copy: { flex: 1, gap: 4 },
    white: { color: '#FFFFFF' },
    dim: { color: '#FFFFFFCC' },
    action: { color: '#FFFFFF', marginTop: 3 },
    close: { width: 44, height: 44, alignItems: 'center', justifyContent: 'center' },
    tile: { justifyContent: 'flex-end', padding: 12, borderRadius: 18, overflow: 'hidden' },
    tileArt: { position: 'absolute', right: 0, top: 0, opacity: 0.23 },
});
