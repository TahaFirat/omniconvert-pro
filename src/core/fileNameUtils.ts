/**
 * Safe cross-platform (iOS / macOS / Windows) file name parser & sanitizer.
 * Always preserves the real file extension and prevents double extensions or illegal path characters.
 */

export function splitFileName(fileName: string): { baseName: string; extension: string } {
  const trimmed = fileName.trim();
  const lastDot = trimmed.lastIndexOf('.');
  if (lastDot <= 0 || lastDot === trimmed.length - 1) {
    return { baseName: trimmed || 'dosya', extension: '' };
  }
  const ext = trimmed.slice(lastDot + 1).toLowerCase();
  if (!/^[a-z0-9]{1,8}$/.test(ext)) {
    return { baseName: trimmed || 'dosya', extension: '' };
  }
  return {
    baseName: trimmed.slice(0, lastDot) || 'dosya',
    extension: ext,
  };
}

export function sanitizeFileNameBase(rawInput: string, fallback = 'dosya'): string {
  const cleaned = rawInput
    .replace(/[\u0000-\u001F\u007F]/g, '')
    .replace(/[\\/:*?"<>|]/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^\.+|\.+$/g, '')
    .slice(0, 110)
    .trim();
  return cleaned || fallback;
}

/**
 * Builds a clean renamed file name preserving `extension` (strips duplicate trailing `.ext` if user typed it).
 */
export function buildRenamedFileName(rawUserInput: string, extension: string, fallbackBase = 'dosya'): string {
  const cleanExt = extension.replace(/^\.+/, '').toLowerCase().trim();
  let candidate = rawUserInput.trim();
  if (cleanExt) {
    const extSuffix = `.${cleanExt}`;
    if (candidate.toLowerCase().endsWith(extSuffix)) {
      candidate = candidate.slice(0, -extSuffix.length);
    }
  }
  const safeBase = sanitizeFileNameBase(candidate, fallbackBase);
  return cleanExt ? `${safeBase}.${cleanExt}` : safeBase;
}
