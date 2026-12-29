package com.player

import android.app.job.JobInfo
import android.app.job.JobParameters
import android.app.job.JobScheduler
import android.app.job.JobService
import android.content.ComponentName
import android.content.Context
import android.os.Handler
import android.os.Looper
import androidx.core.app.NotificationManagerCompat
import org.json.JSONObject
import java.net.URL
import javax.net.ssl.HttpsURLConnection

class UpdateJob : JobService() {
    private var active: JobParameters? = null

    override fun onStartJob(params: JobParameters): Boolean {
        if (!NotificationManagerCompat.from(this).areNotificationsEnabled()) return false
        active = params
        Thread({
            val version = runCatching { latest() }.getOrNull()
            Handler(Looper.getMainLooper()).post {
                if (active === params) {
                    active = null
                    if (version != null) ApkInstaller.postUpdate(this, version, "")
                    jobFinished(params, false)
                }
            }
        }, "GroovixUpdate").start()
        return true
    }

    override fun onStopJob(params: JobParameters): Boolean {
        active = null
        return false
    }

    private fun latest(): String? {
        val connection = URL("https://api.github.com/repos/Swotboysandy/groovix_release/releases/latest")
            .openConnection() as HttpsURLConnection
        return try {
            connection.connectTimeout = 8000
            connection.readTimeout = 8000
            connection.setRequestProperty("User-Agent", "Groovix-Android")
            if (connection.responseCode != 200) return null
            val release = JSONObject(connection.inputStream.bufferedReader().use { it.readText() })
            val tag = release.getString("tag_name").removePrefix("v")
            if (!Regex("[0-9]+[.][0-9]+[.][0-9]+").matches(tag)) return null
            val installed = packageManager.getPackageInfo(packageName, 0).versionName ?: return null
            val diff = tag.split('.').zip(installed.split('.')).firstOrNull { (a,b) -> a.toInt() != b.toInt() }
                ?: return null
            if (diff.first.toInt() <= diff.second.toInt()) return null
            val assets = release.getJSONArray("assets")
            tag.takeIf {
                (0 until assets.length()).any { i ->
                    val asset = assets.getJSONObject(i)
                    asset.optString("name").endsWith(".apk", true) && asset.optString("browser_download_url").startsWith("https://")
                }
            }
        } finally {
            connection.disconnect()
        }
    }

    companion object {
        private const val ID = 4243
        fun schedule(context: Context) {
            runCatching {
                val scheduler = context.getSystemService(JobScheduler::class.java)
                if (scheduler.getPendingJob(ID) == null) {
                    scheduler.schedule(JobInfo.Builder(ID, ComponentName(context, UpdateJob::class.java))
                        .setRequiredNetworkType(JobInfo.NETWORK_TYPE_ANY)
                        .setPeriodic(6L * 60 * 60 * 1000)
                        .setPersisted(true)
                        .build())
                }
            }
        }
    }
}
