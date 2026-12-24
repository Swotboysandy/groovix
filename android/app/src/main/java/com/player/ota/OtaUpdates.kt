package com.player.ota

import android.content.Context
import android.util.Base64
import com.facebook.react.ReactPackage
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.NativeModule
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import com.facebook.react.uimanager.ViewManager
import com.player.BuildConfig
import java.io.File
import java.security.KeyFactory
import java.security.MessageDigest
import java.security.Signature
import java.security.spec.X509EncodedKeySpec
import org.json.JSONObject

/**
 * JavaScript updates without a new APK. An update is accepted only when it is
 * signed with our key and made for exactly this APK, and it takes effect the
 * next time the app starts. One that fails to start twice is dropped for good
 * and the last working version comes back.
 */
object OtaUpdates {
  private const val PUBLIC_KEY =
    "MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAELcZ9/fZ1JcdCnNIqNabaD6T34clu7p0gJc8mcTscaQo9JScxXgBnfW71LQSj46VzyX0h3r0nLc+7CVdJ8uPkqA=="
  private const val MAX_ATTEMPTS = 2

  private fun prefs(context: Context) = context.getSharedPreferences("groovix_ota", Context.MODE_PRIVATE)
  private fun dir(context: Context) = File(context.filesDir, "ota").apply { mkdirs() }
  private fun bundle(context: Context, id: Int) = File(dir(context), "$id.bundle")

  /** The bundle to start with, or null for the one inside the APK. Called once per process. */
  @Synchronized
  fun bundlePath(context: Context): String? {
    if (BuildConfig.DEBUG) return null
    val prefs = prefs(context)
    if (prefs.getInt("versionCode", 0) != BuildConfig.VERSION_CODE) {
      // A new APK carries newer code than any update made for the old one.
      dir(context).listFiles()?.forEach { it.delete() }
      prefs.edit().clear().putInt("versionCode", BuildConfig.VERSION_CODE).commit()
      return null
    }
    var current = prefs.getInt("current", 0)
    if (current != 0 && current != prefs.getInt("good", 0)) {
      val attempts = prefs.getInt("attempts", 0)
      if (attempts >= MAX_ATTEMPTS) {
        val failed = current
        current = prefs.getInt("good", 0)
        prefs.edit().putInt("current", current).putInt("rejected", failed).putInt("attempts", 0).commit()
        bundle(context, failed).delete()
      } else {
        prefs.edit().putInt("attempts", attempts + 1).commit()
      }
    }
    if (current == 0) return null
    val file = bundle(context, current)
    if (file.isFile) {
      running = current
      return file.absolutePath
    }
    prefs.edit().putInt("current", 0).putInt("good", 0).commit()
    return null
  }

  @Volatile var running = 0
    private set

  /** The app has drawn and stayed up: this version is good, older files can go. */
  @Synchronized
  fun markReady(context: Context) {
    if (running == 0) return
    val prefs = prefs(context)
    if (prefs.getInt("good", 0) != running) prefs.edit().putInt("good", running).putInt("attempts", 0).commit()
    val keep = setOf(running, prefs.getInt("current", 0)).map { "$it.bundle" }
    dir(context).listFiles()?.filter { it.name !in keep }?.forEach { it.delete() }
  }

  /** The newest id already installed or refused; only a higher one is worth downloading. */
  fun newestSeen(context: Context): Int =
    prefs(context).let { maxOf(it.getInt("current", 0), it.getInt("rejected", 0)) }

  @Synchronized
  fun install(context: Context, downloaded: File, payload: String, signature: String) {
    val key = KeyFactory.getInstance("EC")
      .generatePublic(X509EncodedKeySpec(Base64.decode(PUBLIC_KEY, Base64.DEFAULT)))
    val valid = Signature.getInstance("SHA256withECDSA").run {
      initVerify(key)
      update(payload.toByteArray(Charsets.UTF_8))
      verify(Base64.decode(signature, Base64.DEFAULT))
    }
    require(valid) { "Update signature does not match" }
    val manifest = JSONObject(payload)
    val id = manifest.getInt("id")
    require(manifest.getInt("versionCode") == BuildConfig.VERSION_CODE) { "Update is for another app version" }
    require(id > newestSeen(context)) { "Update is not newer" }

    val target = bundle(context, id)
    val partial = File(dir(context), "$id.part")
    downloaded.copyTo(partial, overwrite = true)
    val digest = MessageDigest.getInstance("SHA-256")
    partial.inputStream().use { input ->
      val buffer = ByteArray(64 * 1024)
      while (true) {
        val read = input.read(buffer)
        if (read < 0) break
        digest.update(buffer, 0, read)
      }
    }
    val hash = digest.digest().joinToString("") { "%02x".format(it) }
    if (!hash.equals(manifest.getString("sha256"), ignoreCase = true) || !partial.renameTo(target)) {
      partial.delete()
      throw IllegalStateException("Update file is damaged")
    }
    prefs(context).edit().putInt("current", id).putInt("attempts", 0).commit()
  }
}

class OtaModule(private val context: ReactApplicationContext) : ReactContextBaseJavaModule(context) {
  override fun getName() = "GroovixOta"

  @ReactMethod
  fun getState(promise: Promise) {
    promise.resolve(Arguments.createMap().apply {
      putBoolean("enabled", !BuildConfig.DEBUG)
      putInt("versionCode", BuildConfig.VERSION_CODE)
      putInt("running", OtaUpdates.running)
      putInt("newestSeen", OtaUpdates.newestSeen(context))
    })
  }

  @ReactMethod
  fun markReady() = OtaUpdates.markReady(context)

  @ReactMethod
  fun install(path: String, payload: String, signature: String, promise: Promise) {
    Thread {
      try {
        OtaUpdates.install(context, File(path), payload, signature)
        promise.resolve(true)
      } catch (error: Exception) {
        promise.reject("ota_install", error.message, error)
      }
    }.start()
  }
}

class OtaPackage : ReactPackage {
  override fun createNativeModules(reactContext: ReactApplicationContext): List<NativeModule> =
    listOf(OtaModule(reactContext))

  override fun createViewManagers(reactContext: ReactApplicationContext): List<ViewManager<*, *>> = emptyList()
}
