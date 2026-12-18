package app.flashexpense.android

import android.content.ContentValues
import android.content.Context
import android.content.Intent
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Matrix
import android.media.ExifInterface
import android.net.Uri
import android.os.Build
import android.provider.MediaStore
import android.provider.OpenableColumns
import android.util.Base64
import androidx.core.content.FileProvider
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.io.InputStream
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import java.util.UUID
import kotlin.math.max
import kotlin.math.roundToInt

/**
 * 100% on-device bill photo storage backed by Android MediaStore Gallery (`Pictures/Flash Bills`)
 * or app-private `filesDir/bills/`, plus persistable document URIs and local thumbnail cache
 * (Phase 4.2, D-183). Zero bill binaries are ever uploaded to the cloud.
 */
object LocalBillStore {
    private const val GALLERY_REL_PATH = "Pictures/Flash Bills"
    private const val THUMB_EDGE_PX = 480
    private const val FULL_EDGE_PX = 1600
    private const val THUMB_QUALITY = 76
    private const val FULL_QUALITY = 82

    data class PreviewResult(
        val dataUrl: String?,
        val mimeType: String,
        val displayName: String,
        val savedToGallery: Boolean,
        val missing: Boolean = false,
    )

    fun saveCameraBill(context: Context, sourceFile: File, saveToGallery: Boolean): SmsQueue.LocalBillRef {
        val now = System.currentTimeMillis()
        val key = UUID.randomUUID().toString()
        val stamp = SimpleDateFormat("yyyyMMdd_HHmmss", Locale.US).format(Date(now))
        val displayName = "Flash_Bill_$stamp.jpg"

        var galleryUri: String? = null
        var inGallery = false

        if (saveToGallery && Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            val values = ContentValues().apply {
                put(MediaStore.Images.Media.DISPLAY_NAME, displayName)
                put(MediaStore.Images.Media.MIME_TYPE, "image/jpeg")
                put(MediaStore.Images.Media.RELATIVE_PATH, GALLERY_REL_PATH)
                put(MediaStore.Images.Media.IS_PENDING, 1)
            }
            val resolver = context.contentResolver
            val inserted = runCatching { resolver.insert(MediaStore.Images.Media.EXTERNAL_CONTENT_URI, values) }.getOrNull()
            if (inserted != null) {
                val copied = runCatching {
                    resolver.openOutputStream(inserted)?.use { out ->
                        FileInputStream(sourceFile).use { input -> input.copyTo(out) }
                    }
                    resolver.update(inserted, ContentValues().apply { put(MediaStore.Images.Media.IS_PENDING, 0) }, null, null)
                }.isSuccess
                if (copied) {
                    galleryUri = inserted.toString()
                    inGallery = true
                } else {
                    runCatching { resolver.delete(inserted, null, null) }
                }
            }
        }

        if (galleryUri == null) {
            val dir = File(context.filesDir, "bills").apply { mkdirs() }
            val dest = File(dir, "$key.jpg")
            FileInputStream(sourceFile).use { input ->
                FileOutputStream(dest).use { out -> input.copyTo(out) }
            }
            galleryUri = "file://${dest.absolutePath}"
            inGallery = false
        }

        val ref = SmsQueue.LocalBillRef(
            localRefKey = key,
            galleryUri = galleryUri,
            displayName = displayName,
            mimeType = "image/jpeg",
            savedToGallery = inGallery,
            createdAt = now,
        )
        SmsQueue(context).use { it.saveLocalBillRef(ref) }
        return ref
    }

    fun registerPickedDocument(context: Context, uri: Uri): SmsQueue.LocalBillRef {
        val now = System.currentTimeMillis()
        val key = UUID.randomUUID().toString()
        runCatching {
            context.contentResolver.takePersistableUriPermission(uri, Intent.FLAG_GRANT_READ_URI_PERMISSION)
        }
        val mime = context.contentResolver.getType(uri)?.takeIf { it.isNotBlank() } ?: "image/jpeg"
        val displayName = queryDisplayName(context, uri) ?: if (mime == "application/pdf") "Receipt.pdf" else "Receipt.jpg"
        val ref = SmsQueue.LocalBillRef(
            localRefKey = key,
            galleryUri = uri.toString(),
            displayName = displayName,
            mimeType = mime,
            savedToGallery = true,
            createdAt = now,
        )
        SmsQueue(context).use { it.saveLocalBillRef(ref) }
        return ref
    }

    fun cacheThumbnailFromBitmap(context: Context, localRefKey: String, src: Bitmap): String? {
        return runCatching {
            val thumb = scaleDown(src, THUMB_EDGE_PX)
            val bytes = ByteArrayOutputStream().use { out ->
                thumb.compress(Bitmap.CompressFormat.JPEG, THUMB_QUALITY, out)
                out.toByteArray()
            }
            if (thumb !== src) thumb.recycle()
            val file = thumbFile(context, localRefKey)
            file.parentFile?.mkdirs()
            FileOutputStream(file).use { it.write(bytes) }
            "data:image/jpeg;base64," + Base64.encodeToString(bytes, Base64.NO_WRAP)
        }.getOrNull()
    }

    fun getRef(context: Context, localRefKey: String): SmsQueue.LocalBillRef? =
        SmsQueue(context).use { it.getLocalBillRef(localRefKey) }

    fun deleteRef(context: Context, localRefKey: String) {
        val existing = getRef(context, localRefKey)
        if (existing != null && !existing.savedToGallery && existing.galleryUri.startsWith("file://")) {
            runCatching { File(existing.galleryUri.removePrefix("file://")).delete() }
        }
        runCatching { thumbFile(context, localRefKey).delete() }
        SmsQueue(context).use { it.deleteLocalBillRef(localRefKey) }
    }

    fun loadPreview(context: Context, localRefKey: String, full: Boolean): PreviewResult? {
        val ref = getRef(context, localRefKey) ?: return null
        if (ref.mimeType == "application/pdf") {
            val exists = targetExists(context, ref.galleryUri)
            return PreviewResult(
                dataUrl = null,
                mimeType = ref.mimeType,
                displayName = ref.displayName,
                savedToGallery = ref.savedToGallery,
                missing = !exists,
            )
        }
        val cached = thumbFile(context, localRefKey)
        if (!full && cached.exists() && cached.length() > 0L) {
            val bytes = runCatching { cached.readBytes() }.getOrNull()
            if (bytes != null) {
                return PreviewResult(
                    dataUrl = "data:image/jpeg;base64," + Base64.encodeToString(bytes, Base64.NO_WRAP),
                    mimeType = "image/jpeg",
                    displayName = ref.displayName,
                    savedToGallery = ref.savedToGallery,
                    missing = false,
                )
            }
        }
        val targetEdge = if (full) FULL_EDGE_PX else THUMB_EDGE_PX
        val quality = if (full) FULL_QUALITY else THUMB_QUALITY
        val bmp = decodeScaledOriented(context, ref.galleryUri, targetEdge)
        if (bmp == null) {
            return PreviewResult(
                dataUrl = null,
                mimeType = ref.mimeType,
                displayName = ref.displayName,
                savedToGallery = ref.savedToGallery,
                missing = true,
            )
        }
        val bytes = ByteArrayOutputStream().use { out ->
            bmp.compress(Bitmap.CompressFormat.JPEG, quality, out)
            out.toByteArray()
        }
        if (!full) {
            runCatching {
                cached.parentFile?.mkdirs()
                FileOutputStream(cached).use { it.write(bytes) }
            }
        }
        bmp.recycle()
        return PreviewResult(
            dataUrl = "data:image/jpeg;base64," + Base64.encodeToString(bytes, Base64.NO_WRAP),
            mimeType = "image/jpeg",
            displayName = ref.displayName,
            savedToGallery = ref.savedToGallery,
            missing = false,
        )
    }

    fun buildViewIntent(context: Context, ref: SmsQueue.LocalBillRef): Intent? {
        if (!targetExists(context, ref.galleryUri)) return null
        val viewUri = if (ref.galleryUri.startsWith("file://")) {
            val file = File(ref.galleryUri.removePrefix("file://"))
            FileProvider.getUriForFile(context, "${context.packageName}.fileprovider", file)
        } else {
            Uri.parse(ref.galleryUri)
        }
        return Intent(Intent.ACTION_VIEW).apply {
            setDataAndType(viewUri, ref.mimeType)
            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK)
        }
    }

    fun targetExists(context: Context, uriStr: String): Boolean {
        if (uriStr.startsWith("file://")) {
            val f = File(uriStr.removePrefix("file://"))
            return f.exists() && f.length() > 0L
        }
        return runCatching {
            val uri = Uri.parse(uriStr)
            context.contentResolver.openAssetFileDescriptor(uri, "r")?.use { true } ?: false
        }.getOrDefault(false)
    }

    private fun openStream(context: Context, uriStr: String): InputStream? {
        if (uriStr.startsWith("file://")) {
            val f = File(uriStr.removePrefix("file://"))
            return if (f.exists()) FileInputStream(f) else null
        }
        return runCatching { context.contentResolver.openInputStream(Uri.parse(uriStr)) }.getOrNull()
    }

    private fun decodeScaledOriented(context: Context, uriStr: String, maxEdge: Int): Bitmap? {
        val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
        openStream(context, uriStr)?.use { BitmapFactory.decodeStream(it, null, bounds) } ?: return null
        if (bounds.outWidth <= 0 || bounds.outHeight <= 0) return null
        var sample = 1
        while (max(bounds.outWidth / sample, bounds.outHeight / sample) > maxEdge * 2) {
            sample *= 2
        }
        val opts = BitmapFactory.Options().apply { inSampleSize = sample }
        val decoded = openStream(context, uriStr)?.use { BitmapFactory.decodeStream(it, null, opts) } ?: return null
        val orientation = runCatching {
            openStream(context, uriStr)?.use {
                ExifInterface(it).getAttributeInt(ExifInterface.TAG_ORIENTATION, ExifInterface.ORIENTATION_NORMAL)
            }
        }.getOrNull() ?: ExifInterface.ORIENTATION_NORMAL
        val oriented = rotateBitmap(decoded, orientation)
        val scaled = scaleDown(oriented, maxEdge)
        if (scaled !== oriented) oriented.recycle()
        return scaled
    }

    fun rotateBitmap(src: Bitmap, orientation: Int): Bitmap {
        val m = Matrix()
        when (orientation) {
            ExifInterface.ORIENTATION_ROTATE_90 -> m.postRotate(90f)
            ExifInterface.ORIENTATION_ROTATE_180 -> m.postRotate(180f)
            ExifInterface.ORIENTATION_ROTATE_270 -> m.postRotate(270f)
            ExifInterface.ORIENTATION_FLIP_HORIZONTAL -> m.postScale(-1f, 1f)
            ExifInterface.ORIENTATION_FLIP_VERTICAL -> m.postScale(1f, -1f)
            ExifInterface.ORIENTATION_TRANSPOSE -> {
                m.postRotate(90f)
                m.postScale(-1f, 1f)
            }
            ExifInterface.ORIENTATION_TRANSVERSE -> {
                m.postRotate(270f)
                m.postScale(-1f, 1f)
            }
            else -> return src
        }
        val out = Bitmap.createBitmap(src, 0, 0, src.width, src.height, m, true)
        if (out !== src) src.recycle()
        return out
    }

    private fun scaleDown(src: Bitmap, maxEdge: Int): Bitmap {
        val longest = max(src.width, src.height)
        if (longest <= maxEdge) return src
        val scale = maxEdge.toFloat() / longest.toFloat()
        val w = max(1, (src.width * scale).roundToInt())
        val h = max(1, (src.height * scale).roundToInt())
        return Bitmap.createScaledBitmap(src, w, h, true)
    }

    private fun thumbFile(context: Context, localRefKey: String): File =
        File(File(context.cacheDir, "bill_thumbs"), "$localRefKey.jpg")

    private fun queryDisplayName(context: Context, uri: Uri): String? = runCatching {
        context.contentResolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)?.use { c ->
            if (c.moveToFirst()) c.getString(0) else null
        }
    }.getOrNull()
}
