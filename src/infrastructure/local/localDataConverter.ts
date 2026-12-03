import * as yaml from 'js-yaml';
import { parse as parseToml, stringify as stringifyToml } from 'smol-toml';
import { XMLBuilder, XMLParser } from 'fast-xml-parser';
import Papa from 'papaparse';
import { marked } from 'marked';
import { OmniError } from '../../core/errors';
import { decodeHtmlAndXmlEntities } from '../../core/textUtils';
import { safeUnzip } from './localArchiveConverter';

function stripHtmlToMarkdown(html: string): string {
  const converted = html
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<h1[^>]*>([\s\S]*?)<\/h1>/gi, '# $1\n\n')
    .replace(/<h2[^>]*>([\s\S]*?)<\/h2>/gi, '## $1\n\n')
    .replace(/<h3[^>]*>([\s\S]*?)<\/h3>/gi, '### $1\n\n')
    .replace(/<strong[^>]*>([\s\S]*?)<\/strong>/gi, '**$1**')
    .replace(/<b[^>]*>([\s\S]*?)<\/b>/gi, '**$1**')
    .replace(/<em[^>]*>([\s\S]*?)<\/em>/gi, '*$1*')
    .replace(/<i[^>]*>([\s\S]*?)<\/i>/gi, '*$1*')
    .replace(/<code[^>]*>([\s\S]*?)<\/code>/gi, '`$1`')
    .replace(/<li[^>]*>([\s\S]*?)<\/li>/gi, '- $1\n')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/p>/gi, '\n\n')
    .replace(/<[^>]+>/g, '');

  return decodeHtmlAndXmlEntities(converted)
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * Stateful RTF -> UTF-8 plain text extractor:
 * - Skips metadata/header destination groups ({\fonttbl}, {\colortbl}, {\stylesheet}, {\info}, {\pict}, {\*\...})
 * - Properly decodes \uN? Unicode escapes (including Turkish ğ/ş/ı/İ and negative signed 16-bit values)
 * - Properly decodes \'xx hex byte escapes using detected \ansicpgXXXX codepage (e.g. windows-1254 for Turkish!)
 */
export function stripRtfToText(rtf: string): string {
  const cpgMatch = rtf.match(/\\ansicpg(\d+)/);
  const cpgNum = cpgMatch ? cpgMatch[1] : '1254';
  const encodingMap: Record<string, string> = {
    '1254': 'windows-1254',
    '1252': 'windows-1252',
    '1250': 'windows-1250',
    '1251': 'windows-1251',
    '1253': 'windows-1253',
    '1255': 'windows-1255',
    '1256': 'windows-1256',
  };
  let byteDecoder: TextDecoder | null = null;
  try {
    byteDecoder = new TextDecoder(encodingMap[cpgNum] ?? 'windows-1252');
  } catch {
    byteDecoder = null;
  }

  const SKIP_DESTINATIONS = new Set([
    'fonttbl',
    'colortbl',
    'stylesheet',
    'info',
    'pict',
    'object',
    'header',
    'footer',
    'headerl',
    'headerr',
    'footerl',
    'footerr',
    'listtable',
    'listoverridetable',
    'revtbl',
    'rsidtbl',
    'generator',
    'themedata',
    'colorschememapping',
    'latentstyles',
    'datastore',
    'xmlnstbl',
    'fldinst',
  ]);

  interface GroupState {
    skip: boolean;
    uc: number;
  }

  const stack: GroupState[] = [{ skip: false, uc: 1 }];
  let out = '';
  let i = 0;
  const len = rtf.length;

  const currentState = () => stack[stack.length - 1] ?? { skip: false, uc: 1 };

  while (i < len) {
    const ch = rtf[i];

    if (ch === '{') {
      const parent = currentState();
      stack.push({ skip: parent.skip, uc: parent.uc });
      i++;
      continue;
    }

    if (ch === '}') {
      if (stack.length > 1) stack.pop();
      i++;
      continue;
    }

    if (ch === '\r' || ch === '\n') {
      i++;
      continue;
    }

    if (ch === '\\') {
      i++;
      if (i >= len) break;
      const next = rtf[i];

      // Ignorable destination group marker \*
      if (next === '*') {
        currentState().skip = true;
        i++;
        continue;
      }

      // Escaped literal characters \{ \} \\
      if (next === '\\' || next === '{' || next === '}') {
        if (!currentState().skip) out += next;
        i++;
        continue;
      }

      if (next === '~') {
        if (!currentState().skip) out += ' ';
        i++;
        continue;
      }

      if (next === '_' || next === '-') {
        if (!currentState().skip) out += '-';
        i++;
        continue;
      }

      if (next === '\r' || next === '\n') {
        if (!currentState().skip) out += '\n';
        i++;
        continue;
      }

      // Hex byte escape \'xx (collect consecutive hex escapes for multibyte or codepage decoding)
      if (next === "'") {
        const hexBytes: number[] = [];
        while (
          i + 2 < len &&
          rtf[i] === "'" &&
          /[0-9a-fA-F]{2}/.test(rtf.slice(i + 1, i + 3))
        ) {
          hexBytes.push(parseInt(rtf.slice(i + 1, i + 3), 16));
          i += 3;
          if (i < len && rtf[i] === '\\' && rtf[i + 1] === "'") {
            i++; // consume '\\' so loop sees "'"
          } else {
            break;
          }
        }
        if (!currentState().skip && hexBytes.length > 0) {
          if (byteDecoder) {
            out += byteDecoder.decode(new Uint8Array(hexBytes));
          } else {
            out += hexBytes.map((b) => String.fromCharCode(b)).join('');
          }
        }
        continue;
      }

      // Control word: \[a-z]+(-?\d+)?[ ]?
      if (/[a-zA-Z]/.test(next)) {
        let word = '';
        while (i < len && /[a-zA-Z]/.test(rtf[i])) {
          word += rtf[i++];
        }
        let paramStr = '';
        if (i < len && (rtf[i] === '-' || /[0-9]/.test(rtf[i]))) {
          if (rtf[i] === '-') paramStr += rtf[i++];
          while (i < len && /[0-9]/.test(rtf[i])) {
            paramStr += rtf[i++];
          }
        }
        // Single space delimiter after control word is consumed by RTF spec
        if (i < len && rtf[i] === ' ') i++;

        if (SKIP_DESTINATIONS.has(word)) {
          currentState().skip = true;
          continue;
        }
        if (word === 'uc' && paramStr) {
          currentState().uc = Math.max(0, parseInt(paramStr, 10) || 1);
          continue;
        }
        if (currentState().skip) continue;

        if (word === 'par' || word === 'line') {
          out += '\n';
        } else if (word === 'tab') {
          out += '\t';
        } else if (word === 'u' && paramStr) {
          let cp = parseInt(paramStr, 10);
          if (cp < 0) cp += 65536;
          if (cp > 0 && cp <= 0x10ffff) {
            out += String.fromCodePoint(cp);
          }
          // Skip `uc` fallback replacement bytes/characters immediately following \uN
          let toSkip = currentState().uc;
          while (toSkip > 0 && i < len) {
            if (rtf[i] === '\\' && rtf[i + 1] === "'" && i + 3 < len) {
              i += 4;
            } else if (rtf[i] === '{' || rtf[i] === '}') {
              break;
            } else {
              i++;
            }
            toSkip--;
          }
        } else if (word === 'emdash') {
          out += '—';
        } else if (word === 'endash') {
          out += '–';
        } else if (word === 'lquote') {
          out += '‘';
        } else if (word === 'rquote') {
          out += '’';
        } else if (word === 'ldblquote') {
          out += '“';
        } else if (word === 'rdblquote') {
          out += '”';
        }
        continue;
      }

      i++;
      continue;
    }

    if (!currentState().skip) {
      out += ch;
    }
    i++;
  }

  return out
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function escapeHtml(str: string): string {
  return str
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

/**
 * Converts Excel column letters (A -> 0, Z -> 25, AA -> 26) into 0-based column index.
 */
function excelColToIndex(cellRef: string): number {
  const letters = cellRef.replace(/[^A-Za-z]/g, '').toUpperCase();
  if (!letters) return -1;
  let col = 0;
  for (let i = 0; i < letters.length; i++) {
    col = col * 26 + (letters.charCodeAt(i) - 64);
  }
  return col - 1;
}

function extractXmlNodeText(node: unknown): string {
  if (node === null || node === undefined) return '';
  if (typeof node === 'string' || typeof node === 'number' || typeof node === 'boolean') {
    return String(node);
  }
  if (Array.isArray(node)) {
    return node.map(extractXmlNodeText).join('');
  }
  if (typeof node === 'object') {
    const obj = node as Record<string, unknown>;
    let out = '';
    if (obj['#text'] !== undefined) out += String(obj['#text']);
    for (const [k, v] of Object.entries(obj)) {
      if (k === '#text' || k.startsWith('@_')) continue;
      out += extractXmlNodeText(v);
    }
    return out;
  }
  return '';
}

/**
 * Extracts paragraphs, headings, line breaks, and table rows from a real .docx (word/document.xml) on-device.
 */
export function extractDocxParagraphs(bytes: Uint8Array): string[] {
  const files = safeUnzip(bytes);
  const docEntry = files['word/document.xml'];
  if (!docEntry) {
    throw new OmniError('DOCX_PARSE_ERROR', 'word/document.xml not found inside DOCX archive.');
  }
  const xml = new TextDecoder('utf-8', { fatal: false }).decode(docEntry);

  const extractRunText = (fragment: string): string => {
    const tokenRegex = /<w:t\b[^>]*>([\s\S]*?)<\/w:t>|<w:tab\b[^>]*\/>|<w:br\b[^>]*\/>/g;
    let line = '';
    let m: RegExpExecArray | null;
    while ((m = tokenRegex.exec(fragment)) !== null) {
      if (m[1] !== undefined) {
        line += decodeHtmlAndXmlEntities(m[1]);
      } else if (m[0].startsWith('<w:tab')) {
        line += '\t';
      } else {
        line += '\n';
      }
    }
    return line.trim();
  };

  // Walk top-level body blocks: tables (<w:tbl>) as tab-separated rows, and standalone paragraphs (<w:p>)
  const paragraphs: string[] = [];
  const blockRegex = /<w:tbl\b[^>]*>[\s\S]*?<\/w:tbl>|<w:p\b[^>]*>[\s\S]*?<\/w:p>/g;
  let blockMatch: RegExpExecArray | null;

  while ((blockMatch = blockRegex.exec(xml)) !== null) {
    const block = blockMatch[0];
    if (block.startsWith('<w:tbl')) {
      const rowRegex = /<w:tr\b[^>]*>([\s\S]*?)<\/w:tr>/g;
      let trMatch: RegExpExecArray | null;
      while ((trMatch = rowRegex.exec(block)) !== null) {
        const cellRegex = /<w:tc\b[^>]*>([\s\S]*?)<\/w:tc>/g;
        const cells: string[] = [];
        let tcMatch: RegExpExecArray | null;
        while ((tcMatch = cellRegex.exec(trMatch[1])) !== null) {
          cells.push(extractRunText(tcMatch[1]).replace(/\s+/g, ' '));
        }
        const rowLine = cells.join(' | ').trim();
        if (rowLine && cells.some((c) => c.length > 0)) {
          paragraphs.push(rowLine);
        }
      }
    } else {
      const text = extractRunText(block);
      if (text) paragraphs.push(text);
    }
  }
  return paragraphs;
}

/**
 * Extracts tabular rows from .xlsx (Office Open XML) or .ods (OpenDocument) locally using fflate + XMLParser.
 * Properly honors Excel sparse cell references (r="D2") and ODS number-columns-repeated so empty cells NEVER shift columns!
 */
export function extractSpreadsheetRows(
  bytes: Uint8Array,
  format: 'xlsx' | 'ods',
): Record<string, string>[] {
  const files = safeUnzip(bytes);
  const decoder = new TextDecoder();
  const parser = new XMLParser({
    ignoreAttributes: false,
    attributeNamePrefix: '@_',
    trimValues: false,
  });

  if (format === 'xlsx') {
    const sharedStrings: string[] = [];
    if (files['xl/sharedStrings.xml']) {
      const ssXml = parser.parse(decoder.decode(files['xl/sharedStrings.xml']));
      const siList = ssXml?.sst?.si;
      const arr = Array.isArray(siList) ? siList : siList ? [siList] : [];
      for (const si of arr) {
        if (si?.t !== undefined) {
          sharedStrings.push(extractXmlNodeText(si.t));
        } else if (si?.r !== undefined) {
          const runs = Array.isArray(si.r) ? si.r : [si.r];
          sharedStrings.push(runs.map((r: { t?: unknown }) => extractXmlNodeText(r?.t)).join(''));
        } else {
          sharedStrings.push('');
        }
      }
    }

    const sheetKey = Object.keys(files)
      .filter((k) => /^xl\/worksheets\/sheet\d+\.xml$/i.test(k))
      .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }))[0];
    if (!sheetKey) throw new OmniError('XLSX_PARSE_ERROR', 'No worksheet found inside XLSX.');

    const sheetXml = parser.parse(decoder.decode(files[sheetKey]));
    const rowsRaw = sheetXml?.worksheet?.sheetData?.row;
    const rowsArr = Array.isArray(rowsRaw) ? rowsRaw : rowsRaw ? [rowsRaw] : [];

    let maxCols = 0;
    const sparseRows: string[][] = rowsArr.map((row: { c?: unknown }) => {
      const cells = Array.isArray(row.c) ? row.c : row.c ? [row.c] : [];
      const rowValues: string[] = [];
      let fallbackCol = 0;

      for (const cell of cells as Array<{
        '@_r'?: string;
        '@_t'?: string;
        v?: string | number | boolean;
        is?: unknown;
      }>) {
        const refIdx = cell['@_r'] ? excelColToIndex(cell['@_r']) : -1;
        const colIdx = refIdx >= 0 && refIdx < 512 ? refIdx : fallbackCol;
        fallbackCol = colIdx + 1;

        while (rowValues.length <= colIdx) rowValues.push('');

        const cellType = cell['@_t'];
        let val = '';
        if (cellType === 's') {
          const idx = Number(cell.v);
          val = sharedStrings[idx] ?? '';
        } else if (cellType === 'inlineStr') {
          val = extractXmlNodeText(cell.is);
        } else if (cellType === 'b') {
          val = String(cell.v) === '1' || cell.v === true ? 'TRUE' : 'FALSE';
        } else if (cell.v !== undefined && cell.v !== null) {
          val = String(cell.v);
        }
        rowValues[colIdx] = val;
      }

      if (rowValues.length > maxCols) maxCols = rowValues.length;
      return rowValues;
    });

    const nonEmpty = sparseRows.filter((r) => r.some((v) => v.trim().length > 0));
    if (nonEmpty.length === 0) return [];
    const headerRow = nonEmpty[0];
    const colCount = Math.max(maxCols, headerRow.length);
    const headers = Array.from({ length: colCount }, (_, i) => headerRow[i]?.trim() || `col_${i + 1}`);

    return nonEmpty.slice(1).map((r) => {
      const obj: Record<string, string> = {};
      headers.forEach((h, i) => {
        obj[h] = r[i] ?? '';
      });
      return obj;
    });
  }

  // ODS (content.xml)
  if (!files['content.xml']) throw new OmniError('ODS_PARSE_ERROR', 'No content.xml found inside ODS.');
  const odsXml = parser.parse(decoder.decode(files['content.xml']));
  const tables = odsXml?.['office:document-content']?.['office:body']?.['office:spreadsheet']?.['table:table'];
  const firstTable = Array.isArray(tables) ? tables[0] : tables;
  const rowsRaw = firstTable?.['table:table-row'];
  const rowsArr = Array.isArray(rowsRaw) ? rowsRaw : rowsRaw ? [rowsRaw] : [];

  let maxCols = 0;
  const matrix: string[][] = [];
  for (const row of rowsArr as Array<{ 'table:table-cell'?: unknown }>) {
    const cells = Array.isArray(row['table:table-cell'])
      ? row['table:table-cell']
      : row['table:table-cell']
        ? [row['table:table-cell']]
        : [];
    const rowValues: string[] = [];
    for (const cell of cells as Array<{
      '@_table:number-columns-repeated'?: string | number;
      'text:p'?: unknown;
    }>) {
      const textVal = extractXmlNodeText(cell['text:p']).trim();
      const repeatRaw = Number(cell['@_table:number-columns-repeated'] ?? 1);
      // Cap trailing blank repeats (LibreOffice emits e.g. 1024 blank columns at end of row)
      const repeat = textVal
        ? Math.min(Math.max(1, repeatRaw), 64)
        : Math.min(Math.max(1, repeatRaw), 64);
      for (let k = 0; k < repeat && rowValues.length < 256; k++) {
        rowValues.push(textVal);
      }
    }
    // Trim trailing empty cells per row
    while (rowValues.length > 0 && rowValues[rowValues.length - 1] === '') {
      rowValues.pop();
    }
    if (rowValues.some((v) => v.length > 0)) {
      if (rowValues.length > maxCols) maxCols = rowValues.length;
      matrix.push(rowValues);
    }
  }

  if (matrix.length === 0) return [];
  const headers = Array.from({ length: maxCols }, (_, i) => matrix[0][i] || `col_${i + 1}`);
  return matrix.slice(1).map((r) => {
    const obj: Record<string, string> = {};
    headers.forEach((h, i) => {
      obj[h] = r[i] ?? '';
    });
    return obj;
  });
}

function normalizeTabularRows(data: unknown): Record<string, unknown>[] {
  if (Array.isArray(data)) {
    return data.map((item) =>
      item && typeof item === 'object' ? (item as Record<string, unknown>) : { value: item },
    );
  }
  if (data && typeof data === 'object') {
    const values = Object.values(data as Record<string, unknown>);
    if (values.length === 1 && Array.isArray(values[0])) {
      return normalizeTabularRows(values[0]);
    }
    return [data as Record<string, unknown>];
  }
  return [{ value: data }];
}

/**
 * Sanitizes arbitrary JS values for TOML serialization (strips null/undefined which TOML forbids!).
 */
function sanitizeForToml(value: unknown): unknown {
  if (value === null || value === undefined) return undefined;
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : 0;
  }
  if (typeof value === 'string' || typeof value === 'boolean' || value instanceof Date) {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map(sanitizeForToml).filter((v) => v !== undefined);
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      const clean = sanitizeForToml(v);
      if (clean !== undefined) out[k] = clean;
    }
    return out;
  }
  return String(value);
}

/**
 * Ensures every key in an object/array tree is a valid XML element name (no spaces or leading digits).
 */
function sanitizeXmlTagName(raw: string): string {
  let clean = raw.trim().replace(/[^a-zA-Z0-9_.\-\u00C0-\u024F]/g, '_');
  if (!clean) return 'field';
  if (/^[0-9.\-]/.test(clean) || /^xml/i.test(clean)) {
    clean = `_${clean}`;
  }
  return clean;
}

function sanitizeKeysForXml(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(sanitizeKeysForXml);
  }
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      const key = k.startsWith('@_') || k === '#text' ? k : sanitizeXmlTagName(k);
      out[key] = sanitizeKeysForXml(v);
    }
    return out;
  }
  return value;
}

export async function convertDataLocally(
  inputBlob: Blob,
  sourceFormat: string,
  targetFormat: string,
): Promise<{ blob: Blob; mime: string; previewText: string }> {
  // Handle binary Word documents (.docx) 100% locally!
  if (sourceFormat === 'docx') {
    const bytes = new Uint8Array(await inputBlob.arrayBuffer());
    const paragraphs = extractDocxParagraphs(bytes);
    if (targetFormat === 'txt') {
      const text = paragraphs.join('\n\n');
      return { blob: new Blob([text], { type: 'text/plain;charset=utf-8' }), mime: 'text/plain', previewText: text };
    }
    if (targetFormat === 'md') {
      const md = paragraphs.join('\n\n');
      return { blob: new Blob([md], { type: 'text/markdown;charset=utf-8' }), mime: 'text/markdown', previewText: md };
    }
    if (targetFormat === 'html') {
      const body = paragraphs.map((p) => `<p>${escapeHtml(p).replace(/\n/g, '<br>')}</p>`).join('\n');
      const html = `<!doctype html><html><head><meta charset="utf-8"><style>body{font-family:-apple-system,sans-serif;max-width:740px;margin:2rem auto;padding:0 1rem;line-height:1.6}</style></head><body>${body}</body></html>`;
      return { blob: new Blob([html], { type: 'text/html;charset=utf-8' }), mime: 'text/html', previewText: html };
    }
  }

  // Handle binary spreadsheets (XLSX / ODS) first
  if (sourceFormat === 'xlsx' || sourceFormat === 'ods') {
    const bytes = new Uint8Array(await inputBlob.arrayBuffer());
    const rows = extractSpreadsheetRows(bytes, sourceFormat);
    if (targetFormat === 'json') {
      const text = JSON.stringify(rows, null, 2);
      return { blob: new Blob([text], { type: 'application/json' }), mime: 'application/json', previewText: text };
    }
    if (targetFormat === 'csv' || targetFormat === 'tsv') {
      const text = Papa.unparse(rows, { delimiter: targetFormat === 'tsv' ? '\t' : ',' });
      const mime = targetFormat === 'tsv' ? 'text/tab-separated-values' : 'text/csv';
      return { blob: new Blob([text], { type: mime }), mime, previewText: text };
    }
    if (targetFormat === 'html') {
      const cols = rows.length > 0 ? Object.keys(rows[0]) : [];
      const thead = cols.map((c) => `<th>${escapeHtml(c)}</th>`).join('');
      const tbody = rows
        .map((r) => `<tr>${cols.map((c) => `<td>${escapeHtml(String(r[c] ?? ''))}</td>`).join('')}</tr>`)
        .join('\n');
      const html = `<!doctype html><html><head><meta charset="utf-8"><style>table{border-collapse:collapse;font-family:sans-serif}th,td{border:1px solid #cbd5e1;padding:6px 10px}</style></head><body><table><thead><tr>${thead}</tr></thead><tbody>${tbody}</tbody></table></body></html>`;
      return { blob: new Blob([html], { type: 'text/html;charset=utf-8' }), mime: 'text/html', previewText: html };
    }
  }

  const rawText = (await inputBlob.text()).replace(/^\uFEFF/, '');

  // Markup & Plain Text direct paths
  if (sourceFormat === 'rtf' && targetFormat === 'txt') {
    const text = stripRtfToText(rawText);
    return { blob: new Blob([text], { type: 'text/plain;charset=utf-8' }), mime: 'text/plain', previewText: text };
  }
  if (sourceFormat === 'md' && targetFormat === 'html') {
    const body = await marked.parse(rawText);
    const html = `<!doctype html><html><head><meta charset="utf-8"><style>body{font-family:-apple-system,sans-serif;max-width:740px;margin:2rem auto;padding:0 1rem;line-height:1.6}</style></head><body>${body}</body></html>`;
    return { blob: new Blob([html], { type: 'text/html;charset=utf-8' }), mime: 'text/html', previewText: html };
  }
  if (sourceFormat === 'md' && targetFormat === 'txt') {
    const html = await marked.parse(rawText);
    const text = stripHtmlToMarkdown(html).replace(/[#*`]/g, '');
    return { blob: new Blob([text], { type: 'text/plain;charset=utf-8' }), mime: 'text/plain', previewText: text };
  }
  if (sourceFormat === 'html' && targetFormat === 'md') {
    const md = stripHtmlToMarkdown(rawText);
    return { blob: new Blob([md], { type: 'text/markdown;charset=utf-8' }), mime: 'text/markdown', previewText: md };
  }
  if (sourceFormat === 'html' && targetFormat === 'txt') {
    const text = stripHtmlToMarkdown(rawText).replace(/[#*`]/g, '');
    return { blob: new Blob([text], { type: 'text/plain;charset=utf-8' }), mime: 'text/plain', previewText: text };
  }
  if (sourceFormat === 'txt' && targetFormat === 'html') {
    const html = `<!doctype html><html><head><meta charset="utf-8"></head><body><pre>${escapeHtml(rawText)}</pre></body></html>`;
    return { blob: new Blob([html], { type: 'text/html;charset=utf-8' }), mime: 'text/html', previewText: html };
  }
  if (sourceFormat === 'txt' && targetFormat === 'md') {
    return { blob: new Blob([rawText], { type: 'text/markdown;charset=utf-8' }), mime: 'text/markdown', previewText: rawText };
  }
  if (targetFormat === 'txt' && ['json', 'yaml', 'toml', 'xml', 'csv', 'tsv'].includes(sourceFormat)) {
    return { blob: new Blob([rawText], { type: 'text/plain;charset=utf-8' }), mime: 'text/plain', previewText: rawText };
  }

  // Structured data parsing -> canonical JS value
  let parsed: unknown;
  switch (sourceFormat) {
    case 'json':
      parsed = JSON.parse(rawText);
      break;
    case 'yaml':
      parsed = yaml.load(rawText);
      break;
    case 'toml':
      parsed = parseToml(rawText);
      break;
    case 'xml': {
      const xmlParser = new XMLParser({ ignoreAttributes: false, parseTagValue: true });
      parsed = xmlParser.parse(rawText);
      break;
    }
    case 'csv':
    case 'tsv': {
      // Auto-detect delimiter for CSV (supports BOTH standard `,` and Turkish/European Excel `;`!)
      const res = Papa.parse<Record<string, unknown>>(rawText, {
        header: true,
        skipEmptyLines: true,
        delimiter: sourceFormat === 'tsv' ? '\t' : '',
        delimitersToGuess: [',', ';', '\t', '|'],
      });
      parsed = res.data;
      break;
    }
    default:
      throw new OmniError('DATA_PARSE_UNSUPPORTED', `Unsupported local data source: ${sourceFormat}`);
  }

  // Canonical JS value -> target structured serialization
  switch (targetFormat) {
    case 'json': {
      const out = JSON.stringify(parsed, null, 2);
      return { blob: new Blob([out], { type: 'application/json;charset=utf-8' }), mime: 'application/json', previewText: out };
    }
    case 'yaml': {
      const out = yaml.dump(parsed, { indent: 2, lineWidth: 100 });
      return { blob: new Blob([out], { type: 'application/yaml;charset=utf-8' }), mime: 'application/yaml', previewText: out };
    }
    case 'toml': {
      const sanitized = sanitizeForToml(parsed);
      const tomlObj =
        sanitized && typeof sanitized === 'object' && !Array.isArray(sanitized)
          ? (sanitized as Record<string, unknown>)
          : { items: sanitized ?? [] };
      const out = stringifyToml(tomlObj as Record<string, never>);
      return { blob: new Blob([out], { type: 'application/toml;charset=utf-8' }), mime: 'application/toml', previewText: out };
    }
    case 'xml': {
      const builder = new XMLBuilder({ format: true, ignoreAttributes: false });
      const cleanParsed = sanitizeKeysForXml(parsed);
      const wrapped = Array.isArray(cleanParsed) ? { root: { item: cleanParsed } } : { root: cleanParsed };
      const out = `<?xml version="1.0" encoding="UTF-8"?>\n${builder.build(wrapped)}`;
      return { blob: new Blob([out], { type: 'application/xml;charset=utf-8' }), mime: 'application/xml', previewText: out };
    }
    case 'csv':
    case 'tsv': {
      const rows = normalizeTabularRows(parsed);
      const out = Papa.unparse(rows, { delimiter: targetFormat === 'tsv' ? '\t' : ',' });
      const mime = targetFormat === 'tsv' ? 'text/tab-separated-values' : 'text/csv';
      return { blob: new Blob([out], { type: `${mime};charset=utf-8` }), mime, previewText: out };
    }
    case 'html': {
      const rows = normalizeTabularRows(parsed);
      const cols = rows.length > 0 ? Object.keys(rows[0]) : [];
      const thead = cols.map((c) => `<th>${escapeHtml(c)}</th>`).join('');
      const tbody = rows
        .map((r) => `<tr>${cols.map((c) => `<td>${escapeHtml(String(r[c] ?? ''))}</td>`).join('')}</tr>`)
        .join('\n');
      const html = `<!doctype html><html><head><meta charset="utf-8"><style>table{border-collapse:collapse;font-family:sans-serif}th,td{border:1px solid #cbd5e1;padding:6px 10px}</style></head><body><table><thead><tr>${thead}</tr></thead><tbody>${tbody}</tbody></table></body></html>`;
      return { blob: new Blob([html], { type: 'text/html;charset=utf-8' }), mime: 'text/html', previewText: html };
    }
    default:
      throw new OmniError('DATA_ENCODE_UNSUPPORTED', `Unsupported local data target: ${targetFormat}`);
  }
}
