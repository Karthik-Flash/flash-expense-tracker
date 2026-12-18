package app.flashexpense.android

import android.Manifest
import android.app.usage.UsageStatsManager
import android.content.ActivityNotFoundException
import android.content.ComponentName
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.PowerManager
import android.provider.Settings
import androidx.activity.OnBackPressedCallback
import app.flashexpense.android.parser.CachedReminder
import com.getcapacitor.JSArray
import com.getcapacitor.JSObject
import com.getcapacitor.PermissionState
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin
import com.getcapacitor.annotation.Permission
import com.getcapacitor.annotation.PermissionCallback
import java.time.Instant

/**
 * The web app's door to bank SMS on this phone (frontend/src/native/sms.ts). The device token
 * passes through once (connect) and is sealed at once; nothing here returns it or a message.
 * 5B-2 (D-142, D-143): uploads start on the app's start and resume; Reconnect keeps the cursor;
 * sign-out keeps the cursor and the queue for the same login; notifications open a payment.
 */
@CapacitorPlugin(
    name = "FlashSms",
    permissions = [
        Permission(alias = "sms", strings = [Manifest.permission.READ_SMS, Manifest.permission.RECEIVE_SMS]),
        Permission(alias = "notifications", strings = [Manifest.permission.POST_NOTIFICATIONS]),
    ],
)
class FlashSmsPlugin : Plugin() {
    /** A notification tap that started the app (cold start), until the web app asks for it. */
    private var pendingOpen: JSObject? = null

    /**
     * 5G-B (D-154): Back is the web app's only while it has something to do (a sheet to close,
     * a layer to leave, a tab other than Home). The web app says so ahead of time
     * (setBackHandled); while it has not, this callback is off and Android's own back runs,
     * with its predictive back-to-home animation (API 36: onBackPressed is never called).
     */
    private val back = object : OnBackPressedCallback(false) {
        override fun handleOnBackPressed() {
            notifyListeners("back", JSObject())
        }
    }

    override fun load() {
        Events.listener = { stored -> notifyListeners("uploaded", JSObject().put("stored", stored)) }
        Notify.channel(context)
        pendingOpen = openOf(activity?.intent)
        activity?.let { a -> a.runOnUiThread { a.onBackPressedDispatcher.addCallback(a, back) } }
        if (Store(context).cursorMs != null) {
            Work.catchUp(context)
            Work.upload(context, "start")
        }
        FlashNotificationListener.requestRebind(context)
    }

    override fun handleOnResume() {
        if (Store(context).cursorMs != null) Work.upload(context, "resume")
        FlashNotificationListener.requestRebind(context)
    }

    /** A notification tap while the app runs (warm start, singleTask). */
    override fun handleOnNewIntent(intent: Intent) {
        openOf(intent)?.let { notifyListeners("open", it, true) }
    }

    override fun handleOnDestroy() {
        Events.listener = null
    }

    private fun openOf(intent: Intent?): JSObject? {
        val txn = intent?.getLongExtra(Notify.EXTRA_TXN, -1L) ?: -1L
        if (txn <= 0) return null
        intent?.removeExtra(Notify.EXTRA_TXN) // a later resume does not open it again
        val open = JSObject().put("txnId", txn).put("act", intent?.getStringExtra(Notify.EXTRA_ACT) ?: "sheet")
        // 5G-A: the payment's basics, so the sheet opens before the app downloads anything.
        intent?.getStringExtra(Notify.EXTRA_ITEM)?.let { item -> runCatching { open.put("item", JSObject(item)) } }
        return open
    }

    /** 5G-B: whether Back is the web app's to handle now. */
    @PluginMethod
    fun setBackHandled(call: PluginCall) {
        val handled = call.getBoolean("handled") ?: false
        activity?.runOnUiThread { back.isEnabled = handled }
        call.resolve()
    }

    /** 5G-B: Back reached the web app with nothing left to do: leave as Android's back would. */
    @PluginMethod
    fun leave(call: PluginCall) {
        activity?.runOnUiThread {
            back.isEnabled = false
            activity?.moveTaskToBack(true)
        }
        call.resolve()
    }

    /** The payment a notification opened the app at (cold start), once. */
    @PluginMethod
    fun takeOpen(call: PluginCall) {
        val open = pendingOpen
        pendingOpen = null
        call.resolve(JSObject().put("open", open))
    }

    @PluginMethod
    fun status(call: PluginCall) = call.resolve(statusObject())

    @PluginMethod
    fun requestSms(call: PluginCall) {
        if (getPermissionState("sms") == PermissionState.GRANTED) return call.resolve(statusObject())
        requestPermissionForAlias("sms", call, "smsAnswered")
    }

    @PermissionCallback
    private fun smsAnswered(call: PluginCall) {
        if (getPermissionState("sms") == PermissionState.GRANTED && Store(context).connected) Work.upload(context, "permission")
        call.resolve(statusObject().put("asked", true))
    }

    /** Android 13+: the "Payments" notifications (D-142). Earlier versions need no question. */
    @PluginMethod
    fun requestNotifications(call: PluginCall) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU || getPermissionState("notifications") == PermissionState.GRANTED) {
            return call.resolve(statusObject())
        }
        requestPermissionForAlias("notifications", call, "notificationsAnswered")
    }

    @PermissionCallback
    private fun notificationsAnswered(call: PluginCall) = call.resolve(statusObject())

    /** App info: Permissions, Battery (Unrestricted), and ⋮ > Allow restricted settings. */
    @PluginMethod
    fun openAppInfo(call: PluginCall) {
        start(Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.fromParts("package", context.packageName, null)))
        call.resolve()
    }

    /** Samsung's "Never auto sleeping apps" (Device care > Battery > Background usage limits),
     *  else Android's battery optimisation list. Opened, never requested (Play policy). */
    @PluginMethod
    fun openSleepingApps(call: PluginCall) {
        val samsung = listOf(
            ComponentName("com.samsung.android.lool", "com.samsung.android.sm.battery.ui.BatteryActivity"),
            ComponentName("com.samsung.android.lool", "com.samsung.android.sm.ui.battery.BatteryActivity"),
        )
        val opened = (if (Build.MANUFACTURER.equals("samsung", true)) samsung else emptyList()).any { start(Intent().setComponent(it)) } ||
            start(Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS)) ||
            start(Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.fromParts("package", context.packageName, null)))
        call.resolve(JSObject().put("opened", opened))
    }

    private fun start(intent: Intent): Boolean = try {
        activity.startActivity(intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
        true
    } catch (e: ActivityNotFoundException) {
        false
    } catch (e: SecurityException) {
        false
    }

    /** The token from POST /api/v1/devices, and the API address. Sealed, then forgotten here.
     *  A reconnect keeps the cursor and the queue: what came meanwhile is sent, quietly. */
    @PluginMethod
    fun connect(call: PluginCall) {
        val token = call.getString("token")
        val apiUrl = call.getString("apiUrl")?.trimEnd('/')
        val user = call.getString("user")
        if (token.isNullOrBlank() || user.isNullOrBlank() || apiUrl.isNullOrBlank() || !apiUrl.startsWith("https://")) {
            return call.reject("token, user and an https apiUrl are needed")
        }
        val store = Store(context)
        val earlier = store.user
        if (earlier != null && earlier != user) { // another login: nothing of the earlier one stays
            SmsQueue(context).clear()
            store.wipe()
        }
        store.saveToken(token, apiUrl, user)
        SmsQueue(context).log("connected", if (store.cursorMs != null) "cursor kept" else "new")
        if (store.cursorMs != null) {
            store.quietScan = true // a reconnect: what came meanwhile is sent, not announced
            Work.catchUp(context)
            Work.upload(context, "reconnect")
        }
        call.resolve(statusObject())
    }

    /** keep (sign-out, D-143): the token goes, the cursor, queue and login stay for the same
     *  login. Without keep (another login, a reset): everything goes and uploads stop. */
    @PluginMethod
    fun disconnect(call: PluginCall) {
        val store = Store(context)
        if (call.getBoolean("keep") == true) {
            store.signOut()
            SmsQueue(context).log("signed_out", "cursor kept")
        } else {
            Work.cancel(context)
            SmsQueue(context).clear()
            store.wipe()
        }
        call.resolve(statusObject())
    }

    /** Read the inbox from [sinceMs] (a first run, or "Scan history again"), then keep up. The
     *  messages read now are old: none of them notifies. */
    @PluginMethod
    fun startHistory(call: PluginCall) {
        val since = call.getLong("sinceMs") ?: return call.reject("sinceMs is needed")
        val store = Store(context)
        val cursor = store.cursorMs
        store.cursorMs = if (cursor == null) since else minOf(cursor, since)
        store.historyFromMs = minOf(store.historyFromMs ?: since, since)
        store.quietScan = true
        SmsQueue(context).log("history", "from ${Instant.ofEpochMilli(since)}")
        Work.catchUp(context)
        Work.upload(context, "history")
        call.resolve(statusObject())
    }

    /** Sync now: an incremental scan from the cursor and an upload, at once (never history). */
    @PluginMethod
    fun syncNow(call: PluginCall) {
        SmsQueue(context).log("sync_now")
        Work.upload(context, "sync_now")
        call.resolve(statusObject())
    }

    /** 5F (D-146): an export the app downloaded, written to the cache and offered through the
     *  share sheet (a FileProvider content URI, read permission only). Older exports go. */
    @PluginMethod
    fun shareFile(call: PluginCall) {
        val name = call.getString("name")?.takeIf { Regex("[A-Za-z0-9._-]{1,80}").matches(it) }
            ?: return call.reject("a plain file name is needed")
        val mime = call.getString("mime") ?: "application/octet-stream"
        val data = call.getString("base64") ?: return call.reject("base64 is needed")
        try {
            val folder = java.io.File(context.cacheDir, "exports").apply { mkdirs() }
            folder.listFiles()?.forEach { it.delete() } // only the newest export stays
            val file = java.io.File(folder, name)
            file.writeBytes(android.util.Base64.decode(data, android.util.Base64.DEFAULT))
            val uri = androidx.core.content.FileProvider.getUriForFile(context, "${context.packageName}.fileprovider", file)
            val send = Intent(Intent.ACTION_SEND).setType(mime).putExtra(Intent.EXTRA_STREAM, uri)
                .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
            activity.startActivity(Intent.createChooser(send, name).addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION))
            call.resolve(JSObject().put("shared", true))
        } catch (e: Exception) {
            call.reject("could not share the file (${e.javaClass.simpleName})")
        }
    }

    /** Sync compact learned merchant/VPA map and category list for instant offline notifications & QuickCategoriseActivity. */
    @PluginMethod
    fun syncMerchantCache(call: PluginCall) {
        val queue = SmsQueue(context)
        val raw = call.getArray("entries")
        var cachedCount = 0
        if (raw != null) {
            val entries = ArrayList<CachedMerchant>(raw.length())
            for (i in 0 until raw.length()) {
                val obj = raw.optJSONObject(i) ?: continue
                val key = obj.optString("key", "").trim()
                val name = obj.optString("name", "").trim()
                if (key.isEmpty() || name.isEmpty()) continue
                val cat = obj.optString("category", "").takeIf { it.isNotEmpty() }
                val catName = obj.optString("categoryName", "").takeIf { it.isNotEmpty() }
                entries.add(CachedMerchant(key, name, cat, catName))
            }
            queue.replaceMerchantCache(entries)
            cachedCount = entries.size
        }
        val rawCats = call.getArray("categories")
        var catCount = 0
        if (rawCats != null) {
            val cats = ArrayList<CachedCategory>(rawCats.length())
            for (i in 0 until rawCats.length()) {
                val obj = rawCats.optJSONObject(i) ?: continue
                val slug = obj.optString("slug", "").trim()
                val name = obj.optString("name", "").trim()
                if (slug.isEmpty() || name.isEmpty()) continue
                cats.add(CachedCategory(slug, name))
            }
            if (cats.isNotEmpty()) {
                queue.replaceCategoryCache(cats)
                catCount = cats.size
            }
        }
        call.resolve(JSObject().put("cached", cachedCount).put("categories", catCount))
    }

    /** UpgradePhase 2: NotificationListenerService status + Settings launcher + OEM rebind. */
    @PluginMethod
    fun notificationAccessStatus(call: PluginCall) {
        val enabled = FlashNotificationListener.isEnabled(context)
        call.resolve(
            JSObject()
                .put("enabled", enabled)
                .put("connected", FlashNotificationListener.connected),
        )
    }

    @PluginMethod
    fun openNotificationAccess(call: PluginCall) {
        val opened = start(Intent(Settings.ACTION_NOTIFICATION_LISTENER_SETTINGS)) ||
            start(Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.fromParts("package", context.packageName, null)))
        call.resolve(JSObject().put("opened", opened))
    }

    @PluginMethod
    fun syncAttachmentReminders(call: PluginCall) {
        val raw = call.getArray("items") ?: JSArray()
        val list = ArrayList<CachedReminder>(raw.length())
        for (i in 0 until raw.length()) {
            val obj = raw.optJSONObject(i) ?: continue
            val id = obj.optLong("id", -1L)
            if (id <= 0L) continue
            list.add(
                CachedReminder(
                    attachmentId = id,
                    label = obj.optString("label", "Receipt"),
                    merchant = obj.optString("merchant", ""),
                    returnUntilDate = obj.optString("return_until_date", "").takeIf { it.isNotBlank() && it != "null" },
                    warrantyUntilDate = obj.optString("warranty_until_date", "").takeIf { it.isNotBlank() && it != "null" },
                ),
            )
        }
        val queue = SmsQueue(context)
        queue.replaceAttachmentReminders(list)
        Notify.postExpiryReminders(context, queue)
        call.resolve(JSObject().put("count", list.size))
    }

    @PluginMethod
    fun requestListenerRebind(call: PluginCall) {
        val requested = FlashNotificationListener.requestRebind(context)
        call.resolve(
            JSObject()
                .put("requested", requested)
                .put("enabled", FlashNotificationListener.isEnabled(context))
                .put("connected", FlashNotificationListener.connected),
        )
    }

    /** "Copy diagnostics": the status and the last 100 events. Codes and counts only. */
    @PluginMethod
    fun diagnostics(call: PluginCall) {
        val s = statusObject()
        val lines = mutableListOf("Flash diagnostics ${Instant.now()}", "Android ${Build.VERSION.RELEASE} (API ${Build.VERSION.SDK_INT}), ${Build.MANUFACTURER} ${Build.MODEL}")
        for (key in s.keys()) if (key != "events" && key != "deviceId") lines += "$key: ${s.opt(key)}"
        lines += "events (newest first):"
        for (e in SmsQueue(context).events()) lines += "${Instant.ofEpochMilli(e.atMs)} ${e.type} ${e.detail}".trim()
        call.resolve(JSObject().put("text", lines.joinToString("\n")))
    }

    private fun statusObject(): JSObject {
        val store = Store(context)
        val queue = SmsQueue(context)
        val (queued, pendingActions) = queue.counts()
        val power = context.getSystemService(PowerManager::class.java)
        val events = JSArray()
        for (e in queue.events().take(20)) events.put(JSObject().put("at", e.atMs).put("type", e.type).put("detail", e.detail))
        val parserVersion = runCatching { Sync.engine(context).rulesVersion }.getOrDefault("rules-1.0.0")
        return JSObject().apply {
            put("available", true)
            put("deviceId", store.deviceId)
            put("deviceName", "${Build.MANUFACTURER} ${Build.MODEL}".trim().take(60))
            put("permission", state("sms"))
            put("notifications", if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) (if (Notify.allowed(context)) "granted" else "denied") else state("notifications"))
            put("instantNotifyReady", Notify.allowed(context))
            put("notificationAccess", FlashNotificationListener.isEnabled(context))
            put("notificationListenerConnected", FlashNotificationListener.connected)
            put("parserVersion", parserVersion)
            put("connected", store.connected)
            store.user?.let { put("user", it) }
            put("revoked", store.revoked)
            put("signedOut", store.signedOut)
            put("queued", queued)
            put("awaiting", 0)
            put("pendingActions", pendingActions)
            put("uploadedCount", queue.uploadedCount())
            put("dropped", store.dropped)
            store.lastUpload()?.let { (at, stored) -> put("lastUpload", JSObject().put("at", at).put("stored", stored)) }
            store.lastAttempt()?.let { (at, result) -> put("lastAttempt", JSObject().put("at", at).put("result", result)) }
            put("lastError", store.lastError)
            store.cursorMs?.let { put("cursorMs", it) }
            store.historyFromMs?.let { put("historyFromMs", it) }
            store.lastSmsSeenMs?.let { put("lastSmsSeenMs", it) }
            put("batteryUnrestricted", power?.isIgnoringBatteryOptimizations(context.packageName) == true)
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
                context.getSystemService(UsageStatsManager::class.java)?.let { put("standbyBucket", it.appStandbyBucket) }
            }
            put("manufacturer", Build.MANUFACTURER.lowercase())
            put("events", events)
        }
    }

    private fun state(alias: String): String = when (getPermissionState(alias)) {
        PermissionState.GRANTED -> "granted"
        PermissionState.DENIED -> "denied"
        else -> "prompt"
    }
}
