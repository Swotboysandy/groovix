import React, { useCallback, useEffect, useRef, useState } from 'react';
import { StyleSheet, View } from 'react-native';
import { WebView, type WebViewMessageEvent } from 'react-native-webview';

import {
    MONOCHROME_ORIGIN,
    MONOCHROME_SITEKEY,
    needsSession,
    saveSession,
    type MonochromeSessionValue,
} from '../services/monochrome';

/**
 * Mints the short-lived session that Monochrome's stream endpoint wants.
 *
 * It is minted behind a Cloudflare Turnstile challenge that is tied to the
 * site's own origin, so the widget is rendered inside a WebView on that origin,
 * exactly as the website does it. Turnstile usually passes without anyone
 * touching it; when it does ask for a tap, the WebView is shown so the person
 * can answer it themselves. Nothing is typed or solved on their behalf.
 */

const MINT_TIMEOUT_MS = 50000;
/** Wait this long after a failure before trying again. */
const RETRY_DELAY_MS = 15 * 60 * 1000;

const INJECTED = `(function () {
  var send = function (payload) {
    window.ReactNativeWebView.postMessage(JSON.stringify(payload));
  };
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
    box.setAttribute('style', 'position:fixed;inset:0;z-index:2147483647;display:flex;'
      + 'align-items:center;justify-content:center;background:#0b0b0b');
    document.body.appendChild(box);
    try {
      window.turnstile.render(box, {
        sitekey: ${JSON.stringify(MONOCHROME_SITEKEY)},
        appearance: 'interaction-only',
        'before-interactive-callback': function () { send({ interactive: true }); },
        'after-interactive-callback': function () { send({ interactive: false }); },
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
    const [minting, setMinting] = useState(false);
    const [interactive, setInteractive] = useState(false);
    const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

    const stop = useCallback(() => {
        if (timerRef.current) clearTimeout(timerRef.current);
        timerRef.current = null;
        setMinting(false);
        setInteractive(false);
    }, []);

    useEffect(() => {
        let alive = true;
        const check = async () => {
            if (!alive || minting) return;
            if (await needsSession()) {
                if (alive) setMinting(true);
            }
        };
        void check();
        return () => { alive = false; };
        // Re-checked whenever a mint finishes.
    }, [minting]);

    useEffect(() => {
        if (!minting) return;
        timerRef.current = setTimeout(stop, MINT_TIMEOUT_MS);
        return () => { if (timerRef.current) clearTimeout(timerRef.current); };
    }, [minting, stop]);

    const onMessage = useCallback((event: WebViewMessageEvent) => {
        let payload: { ok?: boolean; session?: string; expires?: number; interactive?: boolean };
        try {
            payload = JSON.parse(event.nativeEvent.data);
        } catch {
            return;
        }
        if (typeof payload.interactive === 'boolean') {
            setInteractive(payload.interactive);
            return;
        }
        if (payload.ok && payload.session && payload.expires) {
            void saveSession({ session: payload.session, expires: payload.expires } as MonochromeSessionValue);
            stop();
            return;
        }
        stop();
        timerRef.current = setTimeout(() => setMinting(true), RETRY_DELAY_MS);
    }, [stop]);

    if (!minting) return null;
    return (
        <View style={interactive ? styles.shown : styles.hidden} pointerEvents={interactive ? 'auto' : 'none'}>
            <WebView
                source={{ uri: MONOCHROME_ORIGIN }}
                injectedJavaScript={INJECTED}
                onMessage={onMessage}
                onError={stop}
                javaScriptEnabled
                domStorageEnabled
                mediaPlaybackRequiresUserAction
                style={styles.web}
            />
        </View>
    );
}

const styles = StyleSheet.create({
    // Off-screen while Turnstile is deciding on its own.
    hidden: { position: 'absolute', width: 1, height: 1, left: -10, top: -10, opacity: 0 },
    shown: { ...StyleSheet.absoluteFillObject, zIndex: 9999, backgroundColor: '#0b0b0b' },
    web: { flex: 1, backgroundColor: 'transparent' },
});
