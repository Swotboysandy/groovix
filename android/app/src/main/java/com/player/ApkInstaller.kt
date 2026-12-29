package com.player

import android.Manifest
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.net.wifi.WifiManager
import android.os.Build
import android.os.Bundle
import android.os.PowerManager
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat
import android.provider.Settings
import androidx.core.content.FileProvider
import com.brentvatne.exoplayer.RemoteControlHooks
import com.facebook.react.ReactApplication
import com.facebook.react.bridge.LifecycleEventListener
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import com.facebook.react.common.LifecycleState
import com.facebook.react.interfaces.fabric.ReactSurface
import com.facebook.react.uimanager.UIManagerHelper
import com.facebook.react.uimanager.common.UIManagerType
import java.io.File

/**
 * Native module that triggers Android's package installer for a downloaded APK.
 * Uses FileProvider so the content:// URI is readable by the installer on Android 7+.
 */
class ApkInstaller(reactContext: ReactApplicationContext) :
    ReactContextBaseJavaModule(reactContext), LifecycleEventListener {

    override fun getName() = "ApkInstaller"

    @ReactMethod
    fun notificationStatus(promise: Promise) {
        val ctx = reactApplicationContext
        promise.resolve(runCatching {
            val manager = ctx.getSystemService(NotificationManager::class.java)
            val mode = ctx.getSystemService(android.media.AudioManager::class.java).ringerMode
            when {
                !NotificationManagerCompat.from(ctx).areNotificationsEnabled() -> "off"
                manager.currentInterruptionFilter != NotificationManager.INTERRUPTION_FILTER_ALL -> "dnd"
                mode == android.media.AudioManager.RINGER_MODE_SILENT -> "silent"
                mode == android.media.AudioManager.RINGER_MODE_VIBRATE -> "vibrate"
                else -> "on"
            }
        }.getOrDefault("unknown"))
    }

    // ReactDelegate unloads only its Activity surface. This one belongs to the
    // application ReactHost and never attaches to an Activity window.
    private var playerSurface: ReactSurface? = null
    private var session = 0
    private var taskGone = false

    init {
        reactContext.addLifecycleEventListener(this)
        RemoteControlHooks.onTaskRemoved = Runnable { onHostDestroy() }
    }

    @ReactMethod
    fun ensurePlayerSurface(promise: Promise) {
        reactApplicationContext.runOnUiQueueThread {
            if (playerSurface == null) {
                val app = reactApplicationContext.applicationContext
                val host = checkNotNull((app as ReactApplication).reactHost)
                session++
                val props = Bundle().apply { putInt("session", session) }
                playerSurface = host.createSurface(app, "GroovixPlayback", props)
                playerSurface?.start()
            }
            promise.resolve(session)
        }
    }

    private fun closeIfIdle() {
        if (!taskGone || RemoteControlHooks.playbackWanted) return
        if (RemoteControlHooks.paused) {
            RemoteControlHooks.paused = false
            RemoteControlHooks.setPlaybackWanted(reactApplicationContext, false)
        }
        playerSurface?.stop() // Fabric drops Video, releasing ExoPlayer and unbinding the service.
        playerSurface = null
    }

    // The headless task keeps timers running. RN 0.84 independently pauses
    // both Fabric mounts (source changes) and event beats (load, end, error).
    // Resume only those listeners, leaving the Activity and AppState alone.
    private fun backgroundMounts(enabled: Boolean) {
        if (reactApplicationContext.lifecycleState == LifecycleState.RESUMED) return
        val fabric = UIManagerHelper.getUIManager(reactApplicationContext, UIManagerType.FABRIC) ?: return
        fun update(listener: LifecycleEventListener?) {
            if (enabled) listener?.onHostResume() else listener?.onHostPause()
        }
        update(fabric as? LifecycleEventListener)
        update(fabric.eventDispatcher as? LifecycleEventListener)
    }

    // This module registers before Fabric. Wait for its pause/destroy callbacks
    // to finish before resuming mounts and event dispatch for playback.
    private fun resumeAfterLifecycleDispatch() {
        if (!RemoteControlHooks.playbackWanted) return
        val context = reactApplicationContext
        context.runOnUiQueueThread {
            if (RemoteControlHooks.playbackWanted && context.hasActiveReactInstance()) backgroundMounts(true)
        }
    }

    override fun onHostPause() = resumeAfterLifecycleDispatch()

    override fun onHostResume() {
        taskGone = false
        if (RemoteControlHooks.playbackWanted) RemoteControlHooks.setPlaybackWanted(reactApplicationContext, true)
    }

    override fun onHostDestroy() {
        taskGone = true
        // FabricEventDispatcher stops again on destroy, even after onHostPause.
        resumeAfterLifecycleDispatch()
        closeIfIdle()
    }

    // While music plays, a headless JS task keeps React Native's timers and
    // rendering running in the background, so the next song starts as fast as
    // in the foreground instead of waiting for the app to be opened again.
    private var keepAliveTaskId: Int? = null

    // The player only keeps the phone awake while it is playing. Between songs
    // nothing did, so with the screen off the phone could sleep before the next
    // song had loaded. These cover the whole time music is wanted.
    private val cpuLock by lazy {
        (reactApplicationContext.getSystemService(Context.POWER_SERVICE) as PowerManager)
            .newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "Groovix:Playback").apply { setReferenceCounted(false) }
    }
    @Suppress("DEPRECATION")
    private val wifiLock by lazy {
        (reactApplicationContext.applicationContext.getSystemService(Context.WIFI_SERVICE) as WifiManager)
            .createWifiLock(WifiManager.WIFI_MODE_FULL_HIGH_PERF, "Groovix:Playback").apply { setReferenceCounted(false) }
    }

    private fun holdAwake(on: Boolean) {
        try {
            if (on && !cpuLock.isHeld) cpuLock.acquire()
            if (!on && cpuLock.isHeld) cpuLock.release()
        } catch (_: Exception) { }
        try {
            if (on && !wifiLock.isHeld) wifiLock.acquire()
            if (!on && wifiLock.isHeld) wifiLock.release()
        } catch (_: Exception) { }
    }

    override fun invalidate() {
        reactApplicationContext.removeLifecycleEventListener(this)
        RemoteControlHooks.onTaskRemoved = null
        stopKeepAlive()
        super.invalidate()
    }

    @ReactMethod
    fun startKeepAlive() { beginPlayback("") }

    // Submit the Android start request before returning to the JS tap handler.
    // Queue the title and headless task first, ahead of onStartCommand on main.
    @ReactMethod(isBlockingSynchronousMethod = true)
    fun beginPlayback(title: String): Boolean {
        val context = reactApplicationContext
        val startNow = !RemoteControlHooks.playbackWanted && !RemoteControlHooks.pausedInForeground
        context.runOnUiQueueThread {
            RemoteControlHooks.playbackTitle = title.takeIf { it.isNotBlank() }
            RemoteControlHooks.paused = false
            if (startNow) RemoteControlHooks.playbackWanted = true
            else RemoteControlHooks.setPlaybackWanted(context, true)
            if (keepAliveTaskId != null) return@runOnUiQueueThread
            holdAwake(true)
            backgroundMounts(true)
            try {
                keepAliveTaskId = com.facebook.react.jstasks.HeadlessJsTaskContext.getInstance(context)
                    .startTask(com.facebook.react.jstasks.HeadlessJsTaskConfig("GroovixKeepAlive", com.facebook.react.bridge.Arguments.createMap(), 0, true))
            } catch (e: Exception) {
                android.util.Log.w("Groovix", "Could not start playback timers", e)
            }
        }
        if (startNow) RemoteControlHooks.requestStart(context)
        return true
    }

    // Enqueue stop and play in JS call order, even for rapid pause/play taps.
    @ReactMethod(isBlockingSynchronousMethod = true)
    fun pauseKeepAlive(): Boolean = finishPlayback(true)

    @ReactMethod(isBlockingSynchronousMethod = true)
    fun stopKeepAlive(): Boolean = finishPlayback(false)

    private fun finishPlayback(paused: Boolean): Boolean {
        val context = reactApplicationContext
        context.runOnUiQueueThread {
            holdAwake(false)
            RemoteControlHooks.paused = paused && !taskGone
            RemoteControlHooks.playbackTitle = null
            RemoteControlHooks.setPlaybackWanted(context, false)
            if (context.hasActiveReactInstance()) backgroundMounts(false)
            closeIfIdle()
            val id = keepAliveTaskId ?: return@runOnUiQueueThread
            keepAliveTaskId = null
            try {
                com.facebook.react.jstasks.HeadlessJsTaskContext.getInstance(context).finishTask(id)
            } catch (_: Exception) { }
        }
        return true
    }

    /** Posts "Update available" to the notification shade; tapping it opens Groovix. */
    @ReactMethod
    fun notifyUpdate(version: String, notes: String) {
        postUpdate(reactApplicationContext.applicationContext, version, notes)
    }

    @ReactMethod
    fun getAndroidId(promise: Promise) {
        try {
            val androidId = Settings.Secure.getString(
                reactApplicationContext.contentResolver,
                Settings.Secure.ANDROID_ID
            )
            if (androidId.isNullOrBlank()) {
                promise.reject("ENOANDROIDID", "Android device ID is unavailable")
                return
            }
            promise.resolve(androidId)
        } catch (e: Exception) {
            promise.reject("EANDROIDID", e.message, e)
        }
    }

    @ReactMethod
    fun install(filePath: String, promise: Promise) {
        try {
            val ctx = reactApplicationContext
            val file = File(filePath)
            if (!file.exists()) {
                promise.reject("ENOFILE", "APK not found at $filePath")
                return
            }

            val uri: Uri = FileProvider.getUriForFile(
                ctx, "${ctx.packageName}.provider", file
            )

            val intent = Intent(Intent.ACTION_VIEW).apply {
                setDataAndType(uri, "application/vnd.android.package-archive")
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
            }
            ctx.startActivity(intent)
            promise.resolve(true)
        } catch (e: Exception) {
            promise.reject("EINSTALL", e.message, e)
        }
    }

    companion object {
        private const val UPDATE_CHANNEL = "groovix_updates"
        private const val UPDATE_NOTIFICATION_ID = 4242

        @Synchronized
        fun postUpdate(context: Context, version: String, notes: String) {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
                ContextCompat.checkSelfPermission(context, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) return
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                val manager = context.getSystemService(NotificationManager::class.java)
                if (manager?.getNotificationChannel(UPDATE_CHANNEL) == null) {
                    manager?.createNotificationChannel(
                        NotificationChannel(UPDATE_CHANNEL, "App updates", NotificationManager.IMPORTANCE_DEFAULT).apply {
                            description = "Tells you when a new version of Groovix is ready"
                        }
                    )
                }
            }
            val notifications = NotificationManagerCompat.from(context)
            if (!notifications.areNotificationsEnabled()) return
            if (Build.VERSION.SDK_INT >= 26 && context.getSystemService(NotificationManager::class.java)
                    ?.getNotificationChannel(UPDATE_CHANNEL)?.importance == NotificationManager.IMPORTANCE_NONE) return
            val prefs = context.getSharedPreferences("app_updates", Context.MODE_PRIVATE)
            if (prefs.getString("notified", null) == version) return
            val launch = context.packageManager.getLaunchIntentForPackage(context.packageName)?.apply {
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP)
            } ?: return
            val tap = PendingIntent.getActivity(context, 4242, launch, PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
            val notification = NotificationCompat.Builder(context, UPDATE_CHANNEL)
                .setSmallIcon(context.applicationInfo.icon)
                .setContentTitle("Groovix $version is available")
                .setContentText(notes.ifBlank { "Tap to update to the latest version." })
                .setStyle(NotificationCompat.BigTextStyle().bigText(notes.ifBlank { "Tap to update to the latest version." }))
                .setContentIntent(tap)
                .setAutoCancel(true)
                .build()
            runCatching { notifications.notify(UPDATE_NOTIFICATION_ID, notification) }
                .onSuccess { prefs.edit().putString("notified", version).apply() }
        }
    }
}
