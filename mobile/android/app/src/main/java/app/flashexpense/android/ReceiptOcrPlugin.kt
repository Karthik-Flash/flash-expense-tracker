package app.flashexpense.android

import android.app.Activity
import android.content.Intent
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Canvas
import android.graphics.Color
import android.media.ExifInterface
import android.net.Uri
import android.provider.MediaStore
import androidx.activity.result.ActivityResult
import androidx.core.content.FileProvider
import app.flashexpense.android.parser.OcrLine
import app.flashexpense.android.parser.ParsedLineItem
import app.flashexpense.android.parser.ReceiptParser
import com.getcapacitor.JSArray
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.ActivityCallback
import com.getcapacitor.annotation.CapacitorPlugin
import com.google.mlkit.vision.common.InputImage
import com.google.mlkit.vision.text.TextRecognition
import com.google.mlkit.vision.text.latin.TextRecognizerOptions
import java.io.File
import java.util.concurrent.Executors
import kotlin.math.max
import kotlin.math.roundToInt

/**
 * On-device Google ML Kit receipt OCR v2 & phone-Gallery bill reference plugin (Phase 4–4.2, D-180–D-183).
 *
 * - Camera capture saves to `Pictures/Flash Bills` via MediaStore (default ON, zero permissions on
 *   API 29+) or app-private `filesDir/bills/` when toggled OFF.
 * - Gallery capture uses `ACTION_OPEN_DOCUMENT` with `takePersistableUriPermission` so Gallery
 *   references survive reboots without duplicating files.
 * - Pre-OCR conditioning: EXIF orientation normalization, upscale width >= 1400px (capped at
 *   2400px long edge), and 32px white margin padding so right-aligned totals never clip.
 * - Zero bill binaries or raw OCR text are ever uploaded to the cloud.
 */
@CapacitorPlugin(name = "ReceiptOcr")
class ReceiptOcrPlugin : Plugin() {
    private var pendingCameraFile: File? = null
    private var pendingSaveToGallery: Boolean = true
    private val worker = Executors.newSingleThreadExecutor()

    @PluginMethod
    fun scanReceipt(call: PluginCall) {
        val source = call.getString("source") ?: "gallery"
        val saveToGallery = call.getBoolean("saveToGallery", true) ?: true
        if (source == "camera") {
            launchCamera(call, saveToGallery)
        } else {
            launchGallery(call)
        }
    }

    @PluginMethod
    fun openInGallery(call: PluginCall) {
        val key = call.getString("local_ref_key")?.trim().orEmpty()
        if (key.isEmpty()) {
            call.resolve(JSObject().put("opened", false).put("missing", true).put("message", "No local bill linked."))
            return
        }
        worker.execute {
            val ref = LocalBillStore.getRef(context, key)
            if (ref == null) {
                call.resolve(
                    JSObject()
                        .put("opened", false)
                        .put("missing", true)
                        .put("message", "This bill photo was saved on another device or removed."),
                )
                return@execute
            }
            val intent = LocalBillStore.buildViewIntent(context, ref)
            if (intent == null) {
                call.resolve(
                    JSObject()
                        .put("opened", false)
                        .put("missing", true)
                        .put("message", "This photo was deleted or moved from your phone's Gallery."),
                )
                return@execute
            }
            val act = activity
            if (act == null) {
                call.resolve(JSObject().put("opened", false).put("message", "Could not open Gallery right now."))
                return@execute
            }
            act.runOnUiThread {
                val ok = runCatching { act.startActivity(intent) }.isSuccess
                call.resolve(
                    JSObject()
                        .put("opened", ok)
                        .put("missing", false)
                        .put("message", if (ok) "" else "No app available to open this bill file."),
                )
            }
        }
    }

    @PluginMethod
    fun getBillPreview(call: PluginCall) {
        val key = call.getString("local_ref_key")?.trim().orEmpty()
        val full = (call.getString("mode") ?: "thumb") == "full"
        if (key.isEmpty()) {
            call.resolve(JSObject().put("found", false).put("missing", true))
            return
        }
        worker.execute {
            val res = LocalBillStore.loadPreview(context, key, full)
            if (res == null) {
                call.resolve(JSObject().put("found", false).put("missing", true))
            } else {
                call.resolve(
                    JSObject()
                        .put("found", !res.missing)
                        .put("missing", res.missing)
                        .put("data_url", res.dataUrl)
                        .put("mime_type", res.mimeType)
                        .put("display_name", res.displayName)
                        .put("saved_to_gallery", res.savedToGallery),
                )
            }
        }
    }

    @PluginMethod
    fun deleteLocalBill(call: PluginCall) {
        val key = call.getString("local_ref_key")?.trim().orEmpty()
        if (key.isNotEmpty()) {
            worker.execute { LocalBillStore.deleteRef(context, key) }
        }
        call.resolve(JSObject().put("deleted", true))
    }

    private fun launchCamera(call: PluginCall, saveToGallery: Boolean) {
        try {
            val dir = File(context.cacheDir, "receipts").apply { mkdirs() }
            val file = File(dir, "scan_${System.currentTimeMillis()}.jpg")
            pendingCameraFile = file
            pendingSaveToGallery = saveToGallery
            val uri = FileProvider.getUriForFile(context, "${context.packageName}.fileprovider", file)
            val intent = Intent(MediaStore.ACTION_IMAGE_CAPTURE).apply {
                putExtra(MediaStore.EXTRA_OUTPUT, uri)
                addFlags(Intent.FLAG_GRANT_WRITE_URI_PERMISSION or Intent.FLAG_GRANT_READ_URI_PERMISSION)
            }
            startActivityForResult(call, intent, "handleCaptureResult")
        } catch (e: Exception) {
            call.reject("Could not open camera", e)
        }
    }

    private fun launchGallery(call: PluginCall) {
        try {
            val intent = Intent(Intent.ACTION_OPEN_DOCUMENT).apply {
                addCategory(Intent.CATEGORY_OPENABLE)
                type = "*/*"
                putExtra(Intent.EXTRA_MIME_TYPES, arrayOf("image/jpeg", "image/png", "image/webp", "application/pdf"))
                addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION)
            }
            startActivityForResult(call, intent, "handleGalleryResult")
        } catch (e: Exception) {
            call.reject("Could not open document picker", e)
        }
    }

    @ActivityCallback
    private fun handleCaptureResult(call: PluginCall?, result: ActivityResult) {
        val file = pendingCameraFile
        val saveToGallery = pendingSaveToGallery
        pendingCameraFile = null
        if (call == null) return
        if (result.resultCode != Activity.RESULT_OK || file == null || !file.exists() || file.length() == 0L) {
            file?.delete()
            call.resolve(JSObject().put("cancelled", true))
            return
        }
        worker.execute {
            val ref = runCatching { LocalBillStore.saveCameraBill(context, file, saveToGallery) }.getOrNull()
            processUri(call, Uri.fromFile(file), ref, deleteAfter = file)
        }
    }

    @ActivityCallback
    private fun handleGalleryResult(call: PluginCall?, result: ActivityResult) {
        if (call == null) return
        val uri = result.data?.data
        if (result.resultCode != Activity.RESULT_OK || uri == null) {
            call.resolve(JSObject().put("cancelled", true))
            return
        }
        // Take persistable read permission immediately on callback before switching threads.
        runCatching {
            val flags = (result.data?.flags ?: 0) and Intent.FLAG_GRANT_READ_URI_PERMISSION
            context.contentResolver.takePersistableUriPermission(
                uri,
                if (flags != 0) flags else Intent.FLAG_GRANT_READ_URI_PERMISSION,
            )
        }
        worker.execute {
            val ref = LocalBillStore.registerPickedDocument(context, uri)
            if (ref.mimeType == "application/pdf") {
                call.resolve(
                    JSObject()
                        .put("cancelled", false)
                        .put("amount_paise", null)
                        .put("merchant", null)
                        .put("suggested_category", null)
                        .put("date", null)
                        .put("return_days_hint", null)
                        .put("warranty_months_hint", null)
                        .put("line_items", JSArray())
                        .put("local_ref_key", ref.localRefKey)
                        .put("saved_to_gallery", ref.savedToGallery)
                        .put("display_name", ref.displayName)
                        .put("preview_data_url", null)
                        .put("image_base64", null)
                        .put("mime_type", ref.mimeType)
                        .put("size_bytes", null),
                )
            } else {
                processUri(call, uri, ref, deleteAfter = null)
            }
        }
    }

    private fun processUri(call: PluginCall, uri: Uri, ref: SmsQueue.LocalBillRef?, deleteAfter: File?) {
        try {
            val oriented = decodeOrientedBitmap(uri)
            if (oriented == null) {
                deleteAfter?.delete()
                call.reject("Could not decode receipt image")
                return
            }
            val previewUrl = if (ref != null) {
                LocalBillStore.savePreviewAndThumbFromBitmap(context, ref.localRefKey, oriented)
            } else {
                null
            }
            val sized = resizeForOcr(oriented)
            val ocrBitmap = addWhiteMargin(sized, OCR_MARGIN_PX)
            if (ocrBitmap !== sized) sized.recycle()

            val recognizer = TextRecognition.getClient(TextRecognizerOptions.DEFAULT_OPTIONS)
            val input = InputImage.fromBitmap(ocrBitmap, 0)

            recognizer.process(input)
                .addOnSuccessListener { vision ->
                    val ocrLines = vision.textBlocks.flatMap { block ->
                        block.lines.mapNotNull { line ->
                            val box = line.boundingBox
                            if (box != null && line.text.isNotBlank()) {
                                OcrLine(line.text, box.left, box.top, box.right, box.bottom)
                            } else {
                                null
                            }
                        }
                    }
                    val parsed = if (ocrLines.isNotEmpty()) {
                        ReceiptParser.parseLines(ocrLines)
                    } else {
                        ReceiptParser.parse(vision.text)
                    }
                    val fallbackRows = if (ocrLines.isNotEmpty()) {
                        ReceiptParser.visualRowTexts(ocrLines)
                    } else {
                        vision.text.split('\n')
                    }
                    val suggestedCategory = runCatching {
                        ReceiptParser.suggestCategory(
                            Sync.categoryEngine(context),
                            parsed.merchant,
                            fallbackRows,
                        )
                    }.getOrNull()
                    ocrBitmap.recycle()
                    deleteAfter?.delete()
                    recognizer.close()
                    val res = JSObject().apply {
                        put("cancelled", false)
                        put("amount_paise", parsed.amountPaise)
                        put("merchant", parsed.merchant)
                        put("suggested_category", suggestedCategory)
                        put("date", parsed.dateIso)
                        put("return_days_hint", parsed.returnDaysHint)
                        put("warranty_months_hint", parsed.warrantyMonthsHint)
                        put("line_items", lineItemsToJson(parsed.lineItems))
                        put("local_ref_key", ref?.localRefKey)
                        put("saved_to_gallery", ref?.savedToGallery ?: false)
                        put("display_name", ref?.displayName)
                        put("preview_data_url", previewUrl)
                        put("image_base64", null)
                        put("mime_type", ref?.mimeType ?: "image/jpeg")
                        put("size_bytes", null)
                    }
                    call.resolve(res)
                }
                .addOnFailureListener {
                    // Still return the local Gallery reference even if ML Kit OCR fails so attaching never blocks!
                    ocrBitmap.recycle()
                    deleteAfter?.delete()
                    recognizer.close()
                    val res = JSObject().apply {
                        put("cancelled", false)
                        put("amount_paise", null)
                        put("merchant", null)
                        put("suggested_category", null)
                        put("date", null)
                        put("return_days_hint", null)
                        put("warranty_months_hint", null)
                        put("line_items", JSArray())
                        put("local_ref_key", ref?.localRefKey)
                        put("saved_to_gallery", ref?.savedToGallery ?: false)
                        put("display_name", ref?.displayName)
                        put("preview_data_url", previewUrl)
                        put("image_base64", null)
                        put("mime_type", ref?.mimeType ?: "image/jpeg")
                        put("size_bytes", null)
                    }
                    call.resolve(res)
                }
        } catch (e: Exception) {
            deleteAfter?.delete()
            call.reject("Could not process receipt", e)
        }
    }

    private fun lineItemsToJson(items: List<ParsedLineItem>): JSArray {
        val arr = JSArray()
        for (item in items) {
            arr.put(
                JSObject()
                    .put("name", item.name)
                    .put("qty", item.qty)
                    .put("amount_paise", item.amountPaise),
            )
        }
        return arr
    }

    private fun decodeOrientedBitmap(uri: Uri): Bitmap? {
        val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
        context.contentResolver.openInputStream(uri)?.use { BitmapFactory.decodeStream(it, null, bounds) }
        if (bounds.outWidth <= 0 || bounds.outHeight <= 0) return null
        var sample = 1
        while (max(bounds.outWidth / sample, bounds.outHeight / sample) > OCR_MAX_EDGE_PX * 2) {
            sample *= 2
        }
        val opts = BitmapFactory.Options().apply { inSampleSize = sample }
        val decoded = context.contentResolver.openInputStream(uri)?.use {
            BitmapFactory.decodeStream(it, null, opts)
        } ?: return null
        val orientation = runCatching {
            context.contentResolver.openInputStream(uri)?.use { input ->
                ExifInterface(input).getAttributeInt(
                    ExifInterface.TAG_ORIENTATION,
                    ExifInterface.ORIENTATION_NORMAL,
                )
            }
        }.getOrNull() ?: ExifInterface.ORIENTATION_NORMAL
        return LocalBillStore.rotateBitmap(decoded, orientation)
    }

    private fun resizeForOcr(src: Bitmap): Bitmap {
        var scale = 1f
        if (src.width < OCR_MIN_WIDTH_PX) {
            scale = OCR_MIN_WIDTH_PX.toFloat() / src.width.toFloat()
        }
        val longestAfter = max(src.width, src.height) * scale
        if (longestAfter > OCR_MAX_EDGE_PX) {
            scale = OCR_MAX_EDGE_PX.toFloat() / max(src.width, src.height).toFloat()
        }
        if (scale in 0.98f..1.02f) return src
        val w = max(1, (src.width * scale).roundToInt())
        val h = max(1, (src.height * scale).roundToInt())
        val scaled = Bitmap.createScaledBitmap(src, w, h, true)
        if (scaled !== src) src.recycle()
        return scaled
    }

    private fun addWhiteMargin(src: Bitmap, pad: Int): Bitmap {
        val out = Bitmap.createBitmap(src.width + pad * 2, src.height + pad * 2, Bitmap.Config.ARGB_8888)
        val canvas = Canvas(out)
        canvas.drawColor(Color.WHITE)
        canvas.drawBitmap(src, pad.toFloat(), pad.toFloat(), null)
        return out
    }

    companion object {
        private const val OCR_MIN_WIDTH_PX = 1400
        private const val OCR_MAX_EDGE_PX = 2400
        private const val OCR_MARGIN_PX = 32
    }
}
