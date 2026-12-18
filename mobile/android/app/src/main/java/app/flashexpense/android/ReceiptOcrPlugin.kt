package app.flashexpense.android

import android.app.Activity
import android.content.Intent
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.net.Uri
import android.os.Build
import android.provider.MediaStore
import android.util.Base64
import androidx.activity.result.ActivityResult
import androidx.core.content.FileProvider
import app.flashexpense.android.parser.OcrLine
import app.flashexpense.android.parser.ReceiptParser
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.ActivityCallback
import com.getcapacitor.annotation.CapacitorPlugin
import com.google.mlkit.vision.common.InputImage
import com.google.mlkit.vision.text.TextRecognition
import com.google.mlkit.vision.text.latin.TextRecognizerOptions
import java.io.ByteArrayOutputStream
import java.io.File
import kotlin.math.max
import kotlin.math.roundToInt

/**
 * On-device Google ML Kit receipt OCR & image compression plugin (UpgradePhase 4, D-180).
 *
 * - Camera capture uses FileProvider temp cache URI (zero external storage permissions).
 * - Gallery capture uses Android Photo Picker on API 33+ (zero READ_EXTERNAL_STORAGE permission).
 * - Resizes long edge <= 1600px, compresses JPEG quality 80 (~150-350 KB).
 * - Runs ML Kit TextRecognition strictly on-device; raw OCR text is discarded immediately after
 *   extracting structured prefill fields (`amount_paise`, `merchant`, `date`, return/warranty hints).
 */
@CapacitorPlugin(name = "ReceiptOcr")
class ReceiptOcrPlugin : Plugin() {
    private var pendingCameraFile: File? = null

    @PluginMethod
    fun scanReceipt(call: PluginCall) {
        val source = call.getString("source") ?: "gallery"
        if (source == "camera") {
            launchCamera(call)
        } else {
            launchGallery(call)
        }
    }

    private fun launchCamera(call: PluginCall) {
        try {
            val dir = File(context.cacheDir, "receipts").apply { mkdirs() }
            val file = File(dir, "scan_${System.currentTimeMillis()}.jpg")
            pendingCameraFile = file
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
            val intent = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                Intent(MediaStore.ACTION_PICK_IMAGES).apply { type = "image/*" }
            } else {
                Intent(Intent.ACTION_GET_CONTENT).apply {
                    type = "image/*"
                    addCategory(Intent.CATEGORY_OPENABLE)
                }
            }
            startActivityForResult(call, intent, "handleGalleryResult")
        } catch (e: Exception) {
            call.reject("Could not open photo picker", e)
        }
    }

    @ActivityCallback
    private fun handleCaptureResult(call: PluginCall?, result: ActivityResult) {
        val file = pendingCameraFile
        pendingCameraFile = null
        if (call == null) return
        if (result.resultCode != Activity.RESULT_OK || file == null || !file.exists() || file.length() == 0L) {
            file?.delete()
            call.resolve(JSObject().put("cancelled", true))
            return
        }
        processUri(call, Uri.fromFile(file), deleteAfter = file)
    }

    @ActivityCallback
    private fun handleGalleryResult(call: PluginCall?, result: ActivityResult) {
        if (call == null) return
        val uri = result.data?.data
        if (result.resultCode != Activity.RESULT_OK || uri == null) {
            call.resolve(JSObject().put("cancelled", true))
            return
        }
        processUri(call, uri, deleteAfter = null)
    }

    private fun processUri(call: PluginCall, uri: Uri, deleteAfter: File?) {
        try {
            val bitmap = decodeScaledBitmap(uri, MAX_EDGE_PX)
            if (bitmap == null) {
                deleteAfter?.delete()
                call.reject("Could not decode receipt image")
                return
            }
            val compressed = ByteArrayOutputStream().use { out ->
                bitmap.compress(Bitmap.CompressFormat.JPEG, JPEG_QUALITY, out)
                out.toByteArray()
            }
            val b64 = Base64.encodeToString(compressed, Base64.NO_WRAP)
            val recognizer = TextRecognition.getClient(TextRecognizerOptions.DEFAULT_OPTIONS)
            val input = InputImage.fromBitmap(bitmap, 0)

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
                    bitmap.recycle()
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
                        put("image_base64", b64)
                        put("mime_type", "image/jpeg")
                        put("size_bytes", compressed.size)
                    }
                    call.resolve(res)
                }
                .addOnFailureListener {
                    // Still return the compressed image even if ML Kit OCR fails so attaching never blocks!
                    bitmap.recycle()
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
                        put("image_base64", b64)
                        put("mime_type", "image/jpeg")
                        put("size_bytes", compressed.size)
                    }
                    call.resolve(res)
                }
        } catch (e: Exception) {
            deleteAfter?.delete()
            call.reject("Could not process receipt", e)
        }
    }

    private fun decodeScaledBitmap(uri: Uri, maxEdge: Int): Bitmap? {
        val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
        context.contentResolver.openInputStream(uri)?.use { BitmapFactory.decodeStream(it, null, bounds) }
        if (bounds.outWidth <= 0 || bounds.outHeight <= 0) return null
        var sample = 1
        while (max(bounds.outWidth / sample, bounds.outHeight / sample) > maxEdge * 2) {
            sample *= 2
        }
        val opts = BitmapFactory.Options().apply { inSampleSize = sample }
        val decoded = context.contentResolver.openInputStream(uri)?.use {
            BitmapFactory.decodeStream(it, null, opts)
        } ?: return null
        val longest = max(decoded.width, decoded.height)
        if (longest <= maxEdge) return decoded
        val scale = maxEdge.toFloat() / longest.toFloat()
        val w = max(1, (decoded.width * scale).roundToInt())
        val h = max(1, (decoded.height * scale).roundToInt())
        val scaled = Bitmap.createScaledBitmap(decoded, w, h, true)
        if (scaled !== decoded) decoded.recycle()
        return scaled
    }

    companion object {
        private const val MAX_EDGE_PX = 1600
        private const val JPEG_QUALITY = 80
    }
}
