import { NativeModules } from 'react-native';
import RNFS from 'react-native-fs';
import { RELEASE_REPO } from './updater';

type OtaState = { enabled: boolean; versionCode: number; running: number; newestSeen: number };
type OtaNative = {
    getState: () => Promise<OtaState>;
    markReady: () => void;
    install: (path: string, payload: string, signature: string) => Promise<boolean>;
};
const native = NativeModules.GroovixOta as OtaNative | undefined;

const TIMEOUT_MS = 8000;
let busy = false;

/** Call once the app has been up for a few seconds, so a broken update never counts as good. */
export function markOtaReady() { native?.markReady(); }

/** Number of the JavaScript update now running; 0 for the code inside the APK. */
export async function runningOta(): Promise<number> {
    return native ? (await native.getState()).running : 0;
}

/**
 * Fetches a newer JavaScript update for this exact APK, if one is published.
 * It is checked natively (signature, version, hash) and starts with the next
 * launch, so music is never interrupted. True when one was installed.
 */
export async function checkOta(): Promise<boolean> {
    if (!native || busy) return false;
    busy = true;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
    try {
        const state = await native.getState();
        if (!state.enabled) return false;
        const base = `https://github.com/${RELEASE_REPO}/releases/download/ota-${state.versionCode}`;
        const response = await fetch(`${base}/ota.json`, { signal: controller.signal, headers: { 'Cache-Control': 'no-cache' } });
        if (!response.ok) return false;
        const { payload, signature } = await response.json() as { payload: string; signature: string };
        const id = Number(JSON.parse(payload).id);
        if (!Number.isInteger(id) || id <= state.newestSeen) return false;
        const file = `${RNFS.CachesDirectoryPath}/ota-${id}.bundle`;
        try {
            const result = await RNFS.downloadFile({ fromUrl: `${base}/groovix-${id}.bundle`, toFile: file, connectionTimeout: 15000, readTimeout: 30000 }).promise;
            if (result.statusCode !== 200) return false;
            return await native.install(file, payload, signature);
        } finally {
            await RNFS.unlink(file).catch(() => {});
        }
    } catch {
        return false;
    } finally {
        clearTimeout(timer);
        busy = false;
    }
}
