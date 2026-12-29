package com.player.youtube

import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import okhttp3.OkHttpClient
import okhttp3.RequestBody.Companion.toRequestBody
import org.schabi.newpipe.extractor.NewPipe
import org.schabi.newpipe.extractor.ServiceList
import org.schabi.newpipe.extractor.downloader.Downloader
import org.schabi.newpipe.extractor.downloader.Request
import org.schabi.newpipe.extractor.downloader.Response
import org.schabi.newpipe.extractor.services.youtube.YoutubeJavaScriptPlayerManager
import org.schabi.newpipe.extractor.stream.AudioStream
import org.schabi.newpipe.extractor.stream.StreamInfo
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicLong

/**
 * YouTube audio on the phone itself, the way BitChord does it: NewPipe
 * Extractor asks YouTube from this device's own connection (a home or mobile
 * IP YouTube trusts), so no server or account is needed. The last fallback
 * after the lossless server and JioSaavn.
 */
class YouTubeAudioModule(context: ReactApplicationContext) : ReactContextBaseJavaModule(context) {
    override fun getName() = "YouTubeAudio"

    private val worker = Executors.newSingleThreadExecutor()

    // Keep extraction serialized. New selections supersede stale work at the
    // next safe boundary, without clearing a cache while another job uses it.
    private val selection = AtomicLong()
    private val speculative = AtomicLong()

    @ReactMethod
    fun resolve(videoId: String, promise: Promise) {
        val ticket = selection.incrementAndGet()
        enqueue(videoId, promise) { selection.get() == ticket }
    }

    @ReactMethod
    fun prefetch(videoId: String, promise: Promise) {
        val current = selection.get()
        val ticket = speculative.incrementAndGet()
        enqueue(videoId, promise) { selection.get() == current && speculative.get() == ticket }
    }

    private fun enqueue(videoId: String, promise: Promise, active: () -> Boolean) {
        worker.execute {
            if (!active()) { promise.resolve(null); return@execute }
            try {
                ensureInit()
                var info = fetchInfo(videoId)
                var audio = firstPlayable(info, active)
                if (!active()) { promise.resolve(null); return@execute }
                if (audio == null) {
                    // Every link was refused (403): the cached YouTube player code
                    // is out of date. Drop it and ask for fresh links once.
                    YoutubeJavaScriptPlayerManager.clearAllCaches()
                    info = fetchInfo(videoId)
                    audio = firstPlayable(info, active)
                    if (!active()) { promise.resolve(null); return@execute }
                }
                if (audio == null) { promise.reject("NO_AUDIO", "No audio stream for $videoId"); return@execute }
                val map = Arguments.createMap()
                map.putString("url", audio.content)
                map.putString("codec", audio.format?.name ?: "")
                map.putInt("bitrate", audio.averageBitrate)
                map.putDouble("duration", info.duration.toDouble())
                promise.resolve(map)
            } catch (e: Exception) {
                promise.reject("YOUTUBE_FAILED", e.message ?: e.javaClass.simpleName)
            }
        }
    }

    private fun fetchInfo(videoId: String): StreamInfo =
        StreamInfo.getInfo(ServiceList.YouTube, "https://www.youtube.com/watch?v=$videoId")

    /** ExoPlayer plays both; prefer M4A/AAC, then the highest bitrate, skipping links YouTube refuses. */
    private fun firstPlayable(info: StreamInfo, active: () -> Boolean): AudioStream? = info.audioStreams
        .filter { !it.content.isNullOrEmpty() && it.isUrl }
        .sortedWith(compareByDescending<AudioStream> { it.format?.name == "M4A" }.thenByDescending { it.averageBitrate })
        .take(3)
        .firstOrNull { active() && opens(it.content) }

    /** Asks for the first bytes only. A slow network is left for the player to judge. */
    private fun opens(url: String): Boolean = try {
        probe.newCall(okhttp3.Request.Builder().url(url).header("Range", "bytes=0-1").build())
            .execute().use { it.isSuccessful }
    } catch (_: java.io.IOException) { true }

    companion object {
        private val probe = OkHttpClient.Builder().callTimeout(4, TimeUnit.SECONDS).build()
        @Volatile private var initialised = false
        @Synchronized private fun ensureInit() {
            if (!initialised) { NewPipe.init(OkHttpDownloader()); initialised = true }
        }
    }
}

/** NewPipe's network calls through OkHttp (already in the app via React Native). */
private class OkHttpDownloader : Downloader() {
    private val client = OkHttpClient.Builder().readTimeout(30, TimeUnit.SECONDS).build()

    override fun execute(request: Request): Response {
        val body = request.dataToSend()?.toRequestBody()
        val builder = okhttp3.Request.Builder().url(request.url()).method(request.httpMethod(), body)
            .header("User-Agent", "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36")
        request.headers().forEach { (name, values) ->
            builder.removeHeader(name)
            values.forEach { builder.addHeader(name, it) }
        }
        client.newCall(builder.build()).execute().use { res ->
            return Response(res.code, res.message, res.headers.toMultimap(), res.body?.string(), res.request.url.toString())
        }
    }
}
