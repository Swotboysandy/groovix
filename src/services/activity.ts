import AsyncStorage from '@react-native-async-storage/async-storage';
import NetInfo from '@react-native-community/netinfo';
import { NativeModules, Platform, PermissionsAndroid } from 'react-native';
import { useSyncExternalStore } from 'react';
import type { Track } from '../types';

const KEY = 'groovix:insights:v1';
type Action = 'app_open' | 'track_play' | 'track_end' | 'pause' | 'resume' | 'next' | 'previous' |
    'home_track' | 'home_album' | 'explore_mood' | 'search_play' | 'tab' | 'jam_join' |
    'jam_create' | 'jam_add' | 'promo_open' | 'promo_hide';
type Details = { product?: string; placement?: string; track?: string; artist?: string; source?: string };
type Event = Details & { name: Action; ts: number; hour: number; network: string };
const listeners = new Set<() => void>();
let id = '';
let generation = 0;
let unsubscribe: (() => void) | undefined;
let network = 'unknown';
let queue: Event[] = [];
let timer: ReturnType<typeof setTimeout> | undefined;
let sending: AbortController | undefined;

export function useInsights() {
    return useSyncExternalStore(subscribe, () => !!id);
}
function subscribe(fn: () => void) {
    listeners.add(fn);
    return () => { listeners.delete(fn); };
}
function enable(value: string) {
    id = value;
    unsubscribe?.();
    unsubscribe = NetInfo.addEventListener(s => {
        network = s.isConnected === false ? 'offline' : s.type;
        if (queue.length && network !== 'offline') schedule();
    });
    listeners.forEach(fn => fn());
    activity('app_open');
}
export async function initInsights() {
    const revision = generation;
    const saved = await AsyncStorage.getItem(KEY).catch(() => null);
    if (!id && revision === generation && saved && /^[a-z0-9]{20,48}$/.test(saved)) enable(saved);
}
export async function setInsights(value: boolean) {
    const revision = ++generation;
    if (value) {
        const key = Date.now().toString(36) + Math.random().toString(36).slice(2) + Math.random().toString(36).slice(2);
        await AsyncStorage.setItem(KEY, key);
        if (revision === generation) enable(key);
    } else {
        id = '';
        unsubscribe?.();
        unsubscribe = undefined;
        sending?.abort();
        if (timer !== undefined) clearTimeout(timer);
        timer = undefined;
        queue = [];
        listeners.forEach(fn => fn());
        await AsyncStorage.removeItem(KEY);
    }
}
function schedule() {
    if (!timer && !sending && id && network !== 'offline') timer = setTimeout(flushActivity, 15000);
}
export function activity(name: Action, details: Details = {}) {
    if (!id) return;
    const ts = Date.now();
    if (queue.length >= 80) queue.shift();
    queue.push({ ...details, name, ts, hour: new Date(ts).getHours(), network });
    schedule();
}
export function trackActivity(name: 'track_play' | 'track_end', track: Track) {
    if (!id) return;
    activity(name, track.localPath ? { source: 'local' } : {
        track: track.title?.slice(0, 100), artist: track.artist?.name?.slice(0, 80),
        source: String(track.provider || track.source || 'stream').slice(0, 30),
    });
}
export async function flushActivity() {
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
    if (!id || sending || !queue.length || network === 'offline') return;
    const controller = new AbortController();
    const revision = generation;
    sending = controller;
    const timeout = setTimeout(() => controller.abort(), 8000);
    const events = queue.splice(0, 20);
    try {
        const dev = Platform.OS === 'android' ? Platform.constants : null;
        let status = await NativeModules.ApkInstaller?.notificationStatus?.();
        if (!status && Platform.OS === 'android' && Platform.Version >= 33 &&
            !await PermissionsAndroid.check(PermissionsAndroid.PERMISSIONS.POST_NOTIFICATIONS)) status = 'off';
        if (revision !== generation) return;
        const res = await fetch('https://pracandy.com/api/groovix/activity', {
            method: 'POST', credentials: 'omit', headers: { 'Content-Type': 'application/json' }, signal: controller.signal,
            body: JSON.stringify({ id, model: dev?.Model, maker: dev?.Manufacturer, os: String(Platform.Version),
                status: status || 'unknown', events }),
        });
        if (res.status >= 500 || res.status === 429) throw Error();
    } catch {
        if (revision === generation) queue = [...events, ...queue].slice(-80);
    } finally {
        clearTimeout(timeout);
        sending = undefined;
        if (queue.length && queue[0] !== events[0]) schedule();
    }
}
