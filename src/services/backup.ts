// Export / import: every Groovix setting and the listening history as one JSON
// file in the phone's Downloads folder.
import AsyncStorage from '@react-native-async-storage/async-storage';
import { invalidateReplay } from '../store/playHistory';
import RNFS from 'react-native-fs';

const FILE_NAME = 'groovix-backup.json';
export const BACKUP_PATH = `${RNFS.DownloadDirectoryPath}/${FILE_NAME}`;

// Settings and history only; device identity (groovix:…) stays on this phone.
const ours = (key: string) => key.startsWith('groovix_');

export async function exportData(): Promise<string> {
    const keys = (await AsyncStorage.getAllKeys()).filter(ours);
    const all = await AsyncStorage.getMany(keys);
    const data = Object.fromEntries(Object.entries(all).filter(([, value]) => value != null));
    await RNFS.writeFile(BACKUP_PATH, JSON.stringify({ app: 'Groovix', version: 1, exportedAt: new Date().toISOString(), data }, null, 2), 'utf8');
    return BACKUP_PATH;
}

/** Replaces this device's settings and history with the backup's. Returns how many items were restored. */
export async function importData(): Promise<number> {
    if (!(await RNFS.exists(BACKUP_PATH))) throw new Error(`No backup found at ${BACKUP_PATH}`);
    const parsed = JSON.parse(await RNFS.readFile(BACKUP_PATH, 'utf8'));
    const data: unknown = parsed?.data;
    if (parsed?.app !== 'Groovix' || parsed.version !== 1 || !data || typeof data !== 'object' || Array.isArray(data)) {
        throw new Error('That file is not a supported Groovix backup.');
    }
    const pairs = Object.entries(data);
    if (!pairs.length || pairs.some(([key, value]) => !ours(key) || typeof value !== 'string')) {
        throw new Error('The Groovix backup is empty or contains invalid data.');
    }
    const existing = (await AsyncStorage.getAllKeys()).filter(ours);
    const restored = new Set(pairs.map(([key]) => key));
    const obsolete = existing.filter(key => !restored.has(key));
    await AsyncStorage.setMany(Object.fromEntries(pairs));
    if (obsolete.length) await AsyncStorage.removeMany(obsolete);
    invalidateReplay();
    return pairs.length;
}
