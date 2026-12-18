package app.flashexpense.android

import android.Manifest
import android.content.Context
import android.content.pm.PackageManager
import android.os.Build
import android.util.Log
import androidx.work.BackoffPolicy
import androidx.work.Constraints
import androidx.work.ExistingPeriodicWorkPolicy
import androidx.work.ExistingWorkPolicy
import androidx.work.NetworkType
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.OutOfQuotaPolicy
import androidx.work.PeriodicWorkRequestBuilder
import androidx.work.WorkInfo
import androidx.work.WorkManager
import androidx.work.Worker
import androidx.work.WorkerParameters
import app.flashexpense.android.parser.CategoryEngine
import app.flashexpense.android.parser.NotificationParser
import app.flashexpense.android.parser.ParseOutcome
import app.flashexpense.android.parser.ParserEngine
import java.io.IOException
import java.net.HttpURLConnection
import java.net.URL
import java.util.concurrent.TimeUnit

/**
 * Background sync runner:
 * 1. Scans the SMS inbox from the cursor, parsing each bank SMS strictly on-device via
 *    ParserEngine and queueing ONLY structured fields (zero raw SMS text).
 * 2. Uploads queued structured events to POST /api/v1/ingest/transactions (device token).
 * 3. Drains durable one-tap notification actions to POST /api/v1/ingest/actions (device token
 *    + Idempotency-Key).
 */
object Sync {
    private const val TAG = "FlashSms" // counts and codes only, never a message
    private val lock = Any()
    @Volatile
    private var cachedEngine: ParserEngine? = null
    @Volatile
    private var cachedNotifParser: NotificationParser? = null
    @Volatile
    private var cachedCategoryEngine: CategoryEngine? = null

    enum class Result { DONE, RETRY }

    fun engine(context: Context): ParserEngine {
        cachedEngine?.let { return it }
        synchronized(lock) {
            cachedEngine?.let { return it }
            val sendersJson = context.assets.open("rules/bank_senders.json").bufferedReader(Charsets.UTF_8).use { it.readText() }
            val templatesJson = context.assets.open("rules/templates_v1.json").bufferedReader(Charsets.UTF_8).use { it.readText() }
            return ParserEngine.fromJson(sendersJson, templatesJson).also { cachedEngine = it }
        }
    }

    fun notifParser(context: Context): NotificationParser {
        cachedNotifParser?.let { return it }
        synchronized(lock) {
            cachedNotifParser?.let { return it }
            val json = context.assets.open("rules/notif_rules_v1.json").bufferedReader(Charsets.UTF_8).use { it.readText() }
            return NotificationParser.fromJson(json).also { cachedNotifParser = it }
        }
    }

    fun categoryEngine(context: Context): CategoryEngine {
        cachedCategoryEngine?.let { return it }
        synchronized(lock) {
            cachedCategoryEngine?.let { return it }
            val json = context.assets.open("rules/categorise_v2.json").bufferedReader(Charsets.UTF_8).use { it.readText() }
            return CategoryEngine.fromJson(json).also { cachedCategoryEngine = it }
        }
    }

    fun run(context: Context, trigger: String = "work"): Result = synchronized(lock) {
        val store = Store(context)
        val queue = SmsQueue(context)
        val eng = engine(context)
        val now = System.currentTimeMillis()
        runCatching { Notify.postExpiryReminders(context, queue, now) }
        if (!FlashNotificationListener.connected) {
            runCatching { FlashNotificationListener.requestRebind(context) }
        }
        if (canRead(context) && store.cursorMs != null) {
            try {
                scan(context, store, queue, eng, now)
            } catch (e: Exception) {
                queue.log("scan_failed", e.javaClass.simpleName)
            }
        }
        val token = store.token()
        val apiUrl = store.apiUrl
        if (store.revoked || token == null || apiUrl == null) {
            return Result.DONE
        }
        var stored = 0
        var limit = Wire.BATCH
        try {
            while (true) {
                val batch = queue.nextBatch(limit)
                if (batch.isEmpty()) break
                val (status, body) = post("$apiUrl/api/v1/ingest/transactions", token, Wire.eventsBatchJson(batch))
                val outcome = Wire.outcome(status, Wire.detail(body))
                store.noteAttempt(outcome.code, System.currentTimeMillis())
                queue.log("upload", "$trigger ${batch.size} -> ${if (status > 0) status else outcome.code}")
                Log.i(TAG, "upload ${batch.size}: ${outcome.code}")
                when (Wire.next(outcome, batch.size)) {
                    Wire.Next.CLEAR -> {
                        queue.markUploaded(batch)
                        stored += Wire.storedCount(body)
                        store.noteUpload(stored, System.currentTimeMillis())
                        announceFallback(context, store, queue, batch, Wire.newPayments(body))
                        limit = Wire.BATCH
                    }
                    Wire.Next.SPLIT -> limit = 1
                    Wire.Next.DROP_ONE -> {
                        queue.markUploaded(batch)
                        queue.log("dropped_refused", "1 (http $status)")
                        limit = Wire.BATCH
                    }
                    Wire.Next.STOP -> {
                        store.revoked = true
                        queue.log("disconnected", "http $status")
                        return Result.DONE
                    }
                    Wire.Next.RETRY -> return Result.RETRY
                }
            }
            // Drain durable one-tap notification actions (already-uploaded events).
            val actionResult = drainActions(apiUrl, token, store, queue)
            if (actionResult != Result.DONE) return actionResult
        } finally {
            if (stored > 0) Events.uploaded(stored)
        }
        return Result.DONE
    }

    private fun drainActions(apiUrl: String, token: String, store: Store, queue: SmsQueue): Result {
        for (act in queue.pendingActions()) {
            val (status, body) = post(
                "$apiUrl/api/v1/ingest/actions",
                token,
                Wire.actionJson(act),
                extraHeaders = mapOf("Idempotency-Key" to act.opId),
            )
            val outcome = Wire.outcome(status, Wire.detail(body))
            queue.log("action_sync", "${act.action} -> ${if (status > 0) status else outcome.code}")
            when (outcome) {
                Wire.Outcome.STORED, Wire.Outcome.INVALID -> {
                    queue.removeAction(act.opId)
                    if (outcome == Wire.Outcome.STORED) Events.uploaded(1)
                }
                Wire.Outcome.REJECTED -> {
                    // Never drop an action on 404 while its event is still waiting locally; retry instead.
                    if (status == 404 && queue.hasReadyEvent(act.clientEventHash)) {
                        return Result.RETRY
                    }
                    queue.removeAction(act.opId)
                }
                Wire.Outcome.REVOKED, Wire.Outcome.SIGNED_OUT -> {
                    store.revoked = true
                    return Result.DONE
                }
                Wire.Outcome.OFFLINE, Wire.Outcome.SERVER -> return Result.RETRY
            }
        }
        return Result.DONE
    }

    fun canRead(context: Context): Boolean =
        context.checkSelfPermission(Manifest.permission.READ_SMS) == PackageManager.PERMISSION_GRANTED

    /** Scan inbox pages, parse strictly on-device, and enqueue structured events only. */
    private fun scan(context: Context, store: Store, queue: SmsQueue, eng: ParserEngine, now: Long) {
        val inbox = Inbox(context, eng.senders)
        var after = Wire.scanFrom(store.cursorMs ?: return)
        var afterId = store.lastId
        val quiet = store.quietScan
        var added = 0
        while (true) {
            val (page, maxId) = inbox.page(after, afterId)
            if (maxId == null) break
            for (row in page) {
                val outcome = eng.parseMessage(row.sender, row.body, row.receivedMs)
                if (outcome !is ParseOutcome.Parsed || !outcome.event.isMoney) continue
                val core = SenderRules.parseSender(row.sender).first
                val shouldNotify = !quiet && now - row.receivedMs <= Wire.NOTIFY_MS
                val queued = queue.enqueueParsedSms(
                    senderCore = core,
                    body = row.body,
                    parsed = outcome.event,
                    receivedMs = row.receivedMs,
                    origin = "inbox",
                    notify = shouldNotify,
                    nowMs = now,
                    inboxMsgId = row.msgId,
                )
                if (queued != null) added++
            }
            page.lastOrNull()?.let { last ->
                after = maxOf(after, last.receivedMs)
                store.cursorMs = maxOf(store.cursorMs ?: 0L, last.receivedMs)
                store.lastSmsSeenMs = maxOf(store.lastSmsSeenMs ?: 0L, last.receivedMs)
            }
            if (afterId != null && maxId <= afterId && page.isEmpty()) break
            afterId = maxOf(afterId ?: 0L, maxId)
            store.lastId = afterId
            if (page.isEmpty()) break
        }
        if (quiet) store.quietScan = false
        if (added > 0) queue.log("scan", "$added new${if (quiet) ", quiet" else ""}")
    }

    /**
     * Post server-enriched notifications ONLY for recent inbox-caught events that were NOT
     * already announced live by SmsReceiver (origin == "inbox" && notify == true).
     */
    private fun announceFallback(
        context: Context,
        store: Store,
        queue: SmsQueue,
        batch: List<QueuedEvent>,
        made: List<NewPayment>,
    ) {
        if (made.isEmpty()) return
        val now = System.currentTimeMillis()
        val eligible = batch
            .filter { it.origin != "live" && it.notify && now - it.receivedMs <= Wire.NOTIFY_MS }
            .map { it.clientEventHash }
            .toSet()
        val shown = made.filter { (it.clientEventHash ?: it.deviceMsgId) in eligible }
        val posted = Notify.post(context, shown)
        queue.log("new_payments", "${made.size} new, $posted notified")
        store.lastSmsSeenMs = maxOf(store.lastSmsSeenMs ?: 0L, batch.maxOf { it.receivedMs })
    }

    private fun post(
        url: String,
        token: String,
        json: String,
        extraHeaders: Map<String, String> = emptyMap(),
    ): Pair<Int, String?> = try {
        val connection = URL(url).openConnection() as HttpURLConnection
        try {
            connection.requestMethod = "POST"
            connection.connectTimeout = 15_000
            connection.readTimeout = 90_000
            connection.doOutput = true
            connection.setRequestProperty("Authorization", "Bearer $token")
            connection.setRequestProperty("Content-Type", "application/json")
            connection.setRequestProperty("Accept", "application/json")
            for ((k, v) in extraHeaders) connection.setRequestProperty(k, v)
            connection.outputStream.use { it.write(json.toByteArray(Charsets.UTF_8)) }
            val status = connection.responseCode
            val stream = if (status in 200..299) connection.inputStream else connection.errorStream
            status to stream?.bufferedReader(Charsets.UTF_8)?.use { it.readText() }
        } finally {
            connection.disconnect()
        }
    } catch (e: IOException) {
        0 to null
    }
}

class UploadWorker(context: Context, params: WorkerParameters) : Worker(context, params) {
    override fun doWork(): Result {
        val trigger = inputData.getString("trigger") ?: "catch_up"
        return try {
            when (Sync.run(applicationContext, trigger)) {
                Sync.Result.DONE -> Result.success()
                Sync.Result.RETRY -> Result.retry()
            }
        } catch (e: Exception) {
            SmsQueue(applicationContext).log("run_failed", e.javaClass.simpleName)
            Result.retry()
        }
    }
}

object Work {
    private const val UPLOAD = "flash-upload"
    private const val CATCH_UP = "flash-catch-up"
    private val network = Constraints.Builder().setRequiredNetworkType(NetworkType.CONNECTED).build()

    fun upload(context: Context, trigger: String) {
        val builder = OneTimeWorkRequestBuilder<UploadWorker>()
            .setConstraints(network)
            .setBackoffCriteria(BackoffPolicy.EXPONENTIAL, 30, TimeUnit.SECONDS)
            .setInputData(androidx.work.workDataOf("trigger" to trigger))
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            builder.setExpedited(OutOfQuotaPolicy.RUN_AS_NON_EXPEDITED_WORK_REQUEST)
        }
        val manager = WorkManager.getInstance(context)
        val running = try {
            manager.getWorkInfosForUniqueWork(UPLOAD).get(2, TimeUnit.SECONDS).any { it.state == WorkInfo.State.RUNNING }
        } catch (e: Exception) {
            false
        }
        val policy = if (running) ExistingWorkPolicy.APPEND_OR_REPLACE else ExistingWorkPolicy.REPLACE
        manager.enqueueUniqueWork(UPLOAD, policy, builder.build())
    }

    fun catchUp(context: Context) {
        val request = PeriodicWorkRequestBuilder<UploadWorker>(1, TimeUnit.HOURS)
            .setConstraints(network)
            .setBackoffCriteria(BackoffPolicy.EXPONENTIAL, 30, TimeUnit.SECONDS)
            .build()
        WorkManager.getInstance(context).enqueueUniquePeriodicWork(CATCH_UP, ExistingPeriodicWorkPolicy.UPDATE, request)
    }

    fun cancel(context: Context) {
        WorkManager.getInstance(context).apply {
            cancelUniqueWork(UPLOAD)
            cancelUniqueWork(CATCH_UP)
        }
    }
}

object Events {
    @Volatile
    var listener: ((Int) -> Unit)? = null

    fun uploaded(stored: Int) {
        listener?.invoke(stored)
    }
}

fun BankSenders.Companion.load(context: Context): BankSenders =
    Sync.engine(context).senders
