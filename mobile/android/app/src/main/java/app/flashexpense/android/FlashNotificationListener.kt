package app.flashexpense.android

import android.app.Notification
import android.content.ComponentName
import android.content.Context
import android.provider.Settings
import android.service.notification.NotificationListenerService
import android.service.notification.StatusBarNotification
import android.util.Log
import app.flashexpense.android.parser.ParseOutcome
import java.util.concurrent.Executors

/**
 * Play-safe Payment Notification Listener (UpgradePhase 2).
 *
 * Catches real-time UPI and bank app notifications (GPay, PhonePe, Paytm, BHIM, Amazon Pay,
 * CRED, YONO SBI, HDFC, ICICI, Axis, Kotak) strictly ON-DEVICE:
 * - Filters package before reading extras.
 * - Parses on-device via NotificationParser; raw notification text is NEVER stored or uploaded.
 * - Deduplicates Samsung re-posts/updates using a local SHA-256 fingerprint.
 * - Persists structured QueuedEvent(source = "notification") to SmsQueue, posts/updates an
 *   instant Flash notification, and triggers WorkManager upload.
 */
class FlashNotificationListener : NotificationListenerService() {
    override fun onListenerConnected() {
        super.onListenerConnected()
        connected = true
        Log.i(TAG, "notif_listener connected")
    }

    override fun onListenerDisconnected() {
        super.onListenerDisconnected()
        connected = false
        Log.i(TAG, "notif_listener disconnected; requesting rebind")
        runCatching { requestRebind(ComponentName(this, FlashNotificationListener::class.java)) }
    }

    override fun onNotificationPosted(sbn: StatusBarNotification?) {
        if (sbn == null) return
        val pkg = sbn.packageName ?: return
        if (pkg == packageName) return
        val notif = sbn.notification ?: return
        val flags = notif.flags
        if ((flags and Notification.FLAG_GROUP_SUMMARY) != 0) return
        if ((flags and Notification.FLAG_ONGOING_EVENT) != 0) return

        val parser = runCatching { Sync.notifParser(applicationContext) }.getOrNull() ?: return
        if (!parser.isSupportedPackage(pkg)) return

        val extras = notif.extras ?: return
        val title = extras.getCharSequence(Notification.EXTRA_TITLE)?.toString()
        val text = extras.getCharSequence(Notification.EXTRA_TEXT)?.toString()
        val bigText = extras.getCharSequence(Notification.EXTRA_BIG_TEXT)?.toString()
        val sbnKey = sbn.key ?: "$pkg:${sbn.id}"
        val postTimeMs = if (sbn.postTime > 0L) sbn.postTime else System.currentTimeMillis()
        val notifWhenMs = notif.`when`
        val appContext = applicationContext

        // Keep onNotificationPosted non-blocking: parse + SQLite + local alert on a single worker thread.
        executor.execute {
            runCatching {
                val store = Store(appContext)
                if (store.user == null || !store.connected) return@execute
                val outcome = parser.parseNotification(pkg, title, text, bigText, postTimeMs)
                if (outcome !is ParseOutcome.Parsed || !outcome.event.isMoney) return@execute

                val combined = listOfNotNull(
                    title?.let(Wire::normalBody)?.takeIf { it.isNotEmpty() },
                    (bigText?.takeIf { it.isNotBlank() } ?: text)?.let(Wire::normalBody)?.takeIf { it.isNotEmpty() },
                ).distinct().joinToString(" | ")

                val queue = SmsQueue(appContext)
                val queued = queue.enqueueParsedNotification(
                    packageName = pkg,
                    sbnKey = sbnKey,
                    combinedText = combined,
                    parsed = outcome.event,
                    postTimeMs = postTimeMs,
                    notifWhenMs = notifWhenMs,
                ) ?: return@execute

                store.lastSmsSeenMs = maxOf(store.lastSmsSeenMs ?: 0L, postTimeMs)
                queue.log("notif_live", outcome.event.bank)
                Notify.postInstant(appContext, queue, queued)
                Work.upload(appContext, "notif")
            }.onFailure {
                Log.w(TAG, "notif_parse_err ${it.javaClass.simpleName}")
            }
        }
    }

    companion object {
        private const val TAG = "FlashSms"
        private val executor = Executors.newSingleThreadExecutor()

        @Volatile
        var connected: Boolean = false
            private set

        fun isEnabled(context: Context): Boolean {
            val flat = Settings.Secure.getString(context.contentResolver, "enabled_notification_listeners")
                ?: return false
            val target = ComponentName(context, FlashNotificationListener::class.java).flattenToString()
            val shortTarget = ComponentName(context, FlashNotificationListener::class.java).flattenToShortString()
            return flat.split(':').any { it.equals(target, ignoreCase = true) || it.equals(shortTarget, ignoreCase = true) }
        }

        fun requestRebind(context: Context): Boolean {
            if (!isEnabled(context)) return false
            return runCatching {
                requestRebind(ComponentName(context, FlashNotificationListener::class.java))
                true
            }.getOrDefault(false)
        }
    }
}
