const test = require('node:test');
const assert = require('node:assert/strict');
const React = require('react');
const { act, create } = require('react-test-renderer');
const ts = require('typescript');
const fs = require('node:fs');
const raw = fs.readFileSync(require.resolve('../src/components/PlaybackDeck.tsx'), 'utf8');
const js = ts.transpileModule(raw, { compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.React, esModuleInterop: true, target: ts.ScriptTarget.ES2022 } }).outputText;
const out = {};
const listeners = new Set();
const AppState = {
    currentState: 'active',
    addEventListener(_, fn) { listeners.add(fn); return { remove: () => listeners.delete(fn) }; },
    change(state) { this.currentState = state; act(() => listeners.forEach(fn => fn(state))); },
};
new Function('require', 'exports', js)(key => key === 'react' ? React : key === 'react-native' ? { AppState } : 'Video', out);
global.IS_REACT_ACT_ENVIRONMENT = true;

function harness(getCurrentPosition) {
    const volumes = [], pauses = [], loads = [], ends = [];
    let tree;
    const a = { uri: 'a' }, b = { uri: 'b', bufferConfig: { maxBufferMs: 15000 } };
    const props = { source: a, standby: b, waiting: false, smooth: true, paused: false, volume: 0.6,
        onLoad: event => loads.push(event.duration), onEnd: () => ends.push(true) };
    const render = changes => act(() => {
        Object.assign(props, changes);
        const element = React.createElement(out.default, props);
        if (tree) tree.update(element);
        else tree = create(element, { createNodeMock: ({ props: p }) => ({
            getCurrentPosition, pause: () => pauses.push(p.source.uri), setVolume: n => volumes.push(n),
        }) });
    });
    render({});
    const videos = () => tree.root.findAllByType('Video').map(node => node.props);
    return { render, videos, volumes, pauses, loads, ends, a, b, primary: () => tree.root.findAllByType('Video')[0], close: () => act(() => tree.unmount()) };
}

test('screen off advances consecutive songs on the same native view without a standby load or fade timer', () => {
    const h = harness();
    try {
        const initial = h.primary();
        AppState.change('background');
        assert.equal(h.videos().length, 1);
        for (const uri of ['b','c','d']) {
            act(() => h.videos()[0].onEnd());
            h.render({ waiting: true, paused: true, standby: undefined });
            h.render({ waiting: false, paused: false, source: { uri } });
            assert.equal(h.primary(), initial);
            assert.equal(h.videos()[0].source.uri, uri);
            assert.equal(h.videos()[0].paused, false);
            act(() => h.videos()[0].onLoad({ duration: 120 }));
        }
        AppState.change('active');
        assert.equal(h.primary(), initial);
        assert.equal(h.videos()[0].source.uri, 'd');
        assert.equal(h.loads.length, 3);
        assert.deepEqual(h.pauses, []);
    } finally { h.close(); AppState.change('active'); }
});

test('screen off recovers a missing end event from native position and ignores paused and superseded probes', async () => {
    let finish;
    let position = 40;
    const h = harness(() => position === null ? new Promise(resolve => { finish = resolve; }) : Promise.resolve(position));
    const tick = () => new Promise(resolve => setTimeout(resolve, 420));
    try {
        AppState.change('background');
        h.render({ loadedDuration: 100 });
        await tick();
        assert.equal(h.ends.length, 0);
        position = null;
        h.render({ source: h.b });
        await tick();
        h.render({ source: { uri: 'c' }, paused: true });
        finish(100);
        position = 100;
        await tick();
        assert.equal(h.ends.length, 0);
        h.render({ paused: false });
        await tick();
        assert.equal(h.ends.length, 1);
    } finally { h.close(); AppState.change('active'); }
});

test('locking during a fade promotes the requested song immediately', () => {
    const h = harness();
    try {
        act(() => h.videos()[1].onLoad({ duration: 90 }));
        h.render({ source: h.b });
        AppState.change('background');
        assert.equal(h.videos().length, 1);
        assert.equal(h.videos()[0].source.uri, 'b');
        assert.equal(h.videos()[0].paused, false);
    } finally { h.close(); AppState.change('active'); }
});

test('standby stays silent until ready, then fades and promotes without reloading the queued source', async () => {
    const h = harness();
    try {
        const [, next] = h.videos();
        assert.equal(next.paused, true);
        assert.equal(next.volume, 0);
        assert.equal(next.showNotificationControls, false);
        act(() => next.onLoad({ duration: 100 }));
        assert.deepEqual(h.loads, []);
        act(() => h.videos()[0].onProgress({ currentTime: 99.2, seekableDuration: 100 }));
        assert.equal(h.ends.length, 1);
        h.render({ waiting: true, paused: true, standby: undefined });
        assert.equal(h.videos()[0].paused, false);
        h.render({ source: { uri: 'b' }, waiting: false, paused: false });
        await act(async () => { await new Promise(resolve => setTimeout(resolve, 850)); });
        assert.ok(h.volumes.length > 1 && h.volumes.at(-1) < 0.15);
        assert.deepEqual(h.pauses, ['a']);
        assert.equal(h.videos().length, 1);
        assert.equal(h.videos()[0].source, h.b);
        assert.equal(h.videos()[0].showNotificationControls, true);
        assert.deepEqual(h.loads, [100]);
    } finally { h.close(); }
});

test('failed preload, superseded skip and pause never take over playback', () => {
    const h = harness();
    try {
        act(() => h.videos()[1].onError({}));
        assert.equal(h.videos().length, 1);
        h.render({ source: { uri: 'c' }, standby: undefined });
        assert.equal(h.videos()[0].paused, false);
        assert.equal(h.videos()[1].paused, true);
        act(() => h.videos()[1].onLoad({ duration: 80 }));
        h.render({ source: { uri: 'd' } });
        assert.equal(h.videos()[1].source.uri, 'd');
        h.render({ smooth: false, paused: true });
        assert.ok(h.videos().every(item => item.paused));
        assert.deepEqual(h.loads, []);
    } finally { h.close(); }
});

test('manual selection keeps playing until ready but never restarts paused audio', () => {
    const h = harness();
    try {
        h.render({ waiting: true, paused: true, standby: undefined });
        assert.equal(h.videos()[0].paused, false);
        h.render({ waiting: false, source: h.a, smooth: false, paused: true });
        h.render({ waiting: true, smooth: true, paused: true });
        assert.equal(h.videos()[0].paused, true);
        h.render({ waiting: false, source: { uri: 'd' }, paused: false });
        assert.equal(h.videos()[0].paused, true);
        act(() => h.videos()[1].onLoad({ duration: 150 }));
        assert.equal(h.videos()[0].source.uri, 'd');
        assert.equal(h.videos()[0].paused, false);
        assert.deepEqual(h.loads, [150]);
    } finally { h.close(); }
});
