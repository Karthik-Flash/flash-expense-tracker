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
        if ((flags and Notification.FLAG_ONGOING_EVENT) != 0) return

        val parser = runCatching { Sync.notifParser(applicationContext) }.getOrNull() ?: return
        if (!parser.isSupportedPackage(pkg)) return
        val appCode = parser.appOf(pkg) ?: pkg.substringAfterLast('.')

        val extras = notif.extras ?: return
        val title = extras.getCharSequence(Notification.EXTRA_TITLE)?.toString()
        val text = extras.getCharSequence(Notification.EXTRA_TEXT)?.toString()
        val bigText = extras.getCharSequence(Notification.EXTRA_BIG_TEXT)?.toString()
        val subText = extras.getCharSequence(Notification.EXTRA_SUB_TEXT)?.toString()
        val textLines = extras.getCharSequenceArray(Notification.EXTRA_TEXT_LINES)
            ?.mapNotNull { it?.toString()?.takeIf { s -> s.isNotBlank() } }
            ?: emptyList()
        val isGroupSummary = (flags and Notification.FLAG_GROUP_SUMMARY) != 0
        if (isGroupSummary) {
            val hasChild = runCatching {
                sbn.groupKey != null && activeNotifications?.any {
                    it.packageName == pkg &&
                        it.groupKey == sbn.groupKey &&
                        (it.notification.flags and Notification.FLAG_GROUP_SUMMARY) == 0
                } == true
            }.getOrDefault(false)
            if (textLines.size >= 2 || hasChild || (textLines.isEmpty() && text.isNullOrBlank() && bigText.isNullOrBlank())) {
                executor.execute {
                    runCatching { SmsQueue(applicationContext).use { it.log("notif_ignored", "$appCode:group_summary") } }
                }
                return
            }
        }
        val sbnKey = sbn.key ?: "$pkg:${sbn.id}"
        val postTimeMs = if (sbn.postTime > 0L) sbn.postTime else System.currentTimeMillis()
        val notifWhenMs = notif.`when`
        val appContext = applicationContext

        // Keep onNotificationPosted non-blocking: parse + SQLite + local alert on a single worker thread.
        executor.execute {
            runCatching {
                val store = Store(appContext)
                if (store.user == null || !store.connected) {
                    SmsQueue(appContext).use { it.log("notif_ignored", "$appCode:not_connected") }
                    return@execute
                }
                val outcome = parser.parseNotification(pkg, title, text, bigText, postTimeMs, subText, textLines)
                if (outcome !is ParseOutcome.Parsed || !outcome.event.isMoney) {
                    val reason = when (outcome) {
                        is ParseOutcome.Unknown -> outcome.detail ?: outcome.reason
                        is ParseOutcome.Parsed -> "not_money"
                    }
                    SmsQueue(appContext).use { it.log("notif_ignored", "$appCode:$reason") }
                    return@execute
                }

                val combined = (
                    listOfNotNull(
                        title?.let(Wire::normalBody)?.takeIf { it.isNotEmpty() },
                        (bigText?.takeIf { it.isNotBlank() } ?: text)?.let(Wire::normalBody)?.takeIf { it.isNotEmpty() },
                    ) + textLines.map(Wire::normalBody).filter { it.isNotEmpty() }
                    ).distinct().joinToString(" | ")

                SmsQueue(appContext).use { queue ->
                    val queued = queue.enqueueParsedNotification(
                        packageName = pkg,
                        sbnKey = sbnKey,
                        combinedText = combined,
                        parsed = outcome.event,
                        postTimeMs = postTimeMs,
                        notifWhenMs = notifWhenMs,
                    )
                    if (queued == null) {
                        queue.log("notif_ignored", "${outcome.event.bank}:duplicate_repost")
                        return@execute
                    }

                    store.lastSmsSeenMs = maxOf(store.lastSmsSeenMs ?: 0L, postTimeMs)
                    queue.log("notif_live", outcome.event.bank)
                    Notify.postInstant(appContext, queue, queued)
                    Work.upload(appContext, "notif")
                }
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
