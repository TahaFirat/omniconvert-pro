import { degrees, PDFDocument, rgb, StandardFonts, type PDFFont } from 'pdf-lib';
import fontkit from '@pdf-lib/fontkit';
import pdfWorkerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';

export type PdfFontFamilyKey = 'sans' | 'serif' | 'mono';
export type PdfTextAlign = 'left' | 'center' | 'right';

export interface PdfDetectedTextBlock {
  id: string;
  pageIndex: number; // 0-based
  text: string;
  /** Top-left visual coordinates at scale = 1.0 (matching CropBox + Page Rotation) */
  x: number;
  y: number;
  width: number;
  height: number;
  /** Distance from top `y` down to text baseline in scale=1.0 points */
  baselineOffset: number;
  fontSize: number;
  fontFamily: PdfFontFamilyKey;
  bold: boolean;
  italic: boolean;
  /** Auto-sampled ink color from rendered canvas pixels (#RRGGBB) */
  textColor: string;
  /** Auto-sampled page background color around the bounding box (#RRGGBB) */
  bgColor: string;
}

export interface PdfTextPatchOp {
  id: string;
  pageIndex: number;
  kind: 'replace' | 'add' | 'whiteout';
  /** Top-left visual coordinates at scale = 1.0 (matching CropBox + Page Rotation) */
  x: number;
  y: number;
  width: number;
  height: number;
  baselineOffset: number;
  originalText?: string;
  text: string;
  fontFamily: PdfFontFamilyKey;
  bold: boolean;
  italic: boolean;
  fontSize: number;
  textColor: string;
  bgColor: string; // '#RRGGBB' or 'transparent'
  align: PdfTextAlign;
  /** Automatically scales font down slightly if replacement text is wider than the original cell */
  autoFit?: boolean;
  sourceBlockId?: string;
}

export interface PdfEditorPageData {
  pageIndex: number;
  pageNumber: number; // 1-based
  pageCount: number;
  /** Visual dimensions in PDF points at scale = 1.0 (accounting for rotation & CropBox) */
  widthPt: number;
  heightPt: number;
  rotation: number;
  renderScale: number;
  imageDataUrl: string;
  blocks: PdfDetectedTextBlock[];
}

export interface PdfSearchMatch {
  pageIndex: number;
  blockId: string;
  block: PdfDetectedTextBlock;
  matchIndex: number;
  matchLength: number;
}

let pdfjsConfigured = false;
async function getPdfJs() {
  const pdfjs = await import('pdfjs-dist');
  if (!pdfjsConfigured) {
    pdfjs.GlobalWorkerOptions.workerSrc = pdfWorkerUrl;
    pdfjsConfigured = true;
  }
  return pdfjs;
}

// ============================================================================
// Offline Bundled Unicode TTF Font Loader (SIL OFL 1.1 Noto Fonts — Full Turkish)
// ============================================================================
type FontAssetKey = 'sans-regular' | 'sans-bold' | 'sans-italic' | 'serif-regular' | 'mono-regular';

const FONT_FILE_MAP: Record<FontAssetKey, string> = {
  'sans-regular': 'OmniSans-Regular.ttf',
  'sans-bold': 'OmniSans-Bold.ttf',
  'sans-italic': 'OmniSans-Italic.ttf',
  'serif-regular': 'OmniSerif-Regular.ttf',
  'mono-regular': 'OmniMono-Regular.ttf',
};

const fontBytesCache = new Map<FontAssetKey, Uint8Array>();

function resolveFontAssetKey(family: PdfFontFamilyKey, bold: boolean, italic: boolean): FontAssetKey {
  if (family === 'serif') return 'serif-regular';
  if (family === 'mono') return 'mono-regular';
  if (bold) return 'sans-bold';
  if (italic) return 'sans-italic';
  return 'sans-regular';
}

export async function loadBundledFontBytes(key: FontAssetKey): Promise<Uint8Array | null> {
  const cached = fontBytesCache.get(key);
  if (cached) return cached;

  const fileName = FONT_FILE_MAP[key];

  // 1. Browser / Capacitor WKWebView relative fetch (`./fonts/...` works with Vite `base: './'`)
  if (typeof fetch === 'function' && typeof window !== 'undefined' && window.location?.protocol !== 'about:') {
    const candidates = [`./fonts/${fileName}`, `/fonts/${fileName}`];
    for (const url of candidates) {
      try {
        const res = await fetch(url);
        if (res.ok) {
          const buf = await res.arrayBuffer();
          if (buf.byteLength > 10_000) {
            const bytes = new Uint8Array(buf);
            fontBytesCache.set(key, bytes);
            return bytes;
          }
        }
      } catch {
        // Try next candidate
      }
    }
  }

  // 2. Node / Vitest test environment fallback (read directly from public/fonts)
  try {
    const fs = await import(/* @vite-ignore */ 'node:fs/promises');
    const path = await import(/* @vite-ignore */ 'node:path');
    const fullPath = path.resolve(process.cwd(), 'public', 'fonts', fileName);
    const data = await fs.readFile(fullPath);
    const bytes = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    fontBytesCache.set(key, bytes);
    return bytes;
  } catch {
    return null;
  }
}

export function hexToRgbColor(hex: string) {
  const clean = hex.replace('#', '').trim();
  const full = clean.length === 3
    ? clean.split('').map((c) => c + c).join('')
    : clean.padEnd(6, '0').slice(0, 6);
  const num = parseInt(full, 16);
  if (Number.isNaN(num)) return rgb(0, 0, 0);
  const r = ((num >> 16) & 255) / 255;
  const g = ((num >> 8) & 255) / 255;
  const b = (num & 255) / 255;
  return rgb(r, g, b);
}

function rgbTupleToHex(r: number, g: number, b: number): string {
  const toHex = (n: number) => Math.max(0, Math.min(255, Math.round(n))).toString(16).padStart(2, '0');
  return `#${toHex(r)}${toHex(g)}${toHex(b)}`;
}

function luminance(r: number, g: number, b: number): number {
  return 0.299 * r + 0.587 * g + 0.114 * b;
}

function colorDist(a: [number, number, number], b: [number, number, number]): number {
  return Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
}

function medianColor(samples: Array<[number, number, number]>, fallback: [number, number, number]): [number, number, number] {
  if (samples.length === 0) return fallback;
  const rs = samples.map((s) => s[0]).sort((a, b) => a - b);
  const gs = samples.map((s) => s[1]).sort((a, b) => a - b);
  const bs = samples.map((s) => s[2]).sort((a, b) => a - b);
  const mid = Math.floor(samples.length / 2);
  return [rs[mid], gs[mid], bs[mid]];
}

/**
 * Samples the rendered PDF canvas perimeter around a text block to detect the true background color
 * (cream, tinted table headers, dark banners, white paper) and samples inner high-contrast pixels
 * to detect the true foreground ink color.
 */
function sampleBlockColorsFromCanvas(
  ctx: CanvasRenderingContext2D,
  canvasW: number,
  canvasH: number,
  xPt: number,
  yPt: number,
  wPt: number,
  hPt: number,
  scale: number,
): { bgColor: string; textColor: string } {
  try {
    const px = Math.floor(xPt * scale);
    const py = Math.floor(yPt * scale);
    const pw = Math.max(4, Math.ceil(wPt * scale));
    const ph = Math.max(4, Math.ceil(hPt * scale));
    const ring = Math.max(2, Math.round(scale * 2.5));

    const rx0 = Math.max(0, px - ring);
    const ry0 = Math.max(0, py - ring);
    const rx1 = Math.min(canvasW - 1, px + pw + ring);
    const ry1 = Math.min(canvasH - 1, py + ph + ring);
    const rw = rx1 - rx0 + 1;
    const rh = ry1 - ry0 + 1;
    if (rw <= 2 || rh <= 2) return { bgColor: '#FFFFFF', textColor: '#111111' };

    const imgData = ctx.getImageData(rx0, ry0, rw, rh).data;
    const getPixel = (lx: number, ly: number): [number, number, number] => {
      const idx = (ly * rw + lx) * 4;
      return [imgData[idx], imgData[idx + 1], imgData[idx + 2]];
    };

    // 1. Sample perimeter pixels (top & bottom edges, left & right edges)
    const borderSamples: Array<[number, number, number]> = [];
    const stepX = Math.max(1, Math.floor(rw / 24));
    const stepY = Math.max(1, Math.floor(rh / 12));
    for (let x = 0; x < rw; x += stepX) {
      borderSamples.push(getPixel(x, 0));
      borderSamples.push(getPixel(x, rh - 1));
    }
    for (let y = 1; y < rh - 1; y += stepY) {
      borderSamples.push(getPixel(0, y));
      borderSamples.push(getPixel(rw - 1, y));
    }

    // Use median of upper 65% most frequent brightness cluster (or pure median) so neighbor glyphs don't skew bg
    const bgRgb = medianColor(borderSamples, [255, 255, 255]);
    // Snap near-pure-white (> 248) cleanly to #FFFFFF to keep output crisp
    const cleanBg: [number, number, number] =
      bgRgb[0] >= 248 && bgRgb[1] >= 248 && bgRgb[2] >= 248 ? [255, 255, 255] : bgRgb;

    // 2. Sample inner ink pixels with strongest contrast against detected background
    const innerCandidates: Array<{ rgb: [number, number, number]; dist: number }> = [];
    const ix0 = Math.min(rw - 1, Math.max(0, px - rx0));
    const iy0 = Math.min(rh - 1, Math.max(0, py - ry0));
    const ix1 = Math.min(rw - 1, ix0 + pw);
    const iy1 = Math.min(rh - 1, iy0 + ph);
    const iStepX = Math.max(1, Math.floor((ix1 - ix0) / 36));
    const iStepY = Math.max(1, Math.floor((iy1 - iy0) / 16));

    for (let y = iy0; y <= iy1; y += iStepY) {
      for (let x = ix0; x <= ix1; x += iStepX) {
        const p = getPixel(x, y);
        const d = colorDist(p, cleanBg);
        if (d > 48) {
          innerCandidates.push({ rgb: p, dist: d });
        }
      }
    }

    let textRgb: [number, number, number] = luminance(...cleanBg) < 120 ? [255, 255, 255] : [17, 17, 17];
    if (innerCandidates.length >= 3) {
      innerCandidates.sort((a, b) => b.dist - a.dist);
      // Take top 35% highest-contrast core glyph pixels (avoiding anti-aliased edge gray pixels)
      const core = innerCandidates.slice(0, Math.max(3, Math.ceil(innerCandidates.length * 0.35))).map((c) => c.rgb);
      textRgb = medianColor(core, textRgb);
    }

    return {
      bgColor: rgbTupleToHex(...cleanBg),
      textColor: rgbTupleToHex(...textRgb),
    };
  } catch {
    return { bgColor: '#FFFFFF', textColor: '#111111' };
  }
}

function guessFontStyle(fontName: string, styleFamily?: string): {
  fontFamily: PdfFontFamilyKey;
  bold: boolean;
  italic: boolean;
} {
  const combined = `${fontName} ${styleFamily ?? ''}`.toLowerCase();
  const bold = /bold|black|heavy|semibold|demi|medi|-b\b|_b\b/.test(combined);
  const italic = /italic|oblique|slant|-i\b/.test(combined);
  let fontFamily: PdfFontFamilyKey = 'sans';
  if (/mono|courier|consola|menlo|code/.test(combined)) {
    fontFamily = 'mono';
  } else if (/serif|times|georgia|garamond|cambria|caladea|palatino|mincho/.test(combined) && !/sans/.test(combined)) {
    fontFamily = 'serif';
  }
  return { fontFamily, bold, italic };
}

interface RawPositionedItem {
  str: string;
  x: number;
  baselineY: number;
  top: number;
  width: number;
  height: number;
  fontSize: number;
  fontFamily: PdfFontFamilyKey;
  bold: boolean;
  italic: boolean;
}

/**
 * Groups fragmented PDF.js text items into coherent editable lines/phrases while preserving
 * separate table columns as independent clickable blocks.
 */
function groupTextItemsIntoBlocks(
  rawItems: RawPositionedItem[],
  pageIndex: number,
  ctx: CanvasRenderingContext2D | null,
  canvasW: number,
  canvasH: number,
  renderScale: number,
): PdfDetectedTextBlock[] {
  if (rawItems.length === 0) return [];

  // Sort top-to-bottom, then left-to-right within same baseline tolerance
  const sorted = [...rawItems].sort((a, b) => {
    const tol = Math.max(2.5, Math.min(a.fontSize, b.fontSize) * 0.35);
    if (Math.abs(a.baselineY - b.baselineY) <= tol) {
      return a.x - b.x;
    }
    return a.baselineY - b.baselineY;
  });

  const groups: RawPositionedItem[][] = [];
  for (const item of sorted) {
    const lastGroup = groups[groups.length - 1];
    if (!lastGroup) {
      groups.push([item]);
      continue;
    }
    const prev = lastGroup[lastGroup.length - 1];
    const baselineTol = Math.max(2.5, Math.min(prev.fontSize, item.fontSize) * 0.35);
    const sameLine = Math.abs(prev.baselineY - item.baselineY) <= baselineTol;
    const prevRight = prev.x + prev.width;
    const gap = item.x - prevRight;
    const similarSize = Math.abs(prev.fontSize - item.fontSize) <= Math.max(2.2, prev.fontSize * 0.25);
    // Keep wide column gaps (> 1.45 * fontSize) as separate editable blocks (crucial for tables & forms!)
    const maxJoinGap = Math.max(10, prev.fontSize * 1.45);

    if (sameLine && similarSize && gap >= -prev.fontSize * 0.6 && gap <= maxJoinGap) {
      lastGroup.push(item);
    } else {
      groups.push([item]);
    }
  }

  const blocks: PdfDetectedTextBlock[] = [];
  let seq = 0;

  for (const grp of groups) {
    let combined = '';
    for (let i = 0; i < grp.length; i++) {
      const cur = grp[i];
      if (i > 0) {
        const prev = grp[i - 1];
        const gap = cur.x - (prev.x + prev.width);
        const needsSpace =
          gap > Math.max(1.2, prev.fontSize * 0.16) &&
          !combined.endsWith(' ') &&
          !cur.str.startsWith(' ');
        if (needsSpace) combined += ' ';
      }
      combined += cur.str;
    }

    const cleaned = combined.replace(/\s+/g, ' ').trim();
    if (!cleaned) continue;

    const minX = Math.min(...grp.map((g) => g.x));
    const minTop = Math.min(...grp.map((g) => g.top));
    const maxRight = Math.max(...grp.map((g) => g.x + g.width));
    const maxBottom = Math.max(...grp.map((g) => g.top + g.height));
    const avgBaseline = grp.reduce((s, g) => s + g.baselineY, 0) / grp.length;
    const avgFontSize = grp.reduce((s, g) => s + g.fontSize, 0) / grp.length;

    const w = Math.max(8, maxRight - minX);
    const h = Math.max(avgFontSize * 1.12, maxBottom - minTop);
    const baselineOffset = Math.max(avgFontSize * 0.65, Math.min(h, avgBaseline - minTop));

    // Pick dominant font attributes from longest text span in the line
    const dominant = [...grp].sort((a, b) => b.str.length - a.str.length)[0];

    const sampled = ctx
      ? sampleBlockColorsFromCanvas(ctx, canvasW, canvasH, minX, minTop, w, h, renderScale)
      : { bgColor: '#FFFFFF', textColor: '#111111' };

    seq += 1;
    blocks.push({
      id: `p${pageIndex}_b${seq}`,
      pageIndex,
      text: cleaned,
      x: minX,
      y: minTop,
      width: w,
      height: h,
      baselineOffset,
      fontSize: Math.round(avgFontSize * 10) / 10,
      fontFamily: dominant.fontFamily,
      bold: dominant.bold,
      italic: dominant.italic,
      textColor: sampled.textColor,
      bgColor: sampled.bgColor,
    });
  }

  return blocks;
}

/**
 * Extracts text blocks for a single PDF.js page (optionally sampling colors from a rendered canvas).
 */
async function extractBlocksForPdfJsPage(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  pdfjs: any,
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  page: any,
  pageIndex: number,
  ctx: CanvasRenderingContext2D | null,
  canvasW: number,
  canvasH: number,
  renderScale: number,
): Promise<PdfDetectedTextBlock[]> {
  const viewport1 = page.getViewport({ scale: 1.0 });
  const textContent = await page.getTextContent();
  const styles = (textContent.styles ?? {}) as Record<string, { fontFamily?: string }>;

  const rawItems: RawPositionedItem[] = [];
  for (const item of textContent.items) {
    if (!('str' in item) || !item.str || !item.str.trim()) continue;
    const tx = pdfjs.Util.transform(viewport1.transform, item.transform);
    const fontSize = Math.max(5, Math.hypot(tx[2], tx[3]) || Math.abs(item.height) || 12);
    const x = tx[4];
    const baselineY = tx[5];
    const ascent = fontSize * 0.86;
    const descent = fontSize * 0.24;
    const width = Math.max(item.width > 0 ? item.width : fontSize * item.str.length * 0.5, 2);
    const styleInfo = styles[item.fontName];
    let realFontName = item.fontName || '';
    let fontObjBold = false;
    let fontObjItalic = false;
    try {
      const fontObj = page.commonObjs?.has?.(item.fontName) ? page.commonObjs.get(item.fontName) : null;
      if (fontObj) {
        if (fontObj.name) realFontName = `${realFontName} ${String(fontObj.name)}`;
        if (fontObj.fallbackName) realFontName = `${realFontName} ${String(fontObj.fallbackName)}`;
        if (fontObj.bold || fontObj.black) fontObjBold = true;
        if (fontObj.italic) fontObjItalic = true;
      }
    } catch {
      // Optional internal PDF.js font lookup
    }
    const guessed = guessFontStyle(realFontName, styleInfo?.fontFamily);
    const fontFamily = guessed.fontFamily;
    const bold = fontObjBold || guessed.bold;
    const italic = fontObjItalic || guessed.italic;

    rawItems.push({
      str: item.str,
      x,
      baselineY,
      top: baselineY - ascent,
      width,
      height: ascent + descent,
      fontSize,
      fontFamily,
      bold,
      italic,
    });
  }

  return groupTextItemsIntoBlocks(rawItems, pageIndex, ctx, canvasW, canvasH, renderScale);
}

/**
 * Stateful on-device PDF Editor Document Session:
 * Keeps a single parsed PDF.js document open across page navigation & search without re-parsing
 * raw bytes on every tap, and disposes cleanly on unmount.
 */
export class PdfEditorSession {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private pdfjs: any = null;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private loadingTask: any = null;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private pdfDoc: any = null;
  private pageCache = new Map<number, PdfEditorPageData>();
  private textIndexCache = new Map<number, PdfDetectedTextBlock[]>();
  public readonly sourceBytes: Uint8Array;
  public pageCount = 0;

  private constructor(bytes: Uint8Array) {
    this.sourceBytes = bytes;
  }

  static async open(blob: Blob): Promise<PdfEditorSession> {
    const raw = new Uint8Array(await blob.arrayBuffer());
    const session = new PdfEditorSession(raw);
    session.pdfjs = await getPdfJs();
    // Pass a copy so PDF.js worker transfer doesn't detach session.sourceBytes!
    // Enable fontExtraProperties so PDF.js exposes true PostScript BaseFont names (Bold/Italic/Serif/Mono)!
    const workerCopy = new Uint8Array(raw.byteLength);
    workerCopy.set(raw);
    session.loadingTask = session.pdfjs.getDocument({ data: workerCopy, fontExtraProperties: true });
    session.pdfDoc = await session.loadingTask.promise;
    session.pageCount = session.pdfDoc.numPages;
    return session;
  }

  async loadPage(pageIndex: number, renderScale = 2.0): Promise<PdfEditorPageData> {
    const safeIndex = Math.max(0, Math.min(this.pageCount - 1, pageIndex));
    const cached = this.pageCache.get(safeIndex);
    if (cached && Math.abs(cached.renderScale - renderScale) < 0.05) {
      return cached;
    }

    const page = await this.pdfDoc.getPage(safeIndex + 1);
    const viewport1 = page.getViewport({ scale: 1.0 });
    const renderViewport = page.getViewport({ scale: renderScale });

    let imageDataUrl = '';
    let ctx: CanvasRenderingContext2D | null = null;
    let cw = Math.max(1, Math.floor(renderViewport.width));
    let ch = Math.max(1, Math.floor(renderViewport.height));

    if (typeof document !== 'undefined') {
      const canvas = document.createElement('canvas');
      canvas.width = cw;
      canvas.height = ch;
      ctx = canvas.getContext('2d', { willReadFrequently: true });
      if (ctx) {
        ctx.fillStyle = '#FFFFFF';
        ctx.fillRect(0, 0, cw, ch);
        await page.render({
          canvasContext: ctx,
          canvas,
          viewport: renderViewport,
        }).promise;
        imageDataUrl = canvas.toDataURL('image/png');
      }
    }

    const blocks = await extractBlocksForPdfJsPage(
      this.pdfjs,
      page,
      safeIndex,
      ctx,
      cw,
      ch,
      renderScale,
    );
    this.textIndexCache.set(safeIndex, blocks);

    const data: PdfEditorPageData = {
      pageIndex: safeIndex,
      pageNumber: safeIndex + 1,
      pageCount: this.pageCount,
      widthPt: viewport1.width,
      heightPt: viewport1.height,
      rotation: viewport1.rotation ?? 0,
      renderScale,
      imageDataUrl,
      blocks,
    };
    this.pageCache.set(safeIndex, data);
    return data;
  }

  /**
   * Searches text across ALL pages of the PDF (using cached rendered blocks when available,
   * or lightweight text-only extraction for unvisited pages).
   */
  async searchAllPages(query: string, matchCase = false): Promise<PdfSearchMatch[]> {
    const q = query.trim();
    if (!q) return [];
    const needle = matchCase ? q : q.toLocaleLowerCase('tr-TR');
    const results: PdfSearchMatch[] = [];

    for (let i = 0; i < this.pageCount; i++) {
      let blocks = this.textIndexCache.get(i);
      if (!blocks) {
        const page = await this.pdfDoc.getPage(i + 1);
        await page.getOperatorList().catch(() => {});
        blocks = await extractBlocksForPdfJsPage(this.pdfjs, page, i, null, 0, 0, 1);
        this.textIndexCache.set(i, blocks);
      }
      for (const block of blocks) {
        const haystack = matchCase ? block.text : block.text.toLocaleLowerCase('tr-TR');
        const idx = haystack.indexOf(needle);
        if (idx >= 0) {
          results.push({
            pageIndex: i,
            blockId: block.id,
            block,
            matchIndex: idx,
            matchLength: q.length,
          });
        }
      }
    }
    return results;
  }

  /**
   * Maps scale=1.0 visual viewport point (x, y) to exact PDF user-space point for `pdf-lib`.
   */
  async getViewport1ForPage(pageIndex: number) {
    const page = await this.pdfDoc.getPage(pageIndex + 1);
    return page.getViewport({ scale: 1.0 });
  }

  async destroy(): Promise<void> {
    this.pageCache.clear();
    this.textIndexCache.clear();
    if (this.loadingTask) {
      await this.loadingTask.destroy().catch(() => {});
      this.loadingTask = null;
    }
    this.pdfDoc = null;
  }
}

// Clean ZapfDingbats Unicode mapping for common checkmarks/symbols missing from Latin TTF fonts (prevents □ tofu!)
const ZAPF_DINGBATS_MAP: Record<string, string> = {
  '✓': '\u2713',
  '✔': '\u2714',
  '✅': '\u2714',
  '☑': '\u2714',
  '✗': '\u2717',
  '✘': '\u2718',
  '✕': '\u2715',
  '✖': '\u2716',
  '★': '\u2605',
  '☆': '\u2729',
  '•': '\u25CF',
  '●': '\u25CF',
  '■': '\u25A0',
  '→': '\u2192',
};

const TEXT_SYMBOL_FALLBACK: Record<string, string> = {
  '←': '<-',
  '↑': '^',
  '↓': 'v',
  '↔': '<->',
  '⇒': '=>',
  '≤': '<=',
  '≥': '>=',
  '≠': '!=',
  '×': 'x',
  '…': '...',
  '—': '-',
  '–': '-',
  '“': '"',
  '”': '"',
  '‘': "'",
  '’': "'",
};

function buildFontGlyphSupportChecker(font: PDFFont): (ch: string) => boolean {
  let supportedSet: Set<number> | null = null;
  try {
    const charset = font.getCharacterSet();
    if (Array.isArray(charset) && charset.length > 0) {
      supportedSet = new Set(charset);
    }
  } catch {
    supportedSet = null;
  }
  return (ch: string) => {
    const cp = ch.codePointAt(0);
    if (cp === undefined) return true;
    if (supportedSet) return supportedSet.has(cp);
    try {
      font.encodeText(ch);
      return true;
    } catch {
      return false;
    }
  };
}

interface TextSegment {
  text: string;
  useZapf: boolean;
}

function splitIntoRenderableSegments(line: string, isSupported: (ch: string) => boolean): TextSegment[] {
  const segments: TextSegment[] = [];
  const pushSeg = (text: string, useZapf: boolean) => {
    if (!text) return;
    const prev = segments[segments.length - 1];
    if (prev && prev.useZapf === useZapf) {
      prev.text += text;
    } else {
      segments.push({ text, useZapf });
    }
  };

  for (const ch of Array.from(line)) {
    if (isSupported(ch)) {
      pushSeg(ch, false);
    } else if (ZAPF_DINGBATS_MAP[ch]) {
      pushSeg(ZAPF_DINGBATS_MAP[ch], true);
    } else if (TEXT_SYMBOL_FALLBACK[ch]) {
      const mapped = TEXT_SYMBOL_FALLBACK[ch];
      const safe = Array.from(mapped).filter((c) => isSupported(c)).join('');
      if (safe) pushSeg(safe, false);
    }
    // Unsupported arbitrary emoji skipped cleanly instead of rendering a □ tofu box
  }
  return segments;
}

/**
 * Compiles all declarative text edits (replace, add, whiteout) into a crisp, tiny,
 * 100% Turkish Unicode-safe vector PDF using `pdf-lib` + `@pdf-lib/fontkit` with font subsetting.
 * Accurately maps visual coordinates (CropBox + Page Rotation) back to PDF user space.
 */
export async function applyPdfTextEditsLocally(
  sourceBytesOrBlob: Blob | Uint8Array,
  ops: PdfTextPatchOp[],
  options?: { stripMetadata?: boolean },
): Promise<{ blob: Blob; mime: string; editCount: number }> {
  const srcBytes =
    sourceBytesOrBlob instanceof Uint8Array
      ? sourceBytesOrBlob
      : new Uint8Array(await sourceBytesOrBlob.arrayBuffer());

  if (ops.length === 0) {
    const copy = new Uint8Array(srcBytes.byteLength);
    copy.set(srcBytes);
    return { blob: new Blob([copy], { type: 'application/pdf' }), mime: 'application/pdf', editCount: 0 };
  }

  // Open PDF.js briefly to get exact CropBox + Rotation coordinate transforms per modified page
  // (gracefully falls back to pure pdf-lib CropBox geometry if PDF.js worker is unavailable in Node/JSDOM)
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let loadingTask: any = null;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let pdfjsDoc: any = null;

  try {
    try {
      const pdfjs = await getPdfJs();
      const workerCopy = new Uint8Array(srcBytes.byteLength);
      workerCopy.set(srcBytes);
      loadingTask = pdfjs.getDocument({ data: workerCopy });
      pdfjsDoc = await loadingTask.promise;
    } catch {
      pdfjsDoc = null;
    }

    const pdfDoc = await PDFDocument.load(srcBytes, { ignoreEncryption: true });
    pdfDoc.registerFontkit(fontkit);

    if (options?.stripMetadata) {
      pdfDoc.setCreator('OmniConvert');
      pdfDoc.setProducer('OmniConvert (On-Device)');
    }

    const pages = pdfDoc.getPages();
    const embeddedFonts = new Map<FontAssetKey, PDFFont>();
    let zapfFont: PDFFont | null = null;
    const getZapfFont = async (): Promise<PDFFont> => {
      if (!zapfFont) {
        zapfFont = await pdfDoc.embedFont(StandardFonts.ZapfDingbats);
      }
      return zapfFont;
    };

    const getEmbeddedFont = async (
      family: PdfFontFamilyKey,
      bold: boolean,
      italic: boolean,
    ): Promise<PDFFont> => {
      const assetKey = resolveFontAssetKey(family, bold, italic);
      const existing = embeddedFonts.get(assetKey);
      if (existing) return existing;

      const ttfBytes = await loadBundledFontBytes(assetKey);
      if (ttfBytes) {
        const font = await pdfDoc.embedFont(ttfBytes, { subset: true });
        embeddedFonts.set(assetKey, font);
        return font;
      }

      // Emergency fallback only if font asset is unreachable
      const std =
        family === 'serif'
          ? StandardFonts.TimesRoman
          : family === 'mono'
            ? StandardFonts.Courier
            : bold
              ? StandardFonts.HelveticaBold
              : StandardFonts.Helvetica;
      const fallback = await pdfDoc.embedFont(std);
      embeddedFonts.set(assetKey, fallback);
      return fallback;
    };

    // Group ops by pageIndex so we fetch each page viewport once
    const opsByPage = new Map<number, PdfTextPatchOp[]>();
    for (const op of ops) {
      if (op.pageIndex < 0 || op.pageIndex >= pages.length) continue;
      const list = opsByPage.get(op.pageIndex) ?? [];
      list.push(op);
      opsByPage.set(op.pageIndex, list);
    }

    for (const [pageIndex, pageOps] of opsByPage.entries()) {
      const pdfLibPage = pages[pageIndex];
      let pageRotation = ((pdfLibPage.getRotation().angle ?? 0) % 360 + 360) % 360;
      const cropBox = pdfLibPage.getCropBox();
      let convertToPdfPoint: (vx: number, vy: number) => [number, number] = (vx, vy) => [
        cropBox.x + vx,
        cropBox.y + cropBox.height - vy,
      ];

      if (pdfjsDoc) {
        try {
          const pdfjsPage = await pdfjsDoc.getPage(pageIndex + 1);
          const vp = pdfjsPage.getViewport({ scale: 1.0 });
          pageRotation = ((vp.rotation ?? 0) % 360 + 360) % 360;
          convertToPdfPoint = (vx, vy) => vp.convertToPdfPoint(vx, vy) as [number, number];
        } catch {
          // Keep cropBox fallback
        }
      }

      for (const op of pageOps) {
        const font = op.kind !== 'whiteout' ? await getEmbeddedFont(op.fontFamily, op.bold, op.italic) : null;
        const lines = op.kind === 'whiteout' ? [] : op.text.replace(/\r\n/g, '\n').split('\n');

        // Determine final draw font size (Auto-Fit shrinks gently if single-line replacement is wider than original box)
        let drawFontSize = Math.max(5, op.fontSize);
        let maxRenderedLineWidth = 0;

        if (font && lines.length > 0) {
          const measureSafe = (str: string, sz: number) => {
            try {
              return font.widthOfTextAtSize(str, sz);
            } catch {
              return str.length * sz * 0.55;
            }
          };

          const rawMaxWidth = Math.max(...lines.map((l) => measureSafe(l, drawFontSize)), 0);
          if (op.kind === 'replace' && op.autoFit !== false && op.width > 12 && rawMaxWidth > op.width * 1.03) {
            const shrinkRatio = op.width / rawMaxWidth;
            drawFontSize = Math.max(Math.min(7, op.fontSize), op.fontSize * Math.max(0.62, shrinkRatio));
          }
          maxRenderedLineWidth = Math.max(...lines.map((l) => measureSafe(l, drawFontSize)), 0);
        }

        // 1. Background Mask / Whiteout Patch (strictly honors 'transparent' on replace/add!)
        const hasVisibleBg = Boolean(op.bgColor && op.bgColor !== 'transparent');
        const shouldDrawBg = op.kind === 'whiteout' || hasVisibleBg;
        if (shouldDrawBg) {
          const padX = op.kind === 'replace' ? Math.max(1.5, op.fontSize * 0.14) : 1;
          const padTop = op.kind === 'replace' ? Math.max(1.2, op.fontSize * 0.12) : 1;
          const padBottom = op.kind === 'replace' ? Math.max(2.0, op.fontSize * 0.22) : 1;

          // Ensure background patch covers BOTH original text box AND any expanded new text lines cleanly
          const patchW = Math.max(op.width, op.kind === 'replace' ? maxRenderedLineWidth : 0);
          const lineStep = drawFontSize * 1.24;
          const multiLineH = lines.length > 1 ? op.baselineOffset + (lines.length - 1) * lineStep + drawFontSize * 0.35 : op.height;
          const patchH = Math.max(op.height, multiLineH);

          const [x1, y1] = convertToPdfPoint(op.x - padX, op.y - padTop);
          const [x2, y2] = convertToPdfPoint(op.x + patchW + padX, op.y + patchH + padBottom);
          const rectX = Math.min(x1, x2);
          const rectY = Math.min(y1, y2);
          const rectW = Math.abs(x2 - x1);
          const rectH = Math.abs(y2 - y1);

          pdfLibPage.drawRectangle({
            x: rectX,
            y: rectY,
            width: rectW,
            height: rectH,
            color: hexToRgbColor(op.bgColor === 'transparent' ? '#FFFFFF' : op.bgColor),
            borderWidth: 0,
          });
        }

        // 2. Vector Unicode Replacement / Added Text (with automatic ZapfDingbats symbol fallback — ZERO □ tofu!)
        if (font && lines.length > 0) {
          const textColor = hexToRgbColor(op.textColor || '#111111');
          const lineStep = drawFontSize * 1.24;
          const boxWidthForAlign = Math.max(op.width, maxRenderedLineWidth);
          const isSupported = buildFontGlyphSupportChecker(font);

          for (let li = 0; li < lines.length; li++) {
            const line = lines[li];
            if (!line) continue;

            const segs = splitIntoRenderableSegments(line, isSupported);
            if (segs.length === 0) continue;

            const needsZapf = segs.some((s) => s.useZapf);
            const zFont = needsZapf ? await getZapfFont() : null;

            const measureSeg = (s: TextSegment) => {
              const f = s.useZapf && zFont ? zFont : font;
              try {
                return f.widthOfTextAtSize(s.text, drawFontSize);
              } catch {
                return s.text.length * drawFontSize * 0.55;
              }
            };

            const lineW = segs.reduce((sum, s) => sum + measureSeg(s), 0);

            let cursorVx = op.x;
            if (op.align === 'center') {
              cursorVx = op.x + Math.max(0, (boxWidthForAlign - lineW) / 2);
            } else if (op.align === 'right') {
              cursorVx = op.x + Math.max(0, boxWidthForAlign - lineW);
            }

            const baselineShift = li === 0 ? op.baselineOffset : op.baselineOffset + li * lineStep;
            const anchorVy = op.y + baselineShift;

            for (const seg of segs) {
              const segFont = seg.useZapf && zFont ? zFont : font;
              const [pdfTx, pdfTy] = convertToPdfPoint(cursorVx, anchorVy);
              pdfLibPage.drawText(seg.text, {
                x: pdfTx,
                y: pdfTy,
                size: drawFontSize,
                font: segFont,
                color: textColor,
                rotate: pageRotation !== 0 ? degrees(pageRotation) : undefined,
              });
              cursorVx += measureSeg(seg);
            }
          }
        }
      }
    }

    const outBytes = await pdfDoc.save({ useObjectStreams: true });
    const copy = new Uint8Array(outBytes.byteLength);
    copy.set(outBytes);
    return {
      blob: new Blob([copy], { type: 'application/pdf' }),
      mime: 'application/pdf',
      editCount: ops.length,
    };
  } finally {
    if (loadingTask) {
      await loadingTask.destroy().catch(() => {});
    }
  }
}
