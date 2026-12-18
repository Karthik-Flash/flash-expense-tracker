// On-device ML Kit Receipt OCR bridge (UpgradePhase 4, D-180) + web file compression fallback.
// Raw OCR text stays strictly on-device and is never transmitted to the server.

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
  image_base64: string | null
  mime_type: 'image/jpeg' | 'image/png' | 'image/webp' | 'application/pdf' | null
  size_bytes: number | null
}

interface ReceiptOcrPlugin {
  scanReceipt(options: { source: 'camera' | 'gallery' }): Promise<ReceiptScanResult>
}

const ocrPlugin: ReceiptOcrPlugin | null = Capacitor.isNativePlatform()
  ? registerPlugin<ReceiptOcrPlugin>('ReceiptOcr')
  : null

export function isNativeOcrAvailable(): boolean {
  return ocrPlugin !== null
}

export async function scanReceiptNative(source: 'camera' | 'gallery'): Promise<ReceiptScanResult> {
  if (!ocrPlugin) {
    return {
      cancelled: true,
      amount_paise: null,
      merchant: null,
      suggested_category: null,
      date: null,
      return_days_hint: null,
      warranty_months_hint: null,
      image_base64: null,
      mime_type: null,
      size_bytes: null,
    }
  }
  return ocrPlugin.scanReceipt({ source })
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
  // Compress images via canvas when available in browser DOM.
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
