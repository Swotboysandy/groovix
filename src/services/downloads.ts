import { mapConcurrent } from './asyncTools';
import NetInfo from '@react-native-community/netinfo';
import RNFS from 'react-native-fs';
import { API, getDashManifestDuration, getTidalSegmentProxyUrl } from '../api';
import { getPrefs } from '../store/preferences';
import type { Track, VerifiedFormat } from '../types';

// Keep MPD first so a seekable offline DASH package wins over a legacy
// concatenated .m4a if both exist during a one-time download migration.
const AUDIO_EXTENSIONS = ['mpd', 'flac', 'm4a', 'mp3', 'aac', 'ogg', 'wav'];
const DOWNLOAD_DIRECTORY = `${RNFS.DocumentDirectoryPath}/GroovixDownloads`;
const activeDownloads = new Set<string>();

export type DownloadProgress = {
    progress: number;
    stage: 'preparing' | 'downloading' | 'finishing';
};

export class DownloadCancelledError extends Error {
    constructor() {
        super('Download cancelled');
        this.name = 'DownloadCancelledError';
    }
}

export class DownloadWifiRequiredError extends Error {
    constructor() {
        super('Connect to Wi-Fi or turn off Wi-Fi-only downloads in Settings.');
        this.name = 'DownloadWifiRequiredError';
    }
}

async function checkDownloadConnection(shouldCancel?: () => boolean) {
    if (shouldCancel?.()) throw new DownloadCancelledError();
    const wifiOnly = (await getPrefs())?.downloadWifiOnly ?? true;
    const network = wifiOnly ? await NetInfo.fetch() : null;
    if (shouldCancel?.()) throw new DownloadCancelledError();
    if (network && (network.type !== 'wifi' || network.isConnected === false)) throw new DownloadWifiRequiredError();
}

type OfflineDownload = { path: string; bytes: number; format: Omit<VerifiedFormat, 'bytes'> | null };

export type DownloadedTrackFile = {
    name: string;
    title: string;
    artist: string;
    path: string;
    coverPath?: string;
    quality?: string;
    size: number;
    mtime: Date;
};

type DownloadMetadata = {
    title: string;
    artist: string;
    quality?: string;
    coverFile?: string;
    downloadedAt: string;
};

export function downloadBaseName(track: Track): string {
    const raw = `${track.artist?.name || 'Unknown'} - ${track.title}`;
    return raw.replace(/[<>:"/\\|?*\u0000-\u001F]/g, '').replace(/\s+/g, ' ').trim().substring(0, 90) || `Groovix-${track.id}`;
}

async function ensureDownloadDirectory() {
    if (!(await RNFS.exists(DOWNLOAD_DIRECTORY))) {
        await RNFS.mkdir(DOWNLOAD_DIRECTORY);
    }
}

function fileExtension(url: string, fallback: string): string {
    const clean = url.split(/[?#]/)[0].toLowerCase();
    if (clean.endsWith('.mp4')) return 'm4a';
    return AUDIO_EXTENSIONS.find(extension => clean.endsWith(`.${extension}`)) || fallback;
}

async function removeIfPresent(path: string) {
    if (await RNFS.exists(path)) await RNFS.unlink(path);
}

function replaceXmlAttribute(tag: string, name: string, value: string): string {
    const attribute = new RegExp(`(${name}=")[^"]*(")`, 'i');
    return attribute.test(tag)
        ? tag.replace(attribute, `$1${value}$2`)
        : tag.replace(/\s*\/?\s*>$/, match => ` ${name}="${value}"${match}`);
}

async function downloadAtomically(fromUrl: string, destination: string, startAt: number, onProgress?: (value: DownloadProgress) => void, shouldCancel?: () => boolean) {
    const partial = `${destination}.part`;
    await removeIfPresent(partial);
    const transfer = RNFS.downloadFile({
        fromUrl,
        toFile: partial,
        headers: { 'User-Agent': 'Mozilla/5.0' },
        begin: () => undefined,
        progressDivider: 2,
        progress: event => {
            if (shouldCancel?.()) {
                RNFS.stopDownload(transfer.jobId);
                return;
            }
            const ratio = event.contentLength > 0 ? event.bytesWritten / event.contentLength : 0;
            onProgress?.({ progress: Math.min(0.98, startAt + ratio * (0.98 - startAt)), stage: 'downloading' });
        },
    });
    let result;
    try {
        result = await transfer.promise;
    } catch (error) {
        await removeIfPresent(partial);
        if (shouldCancel?.()) throw new DownloadCancelledError();
        throw error;
    }
    if (shouldCancel?.()) {
        await removeIfPresent(partial);
        throw new DownloadCancelledError();
    }
    if (result.statusCode < 200 || result.statusCode >= 300 || result.bytesWritten <= 0) {
        await removeIfPresent(partial);
        throw new Error(`Download failed (HTTP ${result.statusCode})`);
    }
    await removeIfPresent(destination);
    await RNFS.moveFile(partial, destination);
    return result.bytesWritten;
}

function xmlAttribute(xml: string, name: string): string {
    return (xml.match(new RegExp(`${name}="([^"]+)"`, 'i'))?.[1] || '').replace(/&amp;/g, '&');
}

async function downloadDashResource(url: string, destination: string) {
    let directError: unknown;
    try {
        const direct = await RNFS.downloadFile({ fromUrl: url, toFile: destination }).promise;
        if (direct.statusCode >= 200 && direct.statusCode < 300) return direct;
        directError = new Error(`Direct audio request failed (HTTP ${direct.statusCode}).`);
    } catch (error) {
        directError = error;
    }
    const proxied = getTidalSegmentProxyUrl(url);
    if (!proxied) throw directError;
    await removeIfPresent(destination);
    return RNFS.downloadFile({ fromUrl: proxied, toFile: destination }).promise;
}

async function downloadDashAudio(mpdUrl: string, destination: string, startAt: number, onProgress?: (value: DownloadProgress) => void, shouldCancel?: () => boolean, dashXml?: string) {
    let manifest = dashXml || '';
    if (!manifest) {
        const response = await fetch(mpdUrl);
        if (!response.ok) throw new Error(`Could not read the lossless manifest (HTTP ${response.status}).`);
        manifest = await response.text();
        mpdUrl = response.url || mpdUrl;
    }
    const manifestDuration = getDashManifestDuration(manifest);
    if (manifestDuration > 0 && manifestDuration <= 35) {
        throw new Error('This source is only a preview and cannot be saved as a full song.');
    }
    const template = manifest.match(/<SegmentTemplate\b[^>]*>/i)?.[0] || '';
    const rawInitializationUrl = xmlAttribute(template, 'initialization');
    const rawMediaTemplate = xmlAttribute(template, 'media');
    const baseUrl = manifest.match(/<BaseURL[^>]*>([^<]+)<\/BaseURL>/i)?.[1]?.replace(/&amp;/g, '&').trim();
    let segmentBase = mpdUrl;
    try {
        if (baseUrl) segmentBase = /^https?:\/\//i.test(baseUrl) ? baseUrl : new URL(baseUrl, mpdUrl).toString();
    } catch { /* retain manifest URL as the base */ }
    let initializationUrl = rawInitializationUrl;
    let mediaTemplate = rawMediaTemplate;
    try {
        initializationUrl = new URL(rawInitializationUrl, segmentBase).toString();
        mediaTemplate = new URL(rawMediaTemplate, segmentBase).toString();
    } catch { /* preserve the source values and let the transfer report the error */ }
    const startNumber = Number(xmlAttribute(template, 'startNumber') || 1);
    const timeline = manifest.match(/<SegmentTimeline>([\s\S]*?)<\/SegmentTimeline>/i)?.[1] || '';
    const segmentCount = [...timeline.matchAll(/<S\b([^>]*)\/?\s*>/gi)].reduce((count, match) => {
        const repeat = Number(match[1].match(/\br="(-?\d+)"/i)?.[1] || 0);
        return count + Math.max(1, repeat + 1);
    }, 0);
    if (!rawInitializationUrl || !rawMediaTemplate || !segmentCount || !mediaTemplate.includes('$Number$')
        || !/^https?:\/\//i.test(initializationUrl) || !/^https?:\/\//i.test(mediaTemplate)
        || /\br="-\d+"/i.test(timeline)) {
        throw new Error('This lossless stream cannot be packaged for offline playback.');
    }

    const partial = `${destination}.part`;
    const packageDirectory = destination.replace(/\.mpd$/i, '.dash');
    const partialDirectory = `${packageDirectory}.part`;
    await removeIfPresent(partial);
    await removeIfPresent(partialDirectory);
    await RNFS.mkdir(partialDirectory);
    let bytes = 0;
    try {
        const initializationPath = `${partialDirectory}/init.m4s`;
        const initialization = await downloadDashResource(initializationUrl, initializationPath);
        if (initialization.statusCode < 200 || initialization.statusCode >= 300) throw new Error(`Audio initialization failed (HTTP ${initialization.statusCode}).`);
        bytes += initialization.bytesWritten;
        for (let index = 0; index < segmentCount; index += 1) {
            if (shouldCancel?.()) throw new DownloadCancelledError();
            const segmentUrl = mediaTemplate.replace('$Number$', String(startNumber + index));
            const segmentPath = `${partialDirectory}/segment-${startNumber + index}.m4s`;
            const segment = await downloadDashResource(segmentUrl, segmentPath);
            if (segment.statusCode < 200 || segment.statusCode >= 300) throw new Error(`Audio segment ${index + 1} failed (HTTP ${segment.statusCode}).`);
            bytes += segment.bytesWritten;
            onProgress?.({ progress: Math.min(0.98, startAt + ((index + 1) / segmentCount) * (0.98 - startAt)), stage: 'downloading' });
        }
        if (shouldCancel?.()) throw new DownloadCancelledError();

        // A flattened sequence of fragmented MP4 chunks has no random-access index.
        // Retaining DASH structure lets ExoPlayer map a seek time to the right segment.
        const packageName = packageDirectory.substring(packageDirectory.lastIndexOf('/') + 1);
        let localTemplate = replaceXmlAttribute(template, 'initialization', `${encodeURIComponent(packageName)}/init.m4s`);
        localTemplate = replaceXmlAttribute(localTemplate, 'media', `${encodeURIComponent(packageName)}/segment-$Number$.m4s`);
        const localManifest = manifest.replace(template, localTemplate).replace(/<BaseURL\b[^>]*>[\s\S]*?<\/BaseURL>/gi, '');
        await RNFS.writeFile(partial, localManifest, 'utf8');

        await removeIfPresent(packageDirectory);
        await removeIfPresent(destination);
        await RNFS.moveFile(partialDirectory, packageDirectory);
        await RNFS.moveFile(partial, destination);
        return bytes + localManifest.length;
    } catch (error) {
        await removeIfPresent(partial);
        await removeIfPresent(partialDirectory);
        throw error;
    }
}

async function isUsableDashDownload(path: string): Promise<boolean> {
    const manifest = await RNFS.readFile(path, 'utf8').catch(() => '');
    if (!manifest) return false;
    const duration = getDashManifestDuration(manifest);
    return duration <= 0 || duration > 35;
}

const lookups = new Map<string, Promise<string | null>>();
export function findDownloadedTrack(track: Track): Promise<string | null> {
    const key = downloadBaseName(track);
    const pending = lookups.get(key);
    if (pending) return pending;
    const lookup = lookupDownload(track).finally(() => lookups.delete(key));
    lookups.set(key, lookup);
    return lookup;
}

async function lookupDownload(track: Track): Promise<string | null> {
    await ensureDownloadDirectory();
    const baseName = downloadBaseName(track);
    const directories = [DOWNLOAD_DIRECTORY, RNFS.DownloadDirectoryPath].filter(Boolean);
    for (const directory of directories) {
        for (const extension of AUDIO_EXTENSIONS) {
            const path = `${directory}/${baseName}.${extension}`;
            if (!(await RNFS.exists(path))) continue;
            if (extension === 'mpd' && !(await isUsableDashDownload(path))) continue;
            return path;
        }
    }
    return null;
}

export async function downloadTrackForOffline(
    track: Track,
    quality: string,
    onProgress?: (value: DownloadProgress) => void,
    shouldCancel?: () => boolean,
): Promise<OfflineDownload> {
    const baseName = downloadBaseName(track);
    // Each download entry point shares this basename, including the temporary
    // files and sidecars used to promote the completed download.
    const key = baseName.toLowerCase();
    if (shouldCancel?.()) throw new DownloadCancelledError();
    if (activeDownloads.has(key)) throw new Error('This song is already downloading.');
    activeDownloads.add(key);
    try {
        return await downloadOrReuseTrack(track, baseName, quality, onProgress, shouldCancel);
    } finally {
        activeDownloads.delete(key);
    }
}

async function downloadOrReuseTrack(
    track: Track,
    baseName: string,
    quality: string,
    onProgress?: (value: DownloadProgress) => void,
    shouldCancel?: () => boolean,
): Promise<OfflineDownload> {
    const existing = await findDownloadedTrack(track);
    if (existing) {
        const stat = await RNFS.stat(existing);
        return { path: existing, bytes: Number(stat.size), format: null };
    }

    onProgress?.({ progress: 0.03, stage: 'preparing' });
    await checkDownloadConnection(shouldCancel);
    let sourceUrl = '';
    let dashUrl = '';
    let dashXml: string | undefined;
    let extension = 'flac';
    let format: Omit<VerifiedFormat, 'bytes'> | null = null;
    let transferStart = 0.12;

    const stream = await API.getTrackStreamData(track, quality);
    if (shouldCancel?.()) throw new DownloadCancelledError();
    if ((stream.isDash && stream.dashXml) || /\.mpd(?:[?#]|$)/i.test(stream.url)) {
        dashUrl = stream.url;
        dashXml = stream.dashXml;
        extension = 'mpd';
        format = stream.format ? { ...stream.format, channels: 2 } : null;
        transferStart = 0.08;
    } else if (stream.url) {
        sourceUrl = stream.url;
        const codec = stream.format?.codec?.toLowerCase();
        let fallbackExtension = track.source === 'audius' ? 'mp3' : 'flac';
        if (codec === 'mp3') fallbackExtension = 'mp3';
        else if (codec === 'aac' || codec?.startsWith('mp4a')) fallbackExtension = 'm4a';
        extension = fileExtension(stream.url, fallbackExtension);
        format = stream.format ? { ...stream.format, channels: 2 } : null;
    } else {
        throw new Error('No offline source is currently available for this song.');
    }

    const destination = `${DOWNLOAD_DIRECTORY}/${baseName}.${extension}`;
    // Resolve can take several seconds. Recheck the preference and connection
    // before starting the audio transfer, then let the existing cancel path run.
    await checkDownloadConnection(shouldCancel);
    if (dashUrl || dashXml) onProgress?.({ progress: transferStart, stage: 'downloading' });
    const bytes = dashUrl || dashXml
        ? await downloadDashAudio(dashUrl, destination, transferStart, onProgress, shouldCancel, dashXml)
        : await downloadAtomically(sourceUrl, destination, transferStart, onProgress, shouldCancel);
    onProgress?.({ progress: 0.99, stage: 'finishing' });

    const rawCover = track.album?.cover || track.coverUrl || '';
    const coverUrl = rawCover.startsWith('http') ? rawCover : rawCover ? API.getCoverUrl(rawCover, 640) : '';
    const coverFile = `${baseName}.jpg`;
    if (coverUrl) {
        await RNFS.downloadFile({ fromUrl: coverUrl, toFile: `${DOWNLOAD_DIRECTORY}/${coverFile}` }).promise.catch(() => null);
    }
    const metadata: DownloadMetadata = {
        title: track.title,
        artist: track.artist?.name || 'Unknown',
        quality: format
            ? `${format.codec?.toUpperCase() || 'FLAC'}${format.bitDepth ? ` ${format.bitDepth}-bit` : ''}${format.bitrate ? ` ${Math.max(32, Math.round(format.bitrate / 32000) * 32)}kbps` : ''}${format.sampleRate ? `/${format.sampleRate / 1000}kHz` : ''}`
            : track.audioQuality,
        coverFile: coverUrl ? coverFile : undefined,
        downloadedAt: new Date().toISOString(),
    };
    await RNFS.writeFile(`${DOWNLOAD_DIRECTORY}/${baseName}.json`, JSON.stringify(metadata), 'utf8');
    onProgress?.({ progress: 1, stage: 'finishing' });
    return { path: destination, bytes, format };
}

const metadataCache = new Map<string, { stamp: string; data: DownloadMetadata }>();
export async function listDownloadedTracks(): Promise<DownloadedTrackFile[]> {
    await ensureDownloadDirectory();
    const directories = [DOWNLOAD_DIRECTORY, RNFS.DownloadDirectoryPath].filter(Boolean);
    const seen = new Set<string>();
    const downloads: DownloadedTrackFile[] = [];
    for (const directory of directories) {
        const files = await RNFS.readDir(directory).catch(() => []);
        const listing = new Map(files.map(file => [file.name, file]));
        const audio = files.map(file => ({
            file,
            extension: file.name.match(/\.([^.]+)$/)?.[1].toLowerCase() || '',
        })).filter(({ file, extension }) => file.isFile() && AUDIO_EXTENSIONS.includes(extension));
        audio.sort((a, b) => AUDIO_EXTENSIONS.indexOf(a.extension) - AUDIO_EXTENSIONS.indexOf(b.extension)
            || a.file.name.localeCompare(b.file.name));
        // Validate in small batches, then pick the first usable format in sorted order.
        const results = await mapConcurrent(audio, 4, async ({ file, extension }) => {
            const name = file.name.replace(/\.[^/.]+$/, '');
            if (seen.has(name.toLowerCase())) return null;
            if (extension === 'mpd' && !(await isUsableDashDownload(file.path))) return null;
            let metadata: DownloadMetadata | null = null;
            const sidecar = listing.get(name + '.json');
            if (sidecar) {
                const stamp = sidecar.mtime && sidecar.mtime.getTime() + ':' + sidecar.size;
                const cached = metadataCache.get(sidecar.path);
                if (stamp && cached?.stamp === stamp) metadata = cached.data;
                else try {
                    metadata = JSON.parse(await RNFS.readFile(sidecar.path, 'utf8'));
                    if (stamp && metadata) {
                        metadataCache.set(sidecar.path, { stamp, data: metadata });
                        if (metadataCache.size > 1000) metadataCache.delete(metadataCache.keys().next().value!);
                    }
                } catch { /* legacy download without metadata */ }
            }
            const split = name.split(' - ');
            const coverFile = metadata?.coverFile || name + '.jpg';
            return {
                name,
                title: metadata?.title || (split.length > 1 ? split.slice(1).join(' - ') : name),
                artist: metadata?.artist || (split.length > 1 ? split[0] : 'Unknown'),
                quality: metadata?.quality,
                path: file.path,
                coverPath: listing.has(coverFile) ? directory + '/' + coverFile : undefined,
                size: Number(file.size),
                mtime: file.mtime ? new Date(file.mtime) : new Date(),
            };
        });
        for (const result of results) {
            if (!result || seen.has(result.name.toLowerCase())) continue;
            seen.add(result.name.toLowerCase());
            downloads.push(result);
        }
    }
    return downloads.sort((a, b) => b.mtime.getTime() - a.mtime.getTime());
}

export async function deleteDownloadedTrack(file: DownloadedTrackFile) {
    const directory = file.path.substring(0, file.path.lastIndexOf('/'));
    const companions = [file.path, `${directory}/${file.name}.dash`, `${directory}/${file.name}.jpg`, `${directory}/${file.name}.json`, `${directory}/${file.name}.lrc`];
    await Promise.all(companions.map(path => removeIfPresent(path)));
}
