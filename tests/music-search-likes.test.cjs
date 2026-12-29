// In-memory checks for progressive search and saved release identities.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ts = require(process.env.GROOVIX_TYPESCRIPT || 'typescript');

function loader(mocks = {}, fetch = async () => { throw Error('Unexpected request'); }, schedule = setTimeout) {
    const modules = new Map();
    function load(file) {
        if (modules.has(file)) return modules.get(file);
        const exports = {};
        modules.set(file, exports);
        const js = ts.transpileModule(fs.readFileSync(file, 'utf8'), {
            compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, esModuleInterop: true },
        }).outputText;
        const localRequire = name => {
            if (Object.hasOwn(mocks, name)) return mocks[name];
            if (!name.startsWith('.') || name.includes('private')) throw Error('Unmocked module ' + name);
            return load(path.resolve(path.dirname(file), name + '.ts'));
        };
        new Function('exports', 'require', 'fetch', 'setTimeout', js)(exports, localRequire, fetch, schedule);
        return exports;
    }
    return file => load(path.resolve(__dirname, '..', file));
}

const empty = () => ({ tracks: [], albums: [], artists: [], playlists: [], continuation: null });
const song = (id, title, artist = 'Artist') => ({
    id, title, artist: { id: 1, name: artist }, duration: 210, album: { id: 0, title: '', cover: '' },
    ...(id < 0 ? { ytVideoId: 'v' + id } : { source: 'tidal' }),
});
const api = {
    searchQobuz: async () => [], searchRhythmax: async () => [], searchSaavn: async () => [],
    searchTidalHost: async () => ({}),
};

test('direct TIDAL outranks earlier host and Music results in preview and submitted search', async () => {
    const direct = Promise.withResolvers();
    const search = loader({
        './ytmusic': { searchMusic: async () => ({ ...empty(), tracks: [song(-2, 'Moon')] }), searchVideos: async () => [] },
        '../api': { API: { ...api, searchTidalDirect: () => direct.promise, searchTidalHost: async () => ({ tracks: [song(4, 'Moon')] }) } },
    })('src/services/search.ts');
    const pending = search.searchWithPlaybackFallback('Moon', 'songs');
    await new Promise(resolve => setImmediate(resolve));
    direct.resolve([song(8, 'Moon')]);
    const result = await pending;
    assert.deepEqual(result.tracks.map(row => row.id), [8]);
    assert.equal(search.searchRowID(result.tracks[0]), 'search-song-tidal-direct-8');
    assert.deepEqual((await search.searchPreview('Moon')).tracks.map(row => row.id), [8]);
});

test('TIDAL priority, lyrics and continuation survive parallel searches, duplicates and failures', async () => {
    const calls = [];
    const updates = [];
    const late = Promise.withResolvers();
    const first = Promise.withResolvers();
    const search = loader({
        './ytmusic': {
            searchMusic: async (_, category, token) => {
                calls.push(token || category);
                return { ...empty(), tracks: token ? [song(-4, 'Sunrise (Live)'), song(-5, 'Sunrise Acoustic')]
                    : [song(-2, 'Lyrics answer'), song(-1, 'Sunrise')], continuation: token ? null : 'more' };
            },
            searchVideos: async () => { calls.push('videos'); return [song(-3, 'Sunrise (Official Video)'), song(-4, 'Sunrise (Live)')]; },
        },
        '../api': { API: {
            searchQobuz: () => { calls.push('qobuz'); return late.promise; },
            searchRhythmax: async () => { calls.push('rhythmax'); throw Error('offline'); },
            searchSaavn: async () => { calls.push('saavn'); return [song(4, 'Unrelated')]; },
            searchTidalHost: async (_, section, host) => { calls.push(host); assert.equal(section, 'tracks'); return { tracks: [song(9, 'Sunrise')] }; },
        } },
    })('src/services/search.ts');
    const pending = search.searchWithPlaybackFallback('Sunrise', 'songs', undefined, page => {
        updates.push(page.tracks.map(t => t.id));
        first.resolve(page);
    });
    assert.equal((await first.promise).tracks[0].id, 9);
    assert.deepEqual(new Set(calls), new Set(['all', 'songs', 'videos', 'qobuz', 'rhythmax', 'saavn', 'hifi', 'monochrome']));
    const count = calls.length;
    const next = await search.searchWithPlaybackFallback('Sunrise', 'songs', 'more');
    assert.deepEqual(calls.slice(count), ['more']);
    late.resolve([{ ...song(10, 'Sunrise Remix'), source: 'qobuz' }]);
    const final = await pending;
    assert.deepEqual(final.tracks.map(t => t.id), [9, -2, -4, 10]);
    assert.equal(final.continuation, 'more');
    for (const ids of updates) assert.deepEqual(ids, final.tracks.slice(0, ids.length).map(t => t.id));
    assert.deepEqual(search.appendSearchRows(final.tracks, next.tracks).map(t => t.id), [9, -2, -4, 10, -5]);
    await search.searchWithPlaybackFallback(' sunrise ', 'songs');
    assert.equal(calls.filter(name => name === 'qobuz').length, 1);
    assert.equal(calls.filter(name => name === 'rhythmax').length, 2);
});

const settled = () => new Promise(resolve => setImmediate(resolve));

test('exact-title uploads wait for Music during the head start, including in Jam Songs', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    for (const tab of ['all', 'songs']) {
        const music = Promise.withResolvers();
        const updates = [];
        const search = loader({
            './ytmusic': { searchMusic: () => music.promise, searchVideos: async () => [song(-1, 'Pasoori', 'Zed70')] },
            '../api': { API: api },
        })('src/services/search.ts');
        const pending = search.searchWithPlaybackFallback('pasoori', tab, undefined, page => updates.push(page));
        await settled();
        t.mock.timers.tick(1199);
        await settled();
        assert.equal(updates.length, 0);
        music.resolve({ ...empty(), tracks: [song(-2, 'Pasoori', 'Ali Sethi, Shae Gill')] });
        const final = await pending;
        assert.deepEqual(updates.map(page => page.tracks[0].id), [-2, -2]);
        assert.deepEqual(final.tracks.map(row => row.id), [-2, -1]);
    }
});

test('late Music takes the lead once with its best answer, browse rows and token, then extras append', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const music = Promise.withResolvers();
    const late = Promise.withResolvers();
    const updates = [];
    const artist = { id: 8, name: 'Moon Band' };
    const topBrowse = { ...artist, id: -8, ytBrowseId: 'UC-band' };
    const topVideo = song(-9, 'Moon (Official Video)', 'Moon Band');
    const search = loader({
        './ytmusic': { searchMusic: () => music.promise, searchVideos: async () => [] },
        '../api': { API: { ...api, searchQobuz: () => late.promise,
            searchSaavn: async () => [song(1, 'Moon', 'Uploader'), song(2, 'Moon', 'Moon Band'), song(3, 'Other')],
            searchTidalHost: async (_, section) => section === 'artists' ? { artists: [artist] } : {},
        } },
    })('src/services/search.ts');
    const result = search.searchWithPlaybackFallback('Moon', 'all', undefined, page => updates.push(page));
    await settled();
    t.mock.timers.tick(1200);
    await settled();
    assert.deepEqual(updates[0].tracks.map(row => row.id), [1, 2]);
    assert.equal(updates[0].provider, 'playback');
    music.resolve({ ...empty(), tracks: [song(-3, 'Moon Live'), song(-2, 'Moon', 'Moon Band')],
        artists: [topBrowse], topVideo, topBrowse, continuation: 'more' });
    await settled();
    assert.equal(updates[1].provider, 'youtube');
    late.resolve([{ ...song(4, 'Moon', 'Another artist'), popularity: 99 }]);
    const final = await result;
    assert.deepEqual(updates.map(page => page.tracks.map(row => row.id)), [[1, 2], [-2, -3, 1], [-2, -3, 1, 4]]);
    assert.deepEqual(final.artists, [topBrowse]);
    assert.equal(final.topBrowse, topBrowse);
    assert.equal(final.topVideo, topVideo);
    assert.equal(final.continuation, 'more');
});

test('on Music failure popular or co-credited releases beat unknown exact titles, otherwise provider order holds', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const updates = [];
    const search = loader({
        './ytmusic': { searchMusic: async () => { throw Error('offline'); },
            searchVideos: async () => [song(-1, 'Pasoori', 'Zed70')] },
        '../api': { API: { ...api, searchSaavn: async () => [
            song(2, 'Pasoori Live', 'First'), song(3, 'Pasoori', 'Second'),
            song(4, 'Pasoori (From Coke Studio)', 'Ali Sethi, Shae Gill'),
        ], searchRhythmax: async () => [{ ...song(5, 'Pasoori (Season 14)', 'Coke Studio'), popularity: 90 }] } },
    })('src/services/search.ts');
    const result = search.searchWithPlaybackFallback('Pasoori', 'all', undefined, page => updates.push(page));
    await settled();
    t.mock.timers.tick(1199);
    await settled();
    assert.deepEqual(updates.map(page => page.tracks[0].id), [5]);
    t.mock.timers.tick(1);
    const final = await result;
    assert.equal(final.provider, 'playback');
    assert.deepEqual(final.tracks.map(row => row.id), [5, 4, -1, 2, 3]);
    assert.equal(updates.at(-1), final);
});

test('a stalled source expires independently and cannot publish after the deadline', { timeout: 3000 }, async () => {
    const stalled = Promise.withResolvers();
    const updates = [];
    const search = loader({
        './ytmusic': { searchMusic: async () => empty(), searchVideos: async () => [song(-1, 'Moon Live')] },
        '../api': { API: { ...api, searchQobuz: () => stalled.promise } },
    }, undefined, (run, ms) => setTimeout(run, Math.min(ms, 25)))('src/services/search.ts');
    const page = await search.searchWithPlaybackFallback('Moon', 'songs', undefined, result => updates.push(result.tracks.length));
    assert.deepEqual(page.tracks.map(row => row.id), [-1]);
    stalled.resolve([song(2, 'Moon Remix')]);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(updates, [1]);
});

test('browse tabs append only openable, matching catalogue items and keep Music browse ids', async () => {
    for (const [tab, item, other] of [
        ['albums', { id: 11, title: 'Moon' }, { id: 12, title: 'Moon Deluxe' }],
        ['artists', { id: 13, name: 'Moon' }, { id: 14, name: 'Moon Band' }],
        ['playlists', { id: 'list', title: 'Moon' }, { id: 'second', title: 'Moon Mix' }],
    ]) {
        const hosts = [];
        const search = loader({
            './ytmusic': { searchMusic: async () => ({ ...empty(), [tab]: [{ ...item, ytBrowseId: 'original' }] }) },
            '../api': { API: { searchTidalHost: async (_, key, host) => {
                hosts.push([key, host]);
                return { [key]: [item, other, { ...other, id: 0 }, { id: 16, name: 'Different' }] };
            } } },
        })('src/services/search.ts');
        const result = await search.searchWithPlaybackFallback('Moon', tab);
        assert.deepEqual(hosts, [[tab, 'hifi'], [tab, 'monochrome']]);
        assert.deepEqual(result[tab].map(i => i.ytBrowseId || i.id), ['original', other.id]);
    }
});

test('ordinary uploads retain actual video ids and skip upcoming, unavailable and non-video rows', async () => {
    const video = {
        videoId: 'upload', title: { runs: [{ text: 'Moon Live' }] }, ownerText: { runs: [{ text: 'Band' }] },
        lengthText: { simpleText: '1:02:03' }, thumbnail: { thumbnails: [{ url: 'https://example.test/art' }] },
    };
    const yt = loader({ '../api': { API: {} } }, async (url, init) => {
        assert.match(url, /^https:\/\/www\.youtube\.com\/youtubei\/v1\/search/);
        assert.equal(JSON.parse(init.body).context.client.clientName, 'WEB');
        const contents = [{ videoRenderer: video }, { videoRenderer: { ...video, upcomingEventData: {} } },
            { videoRenderer: { ...video, isPlayable: false } }, { playlistRenderer: video }];
        return Response.json({ contents: { twoColumnSearchResultsRenderer: { primaryContents: {
            sectionListRenderer: { contents: [{ itemSectionRenderer: { contents } }] },
        } } } });
    })('src/services/ytmusic.ts');
    const rows = await yt.searchVideos('Moon');
    assert.equal(rows.length, 1);
    assert.equal(rows[0].ytVideoId, 'upload');
    assert.equal(rows[0].duration, 3723);
    assert.ok(yt.isYouTubeOnly(rows[0]));
});

const loadApi = fetch => loader({
    './config/private': { HIFI_API_URL: 'https://server.test' },
    './store/appSettings': { loadAppSettings: async () => {} }, './services/lyrics': {}, './store/lyricsSettings': {}, 'crypto-js': {},
}, fetch)('src/api.ts').API;

test('catalogue mappers decode one layer of named, decimal and hex entities without changing identifiers', async () => {
    const artist = { id: 7, name: 'Ali &amp; Shae &amp;lt;' };
    const album = { id: 8, title: '&quot;Moon&quot; &lt;3', artist };
    const track = { id: 1, title: 'Pasoori song&#128151;&#128064;', artists: [artist], album };
    const playlist = { uuid: 'a&amp;b', title: 'Slowed &amp; Reverb', creator: { name: 'DJ&apos;s' } };
    const client = loadApi(async url => {
        if (url.includes('search.getResults')) return Response.json({ results: [{
            title: track.title, perma_url: 'https://example.test/song/token',
            more_info: { duration: 200, album: album.title, artistMap: { primary_artists: [artist] } },
        }] });
        if (url.includes('/search/tracks')) return Response.json({ tracks: { items: [{
            id: 'q', title: 'Love&#x1F497;', version: 'A&nbsp;&amp; B', performers: 'A &#38; B, MainArtist',
            album: { title: '&#38;amp; &#99999999; &#X1F440;' },
        }] } });
        return Response.json({ data: { tracks: [track], artists: [artist], albums: [album], playlists: [playlist] } });
    });
    const [saavn] = await client.searchSaavn('Moon');
    for (const host of ['hifi', 'monochrome']) {
        const section = async key => (await client.searchTidalHost('Moon', key, host))[key][0];
        const tidal = await section('tracks');
        for (const row of [saavn, tidal]) {
            assert.equal(row.title, 'Pasoori song💗👀');
            assert.equal(row.artist.name, 'Ali & Shae &lt;');
            assert.equal(row.album.title, '"Moon" <3');
        }
        assert.equal(tidal.artists[0].name, 'Ali & Shae &lt;');
        assert.equal((await section('artists')).name, 'Ali & Shae &lt;');
        const release = await section('albums');
        assert.equal(release.title, '"Moon" <3');
        assert.equal(release.artist.name, 'Ali & Shae &lt;');
        const mix = await section('playlists');
        assert.deepEqual([mix.id, mix.title, mix.creatorName], ['a&amp;b', 'Slowed & Reverb', "DJ's"]);
    }
    const [qobuz] = await client.searchQobuz('Moon');
    assert.deepEqual([qobuz.title, qobuz.artist.name, qobuz.album.title],
        ['Love💗 (A & B)', 'A & B', '&amp; &#99999999; 👀']);
});

test('HTML on a sleeping FLAC host leaves the other Tidal mirror and Saavn usable', async () => {
    const requests = [];
    const client = loadApi(async url => {
        requests.push(url);
        if (url.startsWith('https://server.test')) return new Response('<html>', { headers: { 'content-type': 'text/html' } });
        if (url.includes('search.getResults')) return Response.json({ results: [
            { title: 'Moon', perma_url: 'https://www.jiosaavn.com/song/moon/detail-token', image: 'cover', more_info: {
                duration: '200', artistMap: { primary_artists: [{ name: 'Singer' }] }, album: 'Moon album',
            } }, { title: 'Missing token' },
        ] });
        if (url.includes('webapi.get')) return Response.json({});
        return Response.json({ data: { items: [song(9, 'Moon')] } });
    });
    await assert.rejects(client.searchQobuz('Moon'));
    await assert.rejects(client.searchTidalHost('Moon', 'tracks', 'hifi'));
    assert.equal((await client.searchTidalHost('Moon', 'tracks', 'monochrome')).tracks[0].id, 9);
    const rows = await client.searchSaavn('Moon');
    assert.equal(rows.length, 1);
    assert.equal(rows[0].artist.name, 'Singer');
    assert.equal(rows[0].source, 'jiosaavn');
    assert.equal(rows[0].providerId, 'detail-token');
    client.resolveQobuz = async () => null;
    client.search = async () => [song(8, 'Moon', 'Unrelated artist')];
    await assert.rejects(client.getTrackStreamData(rows[0]), /No matching Tidal/);
    await client.getFreeFallbackStream(rows[0]);
    assert.ok(requests.some(url => /webapi.get.*token=detail-token$/.test(url)));
    assert.equal(requests.filter(url => url.includes('server.test')).length, 1);
    assert.ok(requests.every(url => !url.includes(String(rows[0].id))));
});

test('FLAC search keeps the provider id, version, artist and artwork used for playback', async () => {
    const client = loadApi(async () => Response.json({ tracks: { items: [
        { id: 'recording', title: 'Moon', version: 'Live', performer: { name: 'Band' }, album: { title: 'Night', image: { large: 'cover' } } },
    ] } }));
    const [row] = await client.searchQobuz('Moon');
    assert.deepEqual([row.source, row.providerId, row.title, row.artist.name, row.album.cover], ['qobuz', 'recording', 'Moon (Live)', 'Band', 'cover']);
});

test('likes survive concurrent writes and reload, and reopen the right album or playlist', async () => {
    const data = new Map([['groovix_listening_profile_v1', JSON.stringify({ likedTrackIds: [1] })]]);
    const store = () => loader({
        react: {}, '@react-navigation/native': {},
        '@react-native-async-storage/async-storage': { getItem: async key => data.get(key), setItem: async (key, value) => data.set(key, value) },
    })('src/store/likedReleases.ts');
    const yt = loader({ '../api': { API: {} } })('src/services/ytmusic.ts');
    const first = store();
    assert.deepEqual(await first.getLikedReleases(), { likedAlbums: [], likedPlaylists: [] });
    const album = { id: 22, title: 'Record', artist: { id: 1, name: 'Singer' }, cover: 'cover' };
    const playlist = { id: '22', title: 'Mix', creatorName: 'Owner', cover: 'image', duration: 90, numberOfTracks: 1 };
    const musicAlbum = { ...album, id: -1, ytBrowseId: 'MPRE-real' };
    const musicPlaylist = { ...playlist, id: 'VL-real', ytBrowseId: 'VL-real' };
    await Promise.all([album, playlist, musicAlbum, musicPlaylist].map(first.toggleLikedRelease));
    const reloaded = store();
    const saved = await reloaded.getLikedReleases();
    assert.deepEqual(saved.likedAlbums, [musicAlbum, album]);
    assert.deepEqual(saved.likedPlaylists, [musicPlaylist, playlist]);
    assert.equal(yt.releaseParams(saved.likedAlbums[0]).ytAlbumId, 'MPRE-real');
    assert.equal(yt.releaseParams(saved.likedAlbums[1]).albumId, 22);
    assert.equal(yt.releaseParams(saved.likedPlaylists[0]).ytPlaylistData.subtitle, 'Owner');
    assert.equal(yt.releaseParams(saved.likedPlaylists[1]).playlistId, '22');
    assert.equal(await reloaded.toggleLikedRelease({ ...musicAlbum, id: -99 }), false);
    assert.deepEqual((await reloaded.getLikedReleases()).likedAlbums, [album]);
    assert.equal(data.get('groovix_listening_profile_v1'), JSON.stringify({ likedTrackIds: [1] }));
});

test('liked imports follow renames and deletion without storing another copy of the songs', async () => {
    const item = { id: 'local', title: 'Mix', tracks: [{ resolved: song(7, 'Moon') }, {}] };
    let imports = [item];
    let saved;
    const store = loader({
        react: {}, '@react-navigation/native': {}, './importedPlaylists': { getImportedPlaylists: async () => imports },
        '@react-native-async-storage/async-storage': { getItem: async () => saved, setItem: async (_, value) => { saved = value; } },
    })('src/store/likedReleases.ts');
    await store.toggleLikedRelease(store.importedRelease(item));
    assert.ok(!saved.includes('Moon'));
    item.title = 'Renamed';
    assert.equal((await store.getLikedReleases()).likedPlaylists[0].title, 'Renamed');
    assert.deepEqual((await store.importedSongs(item.id)).map(row => row.id), [7]);
    imports = [];
    assert.deepEqual((await store.getLikedReleases()).likedPlaylists, []);
});

test('indexed merge preserves identity, prefix matches in either order, and live variants', () => {
    const { appendSearchRows } = loader({ '../api': { API: api }, './ytmusic': {} })('src/services/search.ts');
    for (const titles of [['Moon', 'Moon Audio'], ['Moon Audio', 'Moon']]) {
        const original = { ...song(1, titles[0]), isrc: 'ABC' };
        const input = [song(-1, titles[1]), song(-2, 'Moon Live'), { ...song(3, 'Other'), isrc: 'abc' },
            song(4, 'Moon', 'Other Artist'), song(1, 'Renamed'), song(-2, 'Renamed upload')];
        assert.deepEqual(appendSearchRows([original], input).map(t => t.id), [1, -2, 4]);
    }
});

test('shared search survives one cancelled consumer and stops after the last', async () => {
    const signals = [];
    const search = loader({ '../api': { API: api }, './ytmusic': {
        searchMusic: (_, __, ___, signal) => new Promise((resolve, reject) => {
            signals.push(signal);
            signal.addEventListener('abort', () => reject(Error('cancelled')));
        }),
    } })('src/services/search.ts');
    const a = new AbortController(), b = new AbortController();
    const one = search.searchYouTube('Moon', 'all', a.signal);
    const two = search.searchYouTube('Moon', 'all', b.signal);
    a.abort();
    assert.equal(signals.length, 1);
    assert.equal(signals[0].aborted, false);
    b.abort();
    await Promise.all([assert.rejects(one), assert.rejects(two)]);
    assert.equal(signals[0].aborted, true);
});

test('history migrates once, rotates at 20k, caches Replay and only rewrites one page', async () => {
    const key = 'groovix_play_history_v1';
    const entries = Array.from({ length: 20000 }, (_, i) => ({
        id: i < 2 ? 1 : 2, title: 'Old', artist: 'Artist', at: i, ms: 30000, play: true,
    }));
    const data = { [key]: JSON.stringify(entries) };
    let writes, reads = 0;
    const storage = {
        getItem: async k => data[k] ?? null,
        getMany: async keys => { reads++; return Object.fromEntries(keys.map(k => [k, data[k]])); },
        setMany: async values => { writes = values; Object.assign(data, values); },
    };
    const log = loader({ '@react-native-async-storage/async-storage': storage })('src/store/playHistory.ts');
    await log.recordListening(song(3, 'New'), Date.now(), 35000);
    const first = await log.replaySummary('ALL_TIME');
    assert.equal(first.totalPlays, 20000);
    assert.equal(first.distinctSongs, 3);
    assert.equal(await log.replaySummary('ALL_TIME'), first);
    assert.equal(reads, 1);
    await log.recordListening(song(3, 'New'), Date.now(), 35000);
    assert.equal(Object.keys(writes).length, 2);
    assert.equal(JSON.parse(writes[key + '_page_0']).length, 200);
    const second = await log.replaySummary('ALL_TIME');
    assert.equal(second.distinctSongs, 2);
    assert.equal(second.totalMs, 20000 * 30000 + 10000);
});

test('download listing reuses unchanged metadata and resolves covers from directory entries', async () => {
    let reads = 0, probes = 0, active = 0, peak = 0;
    const files = Array.from({ length: 250 }, (_, i) => ['mp3', 'json', 'jpg'].map(ext => ({
        name: i + '.' + ext, path: '/downloads/' + i + '.' + ext, size: 42,
        mtime: new Date(12345), isFile: () => true,
    }))).flat();
    const fsMock = {
        DocumentDirectoryPath: '/docs', DownloadDirectoryPath: '/downloads',
        exists: async path => { if (path.endsWith('.jpg')) probes++; return true; },
        readDir: async path => path === '/downloads' ? files : [],
        readFile: async () => {
            reads++; peak = Math.max(peak, ++active);
            await settled(); active--;
            return '{"artist":"Example"}';
        },
    };
    const { listDownloadedTracks } = loader({
        'react-native-fs': fsMock, '@react-native-community/netinfo': {}, '../store/preferences': {}, '../api': {},
    })('src/services/downloads.ts');
    const rows = await listDownloadedTracks();
    assert.equal(rows.length, 250);
    assert.ok(rows.every(row => row.coverPath && row.artist === 'Example'));
    assert.equal(peak, 4);
    await listDownloadedTracks();
    assert.equal(reads, 250);
    assert.equal(probes, 0);
    files[1].mtime = new Date(23456);
    await listDownloadedTracks();
    assert.equal(reads, 251);
});

test('Explore reuses active mood requests and evicts old pages', async () => {
    let requests = 0;
    const yt = loader({ '../api': { API: {} } }, async () => {
        requests++;
        return Response.json({});
    })('src/services/ytmusic.ts');
    const page = n => yt.moodPlaylists({ params: String(n), browseId: 'test' });
    await Promise.all([page(0), page(0)]);
    assert.equal(requests, 1);
    for (let i = 1; i <= 12; i++) await page(i);
    await page(12);
    assert.equal(requests, 13);
    await page(0);
    assert.equal(requests, 14);
});
