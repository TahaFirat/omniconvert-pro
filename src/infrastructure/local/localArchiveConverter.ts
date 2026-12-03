import { gunzipSync, gzipSync, unzipSync, zipSync } from 'fflate';
import { SECURITY_GUARDS } from '../../core/constants';
import { OmniError, ZipBombError } from '../../core/errors';
import { decodeHtmlAndXmlEntities } from '../../core/textUtils';

/**
 * Validates archive entries against zip-bomb attacks:
 * - Max entry count (2,000)
 * - Max total uncompressed bytes (256 MB)
 * - Max expansion ratio (100:1)
 */
export function guardAgainstZipBomb(
  compressedBytes: number,
  entries: Record<string, Uint8Array>,
): void {
  const keys = Object.keys(entries);
  if (keys.length > SECURITY_GUARDS.MAX_ARCHIVE_ENTRIES) {
    throw new ZipBombError(
      `Archive contains ${keys.length} entries (limit ${SECURITY_GUARDS.MAX_ARCHIVE_ENTRIES}).`,
    );
  }

  let totalUncompressed = 0;
  for (const key of keys) {
    if (key.includes('..') || key.startsWith('/') || key.startsWith('\\')) {
      throw new ZipBombError(`Unsafe archive entry path detected: ${key}`);
    }
    totalUncompressed += entries[key].byteLength;
    if (totalUncompressed > SECURITY_GUARDS.MAX_ARCHIVE_UNCOMPRESSED_BYTES) {
      throw new ZipBombError(
        `Archive exceeds maximum safe uncompressed size (${SECURITY_GUARDS.MAX_ARCHIVE_UNCOMPRESSED_BYTES} bytes).`,
      );
    }
  }

  const ratio = totalUncompressed / Math.max(1, compressedBytes);
  if (ratio > SECURITY_GUARDS.MAX_ZIP_EXPANSION_RATIO && totalUncompressed > 1_048_576) {
    throw new ZipBombError(
      `Potential zip-bomb rejected (compression ratio ${ratio.toFixed(1)}:1 > ${SECURITY_GUARDS.MAX_ZIP_EXPANSION_RATIO}:1).`,
    );
  }
}

/**
 * Detects whether a ZIP buffer contains encrypted entries (general-purpose bit 0 set).
 */
function isZipEncrypted(zipBytes: Uint8Array): boolean {
  let offset = 0;
  const scanLimit = Math.min(zipBytes.byteLength, 65_536);
  while (offset + 30 <= scanLimit) {
    if (
      zipBytes[offset] === 0x50 &&
      zipBytes[offset + 1] === 0x4b &&
      zipBytes[offset + 2] === 0x03 &&
      zipBytes[offset + 3] === 0x04
    ) {
      const gpFlag = zipBytes[offset + 6] | (zipBytes[offset + 7] << 8);
      if ((gpFlag & 0x0001) !== 0) return true;
      const compSize =
        (zipBytes[offset + 18] |
          (zipBytes[offset + 19] << 8) |
          (zipBytes[offset + 20] << 16) |
          (zipBytes[offset + 21] << 24)) >>> 0;
      const nameLen = zipBytes[offset + 26] | (zipBytes[offset + 27] << 8);
      const extraLen = zipBytes[offset + 28] | (zipBytes[offset + 29] << 8);
      const next = offset + 30 + nameLen + extraLen + compSize;
      if (next <= offset || next >= scanLimit) break;
      offset = next;
    } else {
      offset++;
    }
  }
  return false;
}

/**
 * Safe unzip helper with encryption detection + pre-filter + post-check zip-bomb enforcement.
 */
export function safeUnzip(zipBytes: Uint8Array): Record<string, Uint8Array> {
  if (isZipEncrypted(zipBytes)) {
    throw new OmniError(
      'ENCRYPTED_ZIP_UNSUPPORTED',
      'Şifreli ZIP arşivleri şu an cihaz içinde açılamıyor. Lütfen şifresiz bir arşiv kullanın.',
    );
  }

  let entryCount = 0;
  let runningTotal = 0;

  const unzipped = unzipSync(zipBytes, {
    filter: (file) => {
      entryCount++;
      if (entryCount > SECURITY_GUARDS.MAX_ARCHIVE_ENTRIES) {
        throw new ZipBombError(`Archive entry limit (${SECURITY_GUARDS.MAX_ARCHIVE_ENTRIES}) exceeded.`);
      }
      if (file.name.includes('..') || file.name.startsWith('/') || file.name.startsWith('\\')) {
        throw new ZipBombError(`Path traversal entry rejected: ${file.name}`);
      }
      runningTotal += file.originalSize;
      if (runningTotal > SECURITY_GUARDS.MAX_ARCHIVE_UNCOMPRESSED_BYTES) {
        throw new ZipBombError('Archive uncompressed size cap exceeded (zip-bomb guard).');
      }
      const ratio = runningTotal / Math.max(1, zipBytes.byteLength);
      if (ratio > SECURITY_GUARDS.MAX_ZIP_EXPANSION_RATIO && runningTotal > 1_048_576) {
        throw new ZipBombError(`Zip-bomb ratio guard triggered (${ratio.toFixed(1)}:1).`);
      }
      return !file.name.endsWith('/');
    },
  });

  guardAgainstZipBomb(zipBytes.byteLength, unzipped);
  return unzipped;
}

/**
 * Truncates a string safely so its UTF-8 encoding NEVER exceeds `maxBytes` (critical for 100-byte TAR headers!).
 */
function truncateUtf8Bytes(input: string, maxBytes: number): Uint8Array {
  const encoder = new TextEncoder();
  const full = encoder.encode(input);
  if (full.byteLength <= maxBytes) return full;

  let out = '';
  let used = 0;
  for (const ch of Array.from(input)) {
    const chBytes = encoder.encode(ch);
    if (used + chBytes.byteLength > maxBytes) break;
    out += ch;
    used += chBytes.byteLength;
  }
  return encoder.encode(out);
}

/**
 * Pure-TS POSIX USTAR TAR encoder (UTF-8 byte-length safe so Turkish filenames never corrupt headers!).
 */
export function createTarBytes(entries: Record<string, Uint8Array>): Uint8Array {
  const chunks: Uint8Array[] = [];
  const encoder = new TextEncoder();

  for (const [rawName, data] of Object.entries(entries)) {
    const cleanName = rawName.replace(/^\/+/, '');
    const nameBytes = truncateUtf8Bytes(cleanName, 99);
    const header = new Uint8Array(512);
    header.set(nameBytes, 0);
    header.set(encoder.encode('0000644\0'), 100);
    header.set(encoder.encode('0000000\0'), 108);
    header.set(encoder.encode('0000000\0'), 116);
    const sizeOctal = data.byteLength.toString(8).padStart(11, '0') + '\0';
    header.set(encoder.encode(sizeOctal), 124);
    const mtimeOctal = Math.floor(Date.now() / 1000).toString(8).padStart(11, '0') + '\0';
    header.set(encoder.encode(mtimeOctal), 136);
    header.fill(0x20, 148, 156);
    header[156] = 0x30;
    header.set(encoder.encode('ustar\0'), 257);
    header.set(encoder.encode('00'), 263);

    let checksum = 0;
    for (let i = 0; i < 512; i++) checksum += header[i];
    const chksumStr = checksum.toString(8).padStart(6, '0') + '\0 ';
    header.set(encoder.encode(chksumStr), 148);

    chunks.push(header);
    chunks.push(data);
    const pad = (512 - (data.byteLength % 512)) % 512;
    if (pad > 0) chunks.push(new Uint8Array(pad));
  }

  chunks.push(new Uint8Array(1024));

  const totalLen = chunks.reduce((s, c) => s + c.byteLength, 0);
  const out = new Uint8Array(totalLen);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return out;
}

/**
 * Pure-TS POSIX USTAR TAR parser with USTAR prefix reconstruction + zip-bomb & path traversal guards.
 */
export function parseTarBytes(tarBytes: Uint8Array): Record<string, Uint8Array> {
  const decoder = new TextDecoder();
  const entries: Record<string, Uint8Array> = {};
  let offset = 0;
  let totalSize = 0;

  while (offset + 512 <= tarBytes.byteLength) {
    const header = tarBytes.subarray(offset, offset + 512);
    if (header.every((b) => b === 0)) break;

    const namePart = decoder.decode(header.subarray(0, 100)).replace(/\0.*$/, '');
    const prefixPart = decoder.decode(header.subarray(345, 500)).replace(/\0.*$/, '');
    const fullName = prefixPart ? `${prefixPart}/${namePart}` : namePart;

    const sizeOctal = decoder.decode(header.subarray(124, 136)).replace(/\0.*$/, '').trim();
    const size = parseInt(sizeOctal, 8) || 0;
    const typeFlag = header[156];

    offset += 512;
    if (size > 0 && (typeFlag === 0x30 || typeFlag === 0)) {
      if (fullName.includes('..') || fullName.startsWith('/') || fullName.startsWith('\\')) {
        throw new ZipBombError(`Unsafe TAR entry rejected: ${fullName}`);
      }
      totalSize += size;
      if (totalSize > SECURITY_GUARDS.MAX_ARCHIVE_UNCOMPRESSED_BYTES) {
        throw new ZipBombError('TAR archive uncompressed size cap exceeded.');
      }
      entries[fullName] = tarBytes.slice(offset, offset + size);
    }
    const padded = Math.ceil(size / 512) * 512;
    offset += padded;
  }
  return entries;
}

/**
 * Resolves EPUB chapters in TRUE OPF <spine> reading order (falls back to natural numeric filename order).
 */
function resolveEpubChapterOrder(entries: Record<string, Uint8Array>): string[] {
  const decoder = new TextDecoder();
  const entryKeys = Object.keys(entries);

  try {
    let opfPath = '';
    if (entries['META-INF/container.xml']) {
      const containerXml = decoder.decode(entries['META-INF/container.xml']);
      const rootMatch = containerXml.match(/full-path\s*=\s*["']([^"']+)["']/i);
      if (rootMatch) opfPath = rootMatch[1];
    }
    if (!opfPath) {
      opfPath = entryKeys.find((k) => /\.opf$/i.test(k)) ?? '';
    }

    if (opfPath && entries[opfPath]) {
      const opfXml = decoder.decode(entries[opfPath]);
      const opfDir = opfPath.includes('/') ? opfPath.slice(0, opfPath.lastIndexOf('/') + 1) : '';

      const idToHref = new Map<string, string>();
      const itemRegex = /<item\b([^>]+)\/?>/gi;
      let m: RegExpExecArray | null;
      while ((m = itemRegex.exec(opfXml)) !== null) {
        const attrs = m[1];
        const idM = attrs.match(/\bid\s*=\s*["']([^"']+)["']/i);
        const hrefM = attrs.match(/\bhref\s*=\s*["']([^"']+)["']/i);
        if (idM && hrefM) {
          const decodedHref = decodeURIComponent(hrefM[1].split('#')[0]);
          idToHref.set(idM[1], opfDir + decodedHref);
        }
      }

      const ordered: string[] = [];
      const itemrefRegex = /<itemref\b[^>]*\bidref\s*=\s*["']([^"']+)["'][^>]*\/?>/gi;
      while ((m = itemrefRegex.exec(opfXml)) !== null) {
        const target = idToHref.get(m[1]);
        if (target && entries[target]) {
          ordered.push(target);
        }
      }
      if (ordered.length > 0) return ordered;
    }
  } catch {
    // Fall back to natural numeric sort below
  }

  return entryKeys
    .filter((k) => /\.(x?html?|htm)$/i.test(k))
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' }));
}

function escapeHtmlBasic(str: string): string {
  return str
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');
}

/**
 * Bundles multiple completed outputs into a single ZIP file locally (handles duplicate names cleanly).
 */
export async function bundleFilesAsZip(
  files: Array<{ name: string; blob: Blob }>,
): Promise<Blob> {
  const map: Record<string, Uint8Array> = {};
  const seen = new Map<string, number>();
  for (const f of files) {
    let safeName = f.name.replace(/[\\/:*?"<>|]/g, '_').trim() || 'dosya';
    const count = seen.get(safeName) ?? 0;
    seen.set(safeName, count + 1);
    if (count > 0) {
      const dot = safeName.lastIndexOf('.');
      safeName = dot > 0 ? `${safeName.slice(0, dot)}_${count + 1}${safeName.slice(dot)}` : `${safeName}_${count + 1}`;
    }
    map[safeName] = new Uint8Array(await f.blob.arrayBuffer());
  }
  const zipped = zipSync(map, { level: 6 });
  const copy = new Uint8Array(zipped.byteLength);
  copy.set(zipped);
  return new Blob([copy], { type: 'application/zip' });
}

export async function convertArchiveLocally(
  inputBlob: Blob,
  fileName: string,
  sourceFormat: string,
  targetFormat: string,
): Promise<{ blob: Blob; mime: string; previewText?: string }> {
  const inputBytes = new Uint8Array(await inputBlob.arrayBuffer());

  // Single non-archive file -> ZIP or GZ
  if (!['zip', 'tar', 'gz', 'tgz', 'epub', 'cbz'].includes(sourceFormat)) {
    if (targetFormat === 'zip') {
      const zipped = zipSync({ [fileName]: inputBytes }, { level: 6 });
      const copy = new Uint8Array(zipped.byteLength);
      copy.set(zipped);
      return { blob: new Blob([copy], { type: 'application/zip' }), mime: 'application/zip' };
    }
    if (targetFormat === 'gz') {
      const gz = gzipSync(inputBytes, { level: 6 });
      const copy = new Uint8Array(gz.byteLength);
      copy.set(gz);
      return { blob: new Blob([copy], { type: 'application/gzip' }), mime: 'application/gzip' };
    }
  }

  // EPUB -> Plain Text or HTML (OPF <spine> reading order + full HTML entity decoding!)
  if (sourceFormat === 'epub' && (targetFormat === 'txt' || targetFormat === 'html')) {
    const entries = safeUnzip(inputBytes);
    const decoder = new TextDecoder();
    const htmlKeys = resolveEpubChapterOrder(entries);
    const chunks = htmlKeys.map((k) => {
      const html = decoder.decode(entries[k]);
      const stripped = html
        .replace(/<style[\s\S]*?<\/style>/gi, '')
        .replace(/<script[\s\S]*?<\/script>/gi, '')
        .replace(/<br\s*\/?>/gi, '\n')
        .replace(/<\/(p|div|h[1-6]|li)>/gi, '\n')
        .replace(/<[^>]+>/g, ' ');
      return decodeHtmlAndXmlEntities(stripped)
        .replace(/[ \t]+/g, ' ')
        .replace(/\n{3,}/g, '\n\n')
        .trim();
    });
    const text = chunks.filter(Boolean).join('\n\n');
    if (targetFormat === 'html') {
      const body = chunks
        .filter(Boolean)
        .map((p) => `<p>${escapeHtmlBasic(p).replace(/\n/g, '<br>')}</p>`)
        .join('\n');
      const htmlDoc = `<!doctype html><html><head><meta charset="utf-8"><style>body{font-family:-apple-system,sans-serif;max-width:740px;margin:2rem auto;padding:0 1rem;line-height:1.6}</style></head><body>${body}</body></html>`;
      return {
        blob: new Blob([htmlDoc], { type: 'text/html;charset=utf-8' }),
        mime: 'text/html',
        previewText: htmlDoc,
      };
    }
    return {
      blob: new Blob([text], { type: 'text/plain;charset=utf-8' }),
      mime: 'text/plain',
      previewText: text,
    };
  }

  // CBZ -> ZIP
  if (sourceFormat === 'cbz' && targetFormat === 'zip') {
    safeUnzip(inputBytes);
    const copy = new Uint8Array(inputBytes.byteLength);
    copy.set(inputBytes);
    return { blob: new Blob([copy], { type: 'application/zip' }), mime: 'application/zip' };
  }

  // Extract entries from source archive
  let entries: Record<string, Uint8Array>;
  if (sourceFormat === 'zip') {
    entries = safeUnzip(inputBytes);
  } else if (sourceFormat === 'tar') {
    entries = parseTarBytes(inputBytes);
  } else if (sourceFormat === 'tgz') {
    const gunzipped = gunzipSync(inputBytes);
    if (gunzipped.byteLength > SECURITY_GUARDS.MAX_ARCHIVE_UNCOMPRESSED_BYTES) {
      throw new ZipBombError('GZIP stream uncompressed size cap exceeded.');
    }
    entries = parseTarBytes(gunzipped);
  } else if (sourceFormat === 'gz') {
    const gunzipped = gunzipSync(inputBytes);
    if (gunzipped.byteLength > SECURITY_GUARDS.MAX_ARCHIVE_UNCOMPRESSED_BYTES) {
      throw new ZipBombError('GZIP stream uncompressed size cap exceeded.');
    }
    if (targetFormat === 'txt') {
      const text = new TextDecoder().decode(gunzipped);
      return {
        blob: new Blob([text], { type: 'text/plain;charset=utf-8' }),
        mime: 'text/plain',
        previewText: text,
      };
    }
    const innerName = fileName.replace(/\.gz$/i, '') || 'extracted.bin';
    entries = { [innerName]: gunzipped };
  } else {
    throw new OmniError('ARCHIVE_UNSUPPORTED', `Unsupported local archive source: ${sourceFormat}`);
  }

  // Re-pack into target archive format
  if (targetFormat === 'zip') {
    const zipped = zipSync(entries, { level: 6 });
    const copy = new Uint8Array(zipped.byteLength);
    copy.set(zipped);
    return { blob: new Blob([copy], { type: 'application/zip' }), mime: 'application/zip' };
  }
  if (targetFormat === 'tar') {
    const tar = createTarBytes(entries);
    const copy = new Uint8Array(tar.byteLength);
    copy.set(tar);
    return { blob: new Blob([copy], { type: 'application/x-tar' }), mime: 'application/x-tar' };
  }
  if (targetFormat === 'tgz' || targetFormat === 'gz') {
    const tar = createTarBytes(entries);
    const gz = gzipSync(tar, { level: 6 });
    const copy = new Uint8Array(gz.byteLength);
    copy.set(gz);
    return { blob: new Blob([copy], { type: 'application/gzip' }), mime: 'application/gzip' };
  }

  throw new OmniError('ARCHIVE_UNSUPPORTED', `Unsupported local archive target: ${targetFormat}`);
}
