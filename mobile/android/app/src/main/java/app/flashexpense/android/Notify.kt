package app.flashexpense.android

import android.Manifest
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import app.flashexpense.android.parser.CategoryEngine
import app.flashexpense.android.parser.ExpiryReminders
import app.flashexpense.android.parser.MoneyAndTime
import java.time.Instant
import kotlin.math.abs

/**
 * Payment notifications, channel "Payments":
 * - Instant local notifications (`postInstant`): posted inside SmsReceiver (<20 ms) right after
 *   on-device parsing, using the local merchant cache for learned names/categories. Incoming
 *   credits get one-tap "Paid back" / "Not paid back" broadcast buttons that work without
 *   opening the app or waiting for Render to wake.
 * - Server fallback notifications (`post`): used only for recent inbox-caught payments that were
 *   not already announced live.
 */
object Notify {
    const val CHANNEL = "payments"
    const val EXTRA_TXN = "flash_txn"
    const val EXTRA_ACT = "flash_act"
    const val EXTRA_ITEM = "flash_item"
    private const val GROUP = "flash-payments"
    private const val SUMMARY_ID = 1

    fun allowed(context: Context): Boolean =
        (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU ||
            context.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED) &&
            NotificationManagerCompat.from(context).areNotificationsEnabled()

    fun channel(context: Context) {
        val manager = context.getSystemService(NotificationManager::class.java) ?: return
        if (manager.getNotificationChannel(CHANNEL) == null) {
            manager.createNotificationChannel(
                NotificationChannel(CHANNEL, "Payments", NotificationManager.IMPORTANCE_DEFAULT).apply {
                    description = "Instant alerts for parsed bank payments"
                },
            )
        }
    }

    /** Pure rule: should an instant credit notification offer "Paid back" / "Not paid back"? */
    fun shouldAskPaidBack(event: QueuedEvent): Boolean =
        event.direction == "credit" &&
            event.type != "refund" &&
            "card_bill_payment" !in event.hints &&
            "reversal" !in event.hints &&
            event.channel != "fd"

    /** Pure display helper: learned name from local cache, else readable title-cased raw payee. */
    fun instantDisplayName(counterpartyRaw: String?, cached: CachedMerchant?): String? {
        cached?.displayName?.takeIf { it.isNotBlank() }?.let { return it }
        val raw = counterpartyRaw?.trim()?.takeIf { it.isNotEmpty() } ?: return null
        if ('@' in raw && ' ' !in raw) return raw.lowercase()
        return raw.lowercase().split(Regex("\\s+")).joinToString(" ") { w ->
            w.replaceFirstChar { c -> c.titlecaseChar() }
        }
    }

    /** Deterministic positive notification id derived from client_event_hash (stride 4 for action slots). */
    fun instantNotificationId(clientEventHash: String): Int {
        val h = abs(clientEventHash.hashCode() and 0x1FFFFFFF)
        return 100_000_000 + (h % 400_000_000) * 4
    }

    /**
     * Post an instant local notification directly from an on-device parsed SMS or push alert (<20 ms).
     * When the opposite source (SMS <-> notification) already alerted for the exact same
     * (direction, amount_paise) within ±2 min, updates that notification in-place with the cleaner
     * human payee name instead of firing a redundant second popup.
     */
    fun postInstant(context: Context, queue: SmsQueue, event: QueuedEvent): Boolean {
        if (!allowed(context)) return false
        channel(context)
        val now = System.currentTimeMillis()
        val prior = queue.findCrossSourceAlert(event.direction, event.amountPaise, event.source, now)
        val mergedRawPayee = if (prior != null) {
            EventDedup.mergeDisplayPayee(prior.counterpartyRaw, event.counterpartyRaw)
        } else {
            event.counterpartyRaw
        }
        val activeHash = prior?.eventHash ?: event.clientEventHash
        val cached = queue.lookupMerchant(mergedRawPayee) ?: queue.lookupMerchant(event.counterpartyRaw)
        val name = instantDisplayName(mergedRawPayee, cached)
        val askPaidBack = shouldAskPaidBack(event)
        val predicted = if (cached?.categorySlug == null && event.direction == "debit") {
            runCatching {
                Sync.categoryEngine(context).score(
                    counterpartyRaw = mergedRawPayee ?: event.counterpartyRaw,
                    channel = event.channel,
                    hints = event.hints,
                    direction = event.direction,
                )
            }.getOrNull()
        } else {
            null
        }
        val resolvedSlug = cached?.categorySlug ?: predicted?.category?.takeIf { it != "uncategorised" }
        val resolvedName = cached?.categoryName ?: CategoryEngine.displayName(resolvedSlug)
        val chipHighlightSlug = resolvedSlug ?: predicted?.suggested
        val isSuggestedChip = resolvedSlug == null && predicted?.suggested != null
        val synthetic = NewPayment(
            deviceMsgId = activeHash,
            id = 0L,
            direction = event.direction,
            amountPaise = event.amountPaise,
            name = name,
            categoryName = resolvedName,
            role = if (event.direction == "debit") "spend" else "uncertain",
            paidBackQuestion = askPaidBack,
            category = resolvedSlug,
            timeUtc = event.txnTimeUtc,
            clientEventHash = activeHash,
        )
        val notifId = prior?.notifId ?: instantNotificationId(activeHash)
        val text = Wire.notificationText(synthetic)
        val launchIntent = Intent(context, MainActivity::class.java)
            .setAction("app.flashexpense.android.INSTANT_$notifId")
            .addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP)
        val contentPi = PendingIntent.getActivity(
            context,
            notifId,
            launchIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        val public = NotificationCompat.Builder(context, CHANNEL)
            .setSmallIcon(R.drawable.ic_stat_flash)
            .setAutoCancel(true)
            .setCategory(NotificationCompat.CATEGORY_STATUS)
            .setContentIntent(contentPi)
            .setContentTitle("Flash")
            .setContentText("New payment")
            .build()

        val builder = NotificationCompat.Builder(context, CHANNEL)
            .setSmallIcon(R.drawable.ic_stat_flash)
            .setAutoCancel(true)
            .setCategory(NotificationCompat.CATEGORY_STATUS)
            .setContentIntent(contentPi)
            .setContentTitle("Flash")
            .setContentText(text)
            .setStyle(NotificationCompat.BigTextStyle().bigText(text))
            .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
            .setPublicVersion(public)
            .apply { if (prior != null) setOnlyAlertOnce(true) }

        if (askPaidBack) {
            builder.addAction(
                0,
                "Paid back",
                quickActionIntent(context, activeHash, NotificationActionReceiver.PAYBACK_YES, notifId, 1),
            )
            builder.addAction(
                0,
                "Transfer",
                quickActionIntent(context, activeHash, NotificationActionReceiver.PAYBACK_NO, notifId, 2),
            )
        } else if (event.direction == "debit") {
            builder.addAction(
                0,
                "Categorise",
                quickCategoriseIntent(
                    context = context,
                    eventHash = activeHash,
                    notifId = notifId,
                    amountPaise = event.amountPaise,
                    payeeName = name,
                    counterpartyRaw = mergedRawPayee,
                    currentCategory = chipHighlightSlug,
                    isSuggested = isSuggestedChip,
                ),
            )
            builder.addAction(
                0,
                "Ignore",
                quickActionIntent(context, activeHash, NotificationActionReceiver.IGNORE, notifId, 2),
            )
        }

        return try {
            NotificationManagerCompat.from(context).notify(notifId, builder.build())
            queue.recordAlert(
                notifId = notifId,
                direction = event.direction,
                amountPaise = event.amountPaise,
                source = prior?.source ?: event.source,
                eventHash = activeHash,
                counterpartyRaw = mergedRawPayee,
                atMs = prior?.atMs ?: now,
                paired = prior != null,
            )
            true
        } catch (_: SecurityException) {
            false
        }
    }

    /** Posts server-confirmed fallback notifications (recent inbox rows not announced live). */
    fun post(context: Context, payments: List<NewPayment>): Int {
        if (payments.isEmpty() || !allowed(context)) return 0
        channel(context)
        val manager = NotificationManagerCompat.from(context)
        val grouped = payments.size >= 3
        return try {
            for (p in payments) {
                val notifId = notificationId(p.id)
                val text = Wire.notificationText(p)
                val public = base(context, p).setContentTitle("Flash").setContentText("New payment").build()
                val n = base(context, p)
                    .setContentTitle("Flash")
                    .setContentText(text)
                    .setStyle(NotificationCompat.BigTextStyle().bigText(text))
                    .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
                    .setPublicVersion(public)
                    .apply { if (grouped) setGroup(GROUP) }
                val hash = p.clientEventHash
                if (p.paidBackQuestion && !hash.isNullOrBlank()) {
                    n.addAction(0, "Paid back", quickActionIntent(context, hash, NotificationActionReceiver.PAYBACK_YES, notifId, 1))
                    n.addAction(0, "Transfer", quickActionIntent(context, hash, NotificationActionReceiver.PAYBACK_NO, notifId, 2))
                } else if (p.direction == "debit" && !hash.isNullOrBlank()) {
                    n.addAction(
                        0,
                        "Categorise",
                        quickCategoriseIntent(context, hash, notifId, p.amountPaise, p.name, p.name, p.category),
                    )
                    n.addAction(0, "Ignore", quickActionIntent(context, hash, NotificationActionReceiver.IGNORE, notifId, 2))
                } else {
                    n.addAction(0, "Change category", open(context, p, "category"))
                }
                manager.notify(notifId, n.build())
            }
            if (grouped) {
                val summary = NotificationCompat.Builder(context, CHANNEL)
                    .setSmallIcon(R.drawable.ic_stat_flash)
                    .setContentTitle("Flash")
                    .setContentText("${payments.size} new payments")
                    .setGroup(GROUP)
                    .setGroupSummary(true)
                    .setAutoCancel(true)
                    .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
                    .build()
                manager.notify(SUMMARY_ID, summary)
            }
            payments.size
        } catch (_: SecurityException) {
            0
        }
    }

    private fun quickCategoriseIntent(
        context: Context,
        eventHash: String,
        notifId: Int,
        amountPaise: Long,
        payeeName: String?,
        counterpartyRaw: String?,
        currentCategory: String?,
        isSuggested: Boolean = false,
    ): PendingIntent {
        val intent = Intent(context, QuickCategoriseActivity::class.java)
            .setAction("app.flashexpense.android.QUICK_CAT_$notifId")
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP)
            .putExtra(QuickCategoriseActivity.EXTRA_EVENT_HASH, eventHash)
            .putExtra(QuickCategoriseActivity.EXTRA_NOTIF_ID, notifId)
            .putExtra(QuickCategoriseActivity.EXTRA_AMOUNT_PAISE, amountPaise)
            .putExtra(QuickCategoriseActivity.EXTRA_PAYEE_NAME, payeeName)
            .putExtra(QuickCategoriseActivity.EXTRA_COUNTERPARTY_RAW, counterpartyRaw)
            .putExtra(QuickCategoriseActivity.EXTRA_CURRENT_CATEGORY, currentCategory)
            .putExtra(QuickCategoriseActivity.EXTRA_IS_SUGGESTED, isSuggested)
        return PendingIntent.getActivity(
            context,
            notifId + 1,
            intent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
    }

    private fun quickActionIntent(
        context: Context,
        eventHash: String,
        action: String,
        notifId: Int,
        slot: Int,
    ): PendingIntent {
        val intent = Intent(context, NotificationActionReceiver::class.java)
            .setAction(NotificationActionReceiver.ACTION_QUICK_ANSWER)
            .putExtra(NotificationActionReceiver.EXTRA_EVENT_HASH, eventHash)
            .putExtra(NotificationActionReceiver.EXTRA_QUICK_ACTION, action)
            .putExtra(NotificationActionReceiver.EXTRA_NOTIF_ID, notifId)
        val reqCode = notifId + slot
        return PendingIntent.getBroadcast(
            context,
            reqCode,
            intent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
    }

    private fun base(context: Context, p: NewPayment): NotificationCompat.Builder =
        NotificationCompat.Builder(context, CHANNEL)
            .setSmallIcon(R.drawable.ic_stat_flash)
            .setAutoCancel(true)
            .setCategory(NotificationCompat.CATEGORY_STATUS)
            .setContentIntent(open(context, p, null))

    private fun open(context: Context, p: NewPayment, act: String?): PendingIntent {
        val txnId = p.id
        val intent = Intent(context, MainActivity::class.java)
            .setAction("app.flashexpense.android.OPEN_${txnId}_${act ?: "sheet"}")
            .addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP)
            .putExtra(EXTRA_TXN, txnId)
            .putExtra(EXTRA_ACT, act ?: "sheet")
        Wire.openItem(p)?.let { intent.putExtra(EXTRA_ITEM, it) }
        return PendingIntent.getActivity(
            context,
            notificationId(txnId) + if (act == null) 0 else 1,
            intent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
    }

    fun notificationId(txnId: Long): Int = (txnId % 100_000_000L).toInt() * 2 + 10

    /**
     * Check locally cached return-window (<=2d) and warranty (<=7d) deadlines and fire a clean
     * one-shot local notification without waking Render (UpgradePhase 4, D-180).
     */
    fun postExpiryReminders(context: Context, queue: SmsQueue, nowMs: Long = System.currentTimeMillis()): Int {
        if (!allowed(context)) return 0
        channel(context)
        val todayIst = Instant.ofEpochMilli(nowMs).atOffset(MoneyAndTime.IST).toLocalDate().toString()
        val due = ExpiryReminders.dueReminders(queue.attachmentReminders(), todayIst)
        if (due.isEmpty()) return 0
        val manager = NotificationManagerCompat.from(context)
        var posted = 0
        for (item in due) {
            val notifId = 900_000_000 + (item.attachmentId % 10_000_000L).toInt() * 2 +
                if (item.kind == "return") 0 else 1
            val intent = Intent(context, MainActivity::class.java)
                .setAction("app.flashexpense.android.EXPIRY_$notifId")
                .addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP)
            val pi = PendingIntent.getActivity(
                context,
                notifId,
                intent,
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
            )
            val notif = NotificationCompat.Builder(context, CHANNEL)
                .setSmallIcon(R.drawable.ic_stat_flash)
                .setAutoCancel(true)
                .setCategory(NotificationCompat.CATEGORY_REMINDER)
                .setContentIntent(pi)
                .setContentTitle(item.title)
                .setContentText(item.text)
                .setStyle(NotificationCompat.BigTextStyle().bigText(item.text))
                .build()
            try {
                manager.notify(notifId, notif)
                queue.markReminderNotified(item.attachmentId, item.kind)
                posted++
            } catch (_: SecurityException) {
                break
            }
        }
        return posted
    }
}
