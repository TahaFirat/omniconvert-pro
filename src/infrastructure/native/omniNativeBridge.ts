import { Capacitor, registerPlugin, type PluginListenerHandle } from '@capacitor/core';
import { Haptics, ImpactStyle, NotificationType } from '@capacitor/haptics';
import { Share } from '@capacitor/share';
import { Clipboard } from '@capacitor/clipboard';
import { Filesystem, Directory } from '@capacitor/filesystem';
import { sanitizeFileNameBase, splitFileName } from '../../core/fileNameUtils';

export interface NativeImageConvertParams {
  base64Data: string;
  sourceFormat: string;
  targetFormat: string;
  quality: number;
  maxDimension?: number;
  stripExif: boolean;
}

export interface NativeBinaryResult {
  base64Data: string;
  mime: string;
  sizeBytes: number;
}

export interface NativeOcrParams {
  base64Data: string;
  sourceFormat: string;
  language: string;
  password?: string;
}

export interface NativeOcrResult {
  text: string;
  confidence: number;
}

export interface NativeMediaParams {
  inputPath: string;
  targetFormat: string;
  resolution?: '1080p' | '720p' | '480p';
  maxDurationSec?: number;
}

export interface NativeMediaResult {
  outputPath: string;
  nativeUri?: string;
  base64Data?: string;
  mime: string;
  sizeBytes: number;
}

export interface NativePdfPreviewPageResult {
  base64Data: string;
  mime: string;
  pageCount: number;
  width: number;
  height: number;
}

export interface OmniNativeEnginePlugin {
  isAvailable(): Promise<{ available: boolean; platform: string; osVersion: string }>;
  setNativeAppearance(options: { theme: 'light' | 'dark' | 'amoled' | 'system' }): Promise<{ applied: string }>;
  convertImage(options: NativeImageConvertParams): Promise<NativeBinaryResult>;
  recognizeTextOcr(options: NativeOcrParams): Promise<NativeOcrResult>;
  convertMedia(options: NativeMediaParams): Promise<NativeMediaResult>;
  videoToGif(options: { inputPath: string; fps?: number; maxDurationSec?: number; maxDimension?: number }): Promise<NativeBinaryResult>;
  pdfToImages(options: {
    base64Data: string;
    targetFormat: string;
    dpi: number;
    pageNumber?: number;
    password?: string;
  }): Promise<NativeBinaryResult & { pageCount?: number }>;
  unlockPdf(options: { base64Data: string; password: string }): Promise<NativeBinaryResult>;
  textToVectorPdf(options: { text: string }): Promise<NativeBinaryResult>;
  renderPdfPreviewPage(options: {
    base64Data: string;
    pageNumber: number;
    maxWidth?: number;
    password?: string;
  }): Promise<NativePdfPreviewPageResult>;
  openQuickLook(options: { base64Data: string; fileName: string }): Promise<{ presented: boolean }>;
  cleanupTempWorkspace(): Promise<{ cleanedBytes: number; removedDirs: number }>;
  getTempCacheSize(): Promise<{ totalBytes: number }>;
  getSharedInboxFiles(): Promise<{
    files: Array<{ name: string; base64Data: string; mime: string }>;
    skippedLargeCount?: number;
  }>;
}

export interface StoreKitProductInfo {
  id: string;
  displayName: string;
  displayPrice: string;
  description: string;
  hasFreeTrial?: boolean;
  freeTrialDays?: number;
  isEligibleForIntroOffer?: boolean;
}

export interface NativeEntitlementsSnapshot {
  isPro: boolean;
  isLifetime?: boolean;
  hasActiveSubscription?: boolean;
  hasLegacySubscription?: boolean;
  tokenBalance?: number;
  freeQuotaUsed?: number;
  activeProductIds: string[];
  expiresAtMs?: number;
}

export interface OmniBillingPlugin {
  getProducts(options: { productIds: string[] }): Promise<{ products: StoreKitProductInfo[] }>;
  purchaseProduct(options: { productId: string }): Promise<{
    success: boolean;
    cancelled?: boolean;
    pending?: boolean;
    transactionId?: string;
    productId: string;
    creditedTokens?: number;
    tokenBalance?: number;
    freeQuotaUsed?: number;
    isPro?: boolean;
    isLifetime?: boolean;
    hasActiveSubscription?: boolean;
    expiresAtMs?: number;
  }>;
  checkActiveEntitlements(): Promise<NativeEntitlementsSnapshot>;
  consumeQuota(options: { amount: number; freeLimit: number }): Promise<{
    allowed: boolean;
    freeUsed: number;
    tokensSpent: number;
    tokenBalance: number;
    freeQuotaUsed: number;
  }>;
  refundQuota(options: { freeUsed: number; tokensSpent: number }): Promise<{
    tokenBalance: number;
    freeQuotaUsed: number;
  }>;
  restorePurchases(): Promise<
    NativeEntitlementsSnapshot & {
      restoredProductIds: string[];
    }
  >;
  showManageSubscriptions(): Promise<{ presented: boolean }>;
  requestAppStoreReview(): Promise<{ presented: boolean }>;
  addListener(
    eventName: 'entitlementsUpdated',
    listenerFunc: (snapshot: NativeEntitlementsSnapshot) => void,
  ): Promise<PluginListenerHandle>;
}

export const OmniNativeEngine = registerPlugin<OmniNativeEnginePlugin>('OmniNativeEngine');
export const OmniBilling = registerPlugin<OmniBillingPlugin>('OmniBilling');

export function isNativeIos(): boolean {
  return Capacitor.isNativePlatform() && Capacitor.getPlatform() === 'ios';
}

export function isNativePlatform(): boolean {
  return Capacitor.isNativePlatform();
}

export async function triggerHapticImpact(style: 'light' | 'medium' = 'light'): Promise<void> {
  if (!isNativePlatform()) return;
  try {
    await Haptics.impact({
      style: style === 'medium' ? ImpactStyle.Medium : ImpactStyle.Light,
    });
  } catch {
    // Non-fatal on simulators or unsupported devices
  }
}

export async function triggerHapticNotification(type: 'success' | 'warning' | 'error'): Promise<void> {
  if (!isNativePlatform()) return;
  try {
    const map = {
      success: NotificationType.Success,
      warning: NotificationType.Warning,
      error: NotificationType.Error,
    };
    await Haptics.notification({ type: map[type] });
  } catch {
    // Non-fatal
  }
}

export async function readClipboardContent(): Promise<{ text?: string }> {
  try {
    if (isNativePlatform()) {
      const result = await Clipboard.read();
      return { text: result.value || undefined };
    }
    if (typeof navigator !== 'undefined' && navigator.clipboard?.readText) {
      const text = await navigator.clipboard.readText();
      return { text: text || undefined };
    }
  } catch {
    return {};
  }
  return {};
}

export async function uint8ToBase64(bytes: Uint8Array): Promise<string> {
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const chunk = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode(...chunk);
  }
  return btoa(binary);
}

export function base64ToUint8(base64: string): Uint8Array {
  const binary = atob(base64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

/**
 * Writes a Blob into Capacitor's Cache directory in 2 MB chunks (multiple of 3 bytes for clean base64)
 * so large videos NEVER allocate one giant JS string in RAM.
 */
export async function writeBlobToNativeCacheChunked(
  blob: Blob,
  relativePath: string,
): Promise<{ uri: string; nativePath: string }> {
  // 2,359,296 bytes = 2.25 MiB (divisible by 3 so base64 chunks concatenate cleanly if needed, and safe RAM footprint)
  const CHUNK_BYTES = 2_359_296;
  const totalSize = blob.size;

  if (totalSize <= CHUNK_BYTES) {
    const bytes = new Uint8Array(await blob.arrayBuffer());
    const base64 = await uint8ToBase64(bytes);
    const res = await Filesystem.writeFile({
      path: relativePath,
      data: base64,
      directory: Directory.Cache,
      recursive: true,
    });
    return { uri: res.uri, nativePath: decodeURIComponent(res.uri.replace(/^file:\/\//, '')) };
  }

  let offset = 0;
  let finalUri = '';
  while (offset < totalSize) {
    const slice = blob.slice(offset, Math.min(offset + CHUNK_BYTES, totalSize));
    const bytes = new Uint8Array(await slice.arrayBuffer());
    const base64 = await uint8ToBase64(bytes);
    if (offset === 0) {
      const res = await Filesystem.writeFile({
        path: relativePath,
        data: base64,
        directory: Directory.Cache,
        recursive: true,
      });
      finalUri = res.uri;
    } else {
      await Filesystem.appendFile({
        path: relativePath,
        data: base64,
        directory: Directory.Cache,
      });
    }
    offset += CHUNK_BYTES;
  }

  return { uri: finalUri, nativePath: decodeURIComponent(finalUri.replace(/^file:\/\//, '')) };
}

/**
 * Streams a native iOS Cache file back into a Blob via Capacitor's file URL scheme (zero base64 RAM overhead!).
 */
export async function readNativeFileAsBlob(nativePath: string, mime: string): Promise<Blob> {
  const convertedUrl = Capacitor.convertFileSrc(nativePath);
  try {
    const res = await fetch(convertedUrl);
    if (res.ok) {
      const raw = await res.blob();
      return raw.type ? raw : new Blob([raw], { type: mime });
    }
  } catch {
    // Fallback to Filesystem.readFile below
  }
  const readBack = await Filesystem.readFile({ path: nativePath });
  const outBytes = base64ToUint8(String(readBack.data));
  const copy = new Uint8Array(outBytes.byteLength);
  copy.set(outBytes);
  return new Blob([copy], { type: mime });
}

/**
 * Opens native iOS QuickLook (QLPreviewController) for pinch-to-zoom full-screen preview.
 */
export async function openNativeQuickLook(blob: Blob, fileName: string): Promise<boolean> {
  if (!isNativeIos()) return false;
  try {
    const bytes = new Uint8Array(await blob.arrayBuffer());
    const base64Data = await uint8ToBase64(bytes);
    const res = await OmniNativeEngine.openQuickLook({ base64Data, fileName });
    return Boolean(res.presented);
  } catch {
    return false;
  }
}

/**
 * Shares or downloads a converted output file safely:
 * - Preserves the EXACT user-chosen clean filename (including Turkish Unicode chars!) by writing inside
 *   a unique temp subfolder `omniconvert_share/<id>/<fileName>` instead of prefixing the filename!
 * - Uses chunked writes for large files to prevent iOS OOM.
 * - Handles user-cancelled Share Sheet cleanly without throwing unhandled errors.
 */
export async function shareOrDownloadOutput(blob: Blob, fileName: string): Promise<void> {
  const parts = splitFileName(fileName);
  const cleanBase = sanitizeFileNameBase(parts.baseName, 'dosya');
  const cleanFileName = parts.extension ? `${cleanBase}.${parts.extension}` : cleanBase;

  if (isNativePlatform()) {
    const folder = `omniconvert_share/${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    const tempPath = `${folder}/${cleanFileName}`;
    try {
      const saved = await writeBlobToNativeCacheChunked(blob, tempPath);
      await Share.share({
        title: cleanFileName,
        url: saved.uri,
        dialogTitle: cleanFileName,
      });
    } catch (err) {
      // User dismissing iOS Share Sheet is normal — ignore cancellation cleanly
      const msg = err instanceof Error ? err.message.toLowerCase() : '';
      if (!msg.includes('cancel') && !msg.includes('dismiss')) {
        throw err;
      }
    } finally {
      // Zero residual temp files guarantee (and cleanupTempWorkspace also sweeps Cache/omniconvert_share)
      setTimeout(() => {
        void Filesystem.rmdir({
          path: folder,
          directory: Directory.Cache,
          recursive: true,
        }).catch(() => {});
      }, 45_000);
    }
    return;
  }

  // Browser / preview fallback download
  const url = URL.createObjectURL(blob);
  try {
    const a = document.createElement('a');
    a.href = url;
    a.download = cleanFileName;
    document.body.appendChild(a);
    a.click();
    a.remove();
  } finally {
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
}
