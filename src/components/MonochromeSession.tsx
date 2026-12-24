import React, { useCallback, useEffect, useRef, useState } from 'react';
import { DeviceEventEmitter, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { WebView, type WebViewMessageEvent } from 'react-native-webview';

import {
    MONOCHROME_CONNECT_EVENT,
    MONOCHROME_ORIGIN,
    MONOCHROME_RESULT_EVENT,
    MONOCHROME_SITEKEY,
    needsSession,
    saveSession,
} from '../services/monochrome';

/**
 * Mints the short-lived session that Monochrome's stream endpoint wants.
 *
 * It is minted behind a Cloudflare Turnstile challenge tied to the site's own
 * origin, so the widget runs inside a WebView on that origin.
 *
 * Two modes. On its own ('quiet') the WebView stays off-screen and gives up the
 * moment Turnstile wants a tap: the challenge is never put in front of anyone
 * and the song simply plays from another source. When the person asks for it in
 * Settings ('asked') the challenge is shown, because they chose to answer it.
 * Nothing is ever solved on their behalf.
 */

const MINT_TIMEOUT_MS = 50000;
/** Wait this long after a quiet failure before trying again. */
const RETRY_DELAY_MS = 15 * 60 * 1000;
/** After a challenge that demanded a tap, back off for the rest of the day. */
const INTERACTIVE_BACKOFF_MS = 12 * 60 * 60 * 1000;

type Mode = 'quiet' | 'asked';
type Payload = { ok?: boolean; session?: string; expires?: number; interactive?: boolean };

const injected = (mode: Mode) => `(function () {
  var send = function (payload) {
    window.ReactNativeWebView.postMessage(JSON.stringify(payload));
  };
  var asked = ${mode === 'asked'};
  try {
    var held = localStorage.getItem('playback-session');
    if (held) {
      var parsed = JSON.parse(held);
      if (parsed && parsed.session && parsed.expires * 1000 > Date.now()) {
        send({ ok: true, session: parsed.session, expires: parsed.expires });
        return;
      }
    }
  } catch (e) { /* fall through to a fresh challenge */ }
  var done = false;
  var finish = function (payload) { if (!done) { done = true; send(payload); } };
  var script = document.createElement('script');
  script.src = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
  script.async = true;
  script.onerror = function () { finish({ ok: false }); };
  script.onload = function () {
    if (!window.turnstile) return finish({ ok: false });
    var box = document.createElement('div');
    box.setAttribute('style', asked
      ? 'position:fixed;inset:0;z-index:2147483647;display:flex;align-items:center;'
        + 'justify-content:center;background:#0b0b0b'
      : 'position:fixed;left:-9999px;top:-9999px;width:1px;height:1px;overflow:hidden;'
        + 'opacity:0;pointer-events:none');
    document.body.appendChild(box);
    try {
      window.turnstile.render(box, {
        sitekey: ${JSON.stringify(MONOCHROME_SITEKEY)},
        appearance: asked ? 'always' : 'interaction-only',
        // Unasked, a challenge that wants a tap is abandoned, never shown.
        'before-interactive-callback': function () {
          if (!asked) finish({ ok: false, interactive: true });
        },
        'error-callback': function () { finish({ ok: false }); },
        callback: function (token) {
          fetch('https://conductor.monochrome.st/session', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ token: token }),
          }).then(function (res) { return res.json(); }).then(function (body) {
            if (body && body.session) finish({ ok: true, session: body.session, expires: body.expires });
            else finish({ ok: false });
          }).catch(function () { finish({ ok: false }); });
        },
      });
    } catch (e) { finish({ ok: false }); }
  };
  document.head.appendChild(script);
})(); true;`;

export default function MonochromeSession(): React.ReactElement | null {
    const [mode, setMode] = useState<Mode | null>(null);
    const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

    const stop = useCallback(() => {
        if (timerRef.current) clearTimeout(timerRef.current);
        timerRef.current = null;
        setMode(null);
    }, []);

    // Quiet attempt on start, and again whenever one finishes.
    useEffect(() => {
        let alive = true;
        void (async () => {
            if (!alive || mode) return;
            if (await needsSession() && alive) setMode('quiet');
        })();
        return () => { alive = false; };
    }, [mode]);

    // "Connect" in Settings: show the challenge, because it was asked for.
    useEffect(() => {
        const sub = DeviceEventEmitter.addListener(MONOCHROME_CONNECT_EVENT, () => {
            if (timerRef.current) clearTimeout(timerRef.current);
            setMode('asked');
        });
        return () => sub.remove();
    }, []);

    useEffect(() => {
        if (!mode) return;
        timerRef.current = setTimeout(() => {
            if (mode === 'asked') DeviceEventEmitter.emit(MONOCHROME_RESULT_EVENT, { ok: false });
            stop();
        }, MINT_TIMEOUT_MS);
        return () => { if (timerRef.current) clearTimeout(timerRef.current); };
    }, [mode, stop]);

    const onMessage = useCallback((event: WebViewMessageEvent) => {
        let payload: Payload;
        try {
            payload = JSON.parse(event.nativeEvent.data);
        } catch {
            return;
        }
        const asked = mode === 'asked';
        if (payload.ok && payload.session && payload.expires) {
            void saveSession({ session: payload.session, expires: payload.expires });
            if (asked) DeviceEventEmitter.emit(MONOCHROME_RESULT_EVENT, { ok: true, expires: payload.expires });
            stop();
            return;
        }
        stop();
        if (asked) {
            DeviceEventEmitter.emit(MONOCHROME_RESULT_EVENT, { ok: false });
            return;
        }
        // A challenge that wanted a tap will not pass quietly any time soon.
        timerRef.current = setTimeout(() => setMode('quiet'),
            payload.interactive ? INTERACTIVE_BACKOFF_MS : RETRY_DELAY_MS);
    }, [mode, stop]);

    if (!mode) return null;
    const asked = mode === 'asked';
    return (
        <View style={asked ? styles.shown : styles.hidden} pointerEvents={asked ? 'auto' : 'none'}>
            <WebView
                source={{ uri: MONOCHROME_ORIGIN }}
                injectedJavaScript={injected(mode)}
                onMessage={onMessage}
                onError={() => {
                    if (asked) DeviceEventEmitter.emit(MONOCHROME_RESULT_EVENT, { ok: false });
                    stop();
                }}
                javaScriptEnabled
                domStorageEnabled
                mediaPlaybackRequiresUserAction
                style={styles.web}
            />
            {asked ? (
                <TouchableOpacity
                    onPress={() => { DeviceEventEmitter.emit(MONOCHROME_RESULT_EVENT, { ok: false }); stop(); }}
                    style={styles.cancel}
                    accessibilityRole="button"
                    accessibilityLabel="Cancel connecting to Monochrome"
                >
                    <Text style={styles.cancelText}>Cancel</Text>
                </TouchableOpacity>
            ) : null}
        </View>
    );
}

const styles = StyleSheet.create({
    // Off-screen: unasked, the challenge is never put in front of anyone.
    hidden: { position: 'absolute', width: 1, height: 1, left: -10, top: -10, opacity: 0 },
    shown: { ...StyleSheet.absoluteFillObject, zIndex: 9999, backgroundColor: '#0b0b0b' },
    web: { flex: 1, backgroundColor: 'transparent' },
    cancel: { position: 'absolute', top: 44, right: 20, paddingHorizontal: 16, paddingVertical: 10 },
    cancelText: { color: '#fff', fontSize: 16 },
});
