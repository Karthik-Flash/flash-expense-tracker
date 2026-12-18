// On-device ML Kit Receipt OCR v2 & phone-Gallery bill bridge (Phase 4–4.2, D-180–D-183).
// Raw OCR text and bill photos stay strictly on-device; zero bill binaries leave the phone.

import { Capacitor, registerPlugin } from '@capacitor/core'

export interface ReceiptLineItem {
  name: string
  qty: number
  amount_paise: number
}

export interface ReceiptScanResult {
  cancelled?: boolean
  amount_paise: number | null
  merchant: string | null
  suggested_category?: string | null
  date: string | null // YYYY-MM-DD
  return_days_hint: number | null
  warranty_months_hint: number | null
  line_items?: ReceiptLineItem[]
  local_ref_key?: string | null
  saved_to_gallery?: boolean
  display_name?: string | null
  preview_data_url?: string | null
  image_base64: string | null
  mime_type: 'image/jpeg' | 'image/png' | 'image/webp' | 'application/pdf' | null
  size_bytes: number | null
}

export interface OpenGalleryResult {
  opened: boolean
  missing?: boolean
  message?: string
}

export interface BillPreviewResult {
  found: boolean
  missing?: boolean
  data_url?: string | null
  mime_type?: string | null
  display_name?: string | null
  saved_to_gallery?: boolean
}

interface ReceiptOcrPlugin {
  scanReceipt(options: { source: 'camera' | 'gallery'; saveToGallery?: boolean }): Promise<ReceiptScanResult>
  openInGallery(options: { local_ref_key: string }): Promise<OpenGalleryResult>
  getBillPreview(options: { local_ref_key: string; mode?: 'thumb' | 'full' }): Promise<BillPreviewResult>
  deleteLocalBill(options: { local_ref_key: string }): Promise<{ deleted: boolean }>
}

const ocrPlugin: ReceiptOcrPlugin | null = Capacitor.isNativePlatform()
  ? registerPlugin<ReceiptOcrPlugin>('ReceiptOcr')
  : null

const previewMemCache = new Map<string, BillPreviewResult>()

export function isNativeOcrAvailable(): boolean {
  return ocrPlugin !== null
}

export async function scanReceiptNative(
  source: 'camera' | 'gallery',
  saveToGallery = true,
): Promise<ReceiptScanResult> {
  if (!ocrPlugin) {
    return {
      cancelled: true,
      amount_paise: null,
      merchant: null,
      suggested_category: null,
      date: null,
      return_days_hint: null,
      warranty_months_hint: null,
      line_items: [],
      local_ref_key: null,
      saved_to_gallery: false,
      display_name: null,
      preview_data_url: null,
      image_base64: null,
      mime_type: null,
      size_bytes: null,
    }
  }
  const res = await ocrPlugin.scanReceipt({ source, saveToGallery })
  if (res.local_ref_key && res.preview_data_url) {
    previewMemCache.set(`thumb:${res.local_ref_key}`, {
      found: true,
      data_url: res.preview_data_url,
      mime_type: res.mime_type ?? 'image/jpeg',
      display_name: res.display_name ?? null,
      saved_to_gallery: res.saved_to_gallery ?? false,
    })
  }
  return res
}

export async function openBillInGallery(localRefKey: string): Promise<OpenGalleryResult> {
  if (!ocrPlugin) {
    return { opened: false, message: 'Open Flash on the Android phone where this bill was saved.' }
  }
  return ocrPlugin.openInGallery({ local_ref_key: localRefKey })
}

export async function getBillPreview(
  localRefKey: string,
  mode: 'thumb' | 'full' = 'thumb',
): Promise<BillPreviewResult> {
  const cacheKey = `${mode}:${localRefKey}`
  const hit = previewMemCache.get(cacheKey)
  if (hit) return hit
  if (!ocrPlugin) return { found: false, missing: true }
  const res = await ocrPlugin.getBillPreview({ local_ref_key: localRefKey, mode })
  if (res.found) previewMemCache.set(cacheKey, res)
  return res
}

export async function deleteLocalBillRef(localRefKey: string): Promise<void> {
  previewMemCache.delete(`thumb:${localRefKey}`)
  previewMemCache.delete(`full:${localRefKey}`)
  if (!ocrPlugin) return
  try {
    await ocrPlugin.deleteLocalBill({ local_ref_key: localRefKey })
  } catch {
    // Best-effort cleanup of local ref cache.
  }
}

export const MAX_ATTACHMENT_BYTES = 5 * 1024 * 1024

function readAsDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result ?? ''))
    reader.onerror = () => reject(new Error('Could not read file'))
    reader.readAsDataURL(blob)
  })
}

/** Compress an image (max 1600px long edge, JPEG q=0.80) or validate a PDF (<=5 MB) on web. */
export async function prepareWebAttachment(file: File): Promise<{
  image_base64: string
  mime_type: 'image/jpeg' | 'image/png' | 'image/webp' | 'application/pdf'
  size_bytes: number
}> {
  if (file.type === 'application/pdf') {
    if (file.size <= 0 || file.size > MAX_ATTACHMENT_BYTES) {
      throw new Error('PDF must be 5 MB or smaller.')
    }
    const url = await readAsDataUrl(file)
    const b64 = url.split(',', 2)[1] ?? ''
    return { image_base64: b64, mime_type: 'application/pdf', size_bytes: file.size }
  }
  if (!['image/jpeg', 'image/png', 'image/webp'].includes(file.type)) {
    throw new Error('Choose a JPEG, PNG, WebP image, or PDF.')
  }
  if (typeof document !== 'undefined' && typeof createImageBitmap === 'function') {
    const bmp = await createImageBitmap(file)
    try {
      const longest = Math.max(bmp.width, bmp.height)
      const scale = longest > 1600 ? 1600 / longest : 1
      const w = Math.max(1, Math.round(bmp.width * scale))
      const h = Math.max(1, Math.round(bmp.height * scale))
      const canvas = document.createElement('canvas')
      canvas.width = w
      canvas.height = h
      const ctx = canvas.getContext('2d')
      if (ctx) {
        ctx.drawImage(bmp, 0, 0, w, h)
        const blob = await new Promise<Blob | null>((res) => canvas.toBlob(res, 'image/jpeg', 0.8))
        if (blob && blob.size > 0 && blob.size <= MAX_ATTACHMENT_BYTES) {
          const url = await readAsDataUrl(blob)
          return {
            image_base64: url.split(',', 2)[1] ?? '',
            mime_type: 'image/jpeg',
            size_bytes: blob.size,
          }
        }
      }
    } finally {
      bmp.close()
    }
  }
  if (file.size <= 0 || file.size > MAX_ATTACHMENT_BYTES) {
    throw new Error('File must be 5 MB or smaller.')
  }
  const url = await readAsDataUrl(file)
  return {
    image_base64: url.split(',', 2)[1] ?? '',
    mime_type: file.type as 'image/jpeg' | 'image/png' | 'image/webp',
    size_bytes: file.size,
  }
}
