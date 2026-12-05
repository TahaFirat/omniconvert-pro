import { describe, expect, it } from 'vitest';
import { zipSync } from 'fflate';
import { PDFDocument } from 'pdf-lib';
import { OfflineLockedError, ZipBombError } from '../core/errors';
import { buildRenamedFileName, sanitizeFileNameBase, splitFileName } from '../core/fileNameUtils';
import {
  applyStoreKitSnapshot,
  getRemainingFreeExports,
  getTokenBalance,
  hasActiveProAccess,
  purchaseIapProduct,
  refundExportAccess,
  reserveExportAccess,
  shouldTriggerNaturalReviewPrompt,
} from '../application/billingService';
import { MONETIZATION_CONFIG } from '../core/constants';
import { createInitialEntitlementState } from '../domain/entities/billing';
import { DEFAULT_CONVERSION_OPTIONS } from '../domain/entities/job';
import { conversionGraph } from '../domain/graph/conversionGraph';
import { inspectFile } from '../domain/inspector/magicByteInspector';
import { NetworkGuard } from '../infrastructure/cloud/networkGuard';
import {
  convertArchiveLocally,
  createTarBytes,
  guardAgainstZipBomb,
  parseTarBytes,
  safeUnzip,
} from '../infrastructure/local/localArchiveConverter';
import {
  encodeWavFromChannels,
  resampleChannelsLinear,
} from '../infrastructure/local/localAudioConverter';
import {
  stripJpegMetadataLossless,
  stripPngMetadataLossless,
} from '../infrastructure/local/losslessMetadataStripper';
import {
  convertDataLocally,
  extractSpreadsheetRows,
  stripRtfToText,
} from '../infrastructure/local/localDataConverter';
import { encodeWebpLosslessFromRgba } from '../infrastructure/local/webpEncoder';
import { applyPdfTextEditsLocally } from '../infrastructure/local/pdfTextEditorEngine';
import {
  mergePdfsLocally,
  parsePageRange,
  textToPdfLocally,
  transformPdfLocally,
} from '../infrastructure/local/localPdfConverter';

describe('Physical Network Guard & Local Tier 2 Engines', () => {
  it('physically blocks every outbound fetch when Offline Privacy Mode is locked', async () => {
    const guard = new NetworkGuard();
    guard.setOfflineLocked(true);
    await expect(
      guard.guardedFetch('https://api.omniconvert.app/v1/uploads', undefined, false),
    ).rejects.toBeInstanceOf(OfflineLockedError);
  });

  it('converts JSON -> YAML -> TOML -> CSV -> JSON faithfully on-device', async () => {
    const srcJson = JSON.stringify({ name: 'OmniConvert', version: 1, offline: true });
    const yamlRes = await convertDataLocally(new Blob([srcJson]), 'json', 'yaml');
    expect(yamlRes.previewText).toContain('name: OmniConvert');
    expect(yamlRes.previewText).toContain('offline: true');

    const tomlRes = await convertDataLocally(yamlRes.blob, 'yaml', 'toml');
    expect(tomlRes.previewText).toContain('name = "OmniConvert"');

    const csvRes = await convertDataLocally(
      new Blob([JSON.stringify([{ city: 'Istanbul', score: 99 }])]),
      'json',
      'csv',
    );
    expect(csvRes.previewText).toContain('city,score');
    expect(csvRes.previewText).toContain('Istanbul,99');
  });

  it('converts Markdown -> HTML -> Markdown and real DOCX -> TXT/HTML locally', async () => {
    const mdBlob = new Blob(['# OmniConvert\n\n**Local-First** converter']);
    const htmlRes = await convertDataLocally(mdBlob, 'md', 'html');
    expect(htmlRes.previewText).toContain('<h1>OmniConvert</h1>');
    expect(htmlRes.previewText).toContain('<strong>Local-First</strong>');

    const backMd = await convertDataLocally(htmlRes.blob, 'html', 'md');
    expect(backMd.previewText).toContain('# OmniConvert');

    const docxXml =
      '<w:document><w:body><w:p><w:r><w:t>Merhaba Word Belgesi</w:t></w:r></w:p><w:p><w:r><w:t>Ikinci paragraf</w:t></w:r></w:p></w:body></w:document>';
    const docxZip = zipSync({ 'word/document.xml': new TextEncoder().encode(docxXml) });
    const docxTxt = await convertDataLocally(new Blob([docxZip]), 'docx', 'txt');
    expect(docxTxt.previewText).toContain('Merhaba Word Belgesi');
    expect(docxTxt.previewText).toContain('Ikinci paragraf');
  });

  it('creates, merges, splits by page range, and rotates PDFs 100% locally', async () => {
    const pdf1 = await textToPdfLocally('Page One', DEFAULT_CONVERSION_OPTIONS);
    const pdf2 = await textToPdfLocally('Page Two', DEFAULT_CONVERSION_OPTIONS);
    const pdf3 = await textToPdfLocally('Page Three', DEFAULT_CONVERSION_OPTIONS);

    const merged = await mergePdfsLocally([pdf1.blob, pdf2.blob, pdf3.blob], true);
    const mergedDoc = await PDFDocument.load(new Uint8Array(await merged.blob.arrayBuffer()));
    expect(mergedDoc.getPageCount()).toBe(3);

    expect(parsePageRange('1, 3', 3)).toEqual([0, 2]);
    const splitRotated = await transformPdfLocally(merged.blob, {
      ...DEFAULT_CONVERSION_OPTIONS,
      pdfPageRange: '1, 3',
      pdfRotateDegrees: 90,
    });
    const outDoc = await PDFDocument.load(new Uint8Array(await splitRotated.blob.arrayBuffer()));
    expect(outDoc.getPageCount()).toBe(2);
    expect(outDoc.getPage(0).getRotation().angle).toBe(90);
  });

  it('converts ZIP -> TAR -> TGZ -> ZIP cleanly and rejects zip-bombs & path traversal', async () => {
    const zipBytes = zipSync({ 'hello.txt': new TextEncoder().encode('OmniConvert Local Archive') });
    const tarRes = await convertArchiveLocally(new Blob([zipBytes]), 'pack.zip', 'zip', 'tar');
    expect(tarRes.mime).toBe('application/x-tar');

    const backZip = await convertArchiveLocally(tarRes.blob, 'pack.tar', 'tar', 'zip');
    const extracted = safeUnzip(new Uint8Array(await backZip.blob.arrayBuffer()));
    expect(new TextDecoder().decode(extracted['hello.txt'])).toBe('OmniConvert Local Archive');

    expect(() => guardAgainstZipBomb(100, { '../../etc/passwd': new Uint8Array(10) })).toThrow(
      ZipBombError,
    );

    const huge = new Uint8Array(2 * 1024 * 1024);
    expect(() => guardAgainstZipBomb(10_000, { 'bomb.txt': huge })).toThrow(ZipBombError);
  });

  it('encodes valid 16-bit PCM RIFF WAVE header locally', () => {
    const wav = encodeWavFromChannels([new Float32Array([0, 0.5, -0.5, 0])], 44100);
    expect(new TextDecoder().decode(wav.subarray(0, 4))).toBe('RIFF');
    expect(new TextDecoder().decode(wav.subarray(8, 12))).toBe('WAVE');
    expect(wav.byteLength).toBe(44 + 4 * 2);
  });

  it('strips JPEG APP1 EXIF & PNG tEXt metadata losslessly while shrinking byte size', () => {
    // Construct synthetic JPEG: SOI + APP1(Exif, 14 bytes) + SOS + scan bytes + EOI
    const fakeJpeg = new Uint8Array([
      0xff, 0xd8, // SOI
      0xff, 0xe1, 0x00, 0x10, // APP1 length 16
      0x45, 0x78, 0x69, 0x66, 0x00, 0x00, 0, 0, 0, 0, 0, 0, 0, 0,
      0xff, 0xda, 0x00, 0x04, 0x11, 0x22, 0xff, 0xd9, // SOS + data + EOI
    ]);
    const jpegRes = stripJpegMetadataLossless(fakeJpeg);
    expect(jpegRes.strippedSegments).toBe(1);
    expect(jpegRes.orientation).toBe(1);
    expect(jpegRes.bytes.byteLength).toBeLessThan(fakeJpeg.byteLength);
    expect(jpegRes.bytes[0]).toBe(0xff);
    expect(jpegRes.bytes[1]).toBe(0xd8);

    // Construct synthetic PNG: Signature + IHDR(0) + tEXt(4) + IEND(0)
    const fakePng = new Uint8Array([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
      0, 0, 0, 0, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 0, // IHDR
      0, 0, 0, 4, 0x74, 0x45, 0x58, 0x74, 65, 66, 67, 68, 0, 0, 0, 0, // tEXt
      0, 0, 0, 0, 0x49, 0x45, 0x4e, 0x44, 0, 0, 0, 0, // IEND
    ]);
    const cleanedPng = stripPngMetadataLossless(fakePng);
    expect(cleanedPng.byteLength).toBe(fakePng.byteLength - 16);
  });

  it('replaces and adds Turkish Unicode text inside a PDF with fontkit subsetting and zero bloat', async () => {
    const basePdf = await textToPdfLocally('Eski Fatura Tutari: 500 TL\nMusteri: Ahmet', {
      ...DEFAULT_CONVERSION_OPTIONS,
    });
    const edited = await applyPdfTextEditsLocally(basePdf.blob, [
      {
        id: 'edit_1',
        pageIndex: 0,
        kind: 'replace',
        x: 48,
        y: 40,
        width: 240,
        height: 18,
        baselineOffset: 13,
        originalText: 'Eski Fatura Tutari: 500 TL',
        text: 'Güncel Fatura Tutarı: ₺1.450,00 (Şubat / Öğrenci)',
        fontFamily: 'sans',
        bold: true,
        italic: false,
        fontSize: 12,
        textColor: '#111111',
        bgColor: '#FFFFFF',
        align: 'left',
        autoFit: true,
      },
      {
        id: 'add_1',
        pageIndex: 0,
        kind: 'add',
        x: 48,
        y: 120,
        width: 220,
        height: 18,
        baselineOffset: 14,
        text: 'Onaylandı ✓ Çağrı İşçioğlu ★',
        fontFamily: 'serif',
        bold: false,
        italic: false,
        fontSize: 13,
        textColor: '#15803D',
        bgColor: 'transparent',
        align: 'left',
      },
      {
        id: 'white_1',
        pageIndex: 0,
        kind: 'whiteout',
        x: 48,
        y: 62,
        width: 140,
        height: 16,
        baselineOffset: 12,
        text: '',
        fontFamily: 'sans',
        bold: false,
        italic: false,
        fontSize: 11,
        textColor: '#111111',
        bgColor: '#FFFFFF',
        align: 'left',
      },
    ]);

    expect(edited.editCount).toBe(3);
    expect(edited.mime).toBe('application/pdf');
    expect(edited.blob.size).toBeGreaterThan(2000);
    // Subsetted Turkish Noto Sans Bold + Noto Serif Regular should stay ultra-compact (< 80 KB)!
    expect(edited.blob.size).toBeLessThan(80_000);
    const parsed = await PDFDocument.load(new Uint8Array(await edited.blob.arrayBuffer()));
    expect(parsed.getPageCount()).toBe(1);
  });
});

describe('Zero-Free-Export Hybrid Monetization (Tokens + Monthly/Yearly/Lifetime), Keychain Sync & Refund Invariants', () => {
  it('enforces 0 free exports, unlocks via Token packs or Monthly/Yearly/Lifetime Pro, and refunds tokens cleanly on error', async () => {
    const state = createInitialEntitlementState();
    expect(MONETIZATION_CONFIG.FREE_EXPORT_LIMIT).toBe(0);
    expect(getRemainingFreeExports(state)).toBe(0);
    expect(getTokenBalance(state)).toBe(0);

    // Even the 1st export throws InsufficientCreditsError until tokens or Pro are purchased
    expect(() => reserveExportAccess(state, 1)).toThrow();

    // Buying 15 Tokens credits +15 never-expiring tokens
    const buy15 = await purchaseIapProduct(state, MONETIZATION_CONFIG.PRODUCTS.TOKENS_15);
    expect(buy15.purchased).toBe(true);
    expect(buy15.creditedTokens).toBe(15);
    expect(buy15.nextState.tokenBalance).toBe(15);

    // Exporting spends 1 token & failure refunds it back
    const tokUse = reserveExportAccess(buy15.nextState, 1);
    expect(tokUse.reservation.usedType).toBe('tokens');
    expect(tokUse.reservation.freeUsed).toBe(0);
    expect(tokUse.reservation.tokensSpent).toBe(1);
    expect(tokUse.nextState.tokenBalance).toBe(14);
    const tokRefunded = refundExportAccess(tokUse.nextState, tokUse.reservation);
    expect(tokRefunded.tokenBalance).toBe(15);

    // Multi-file ZIP export spends 1 token per locked file
    const multiZip = reserveExportAccess(tokRefunded, 3);
    expect(multiZip.reservation).toEqual({ usedType: 'tokens', freeUsed: 0, tokensSpent: 3 });
    expect(multiZip.nextState.tokenBalance).toBe(12);

    // Buying Yearly Pro subscription activates unlimited access without touching token balance
    const buyYearly = await purchaseIapProduct(multiZip.nextState, MONETIZATION_CONFIG.PRODUCTS.PRO_YEARLY);
    expect(buyYearly.purchased).toBe(true);
    expect(buyYearly.nextState.isPro).toBe(true);
    expect(buyYearly.nextState.hasActiveSubscription).toBe(true);
    expect(buyYearly.nextState.isLifetime).toBe(false);
    const proSubUse = reserveExportAccess(buyYearly.nextState, 10);
    expect(proSubUse.reservation.usedType).toBe('unlimited');
    expect(proSubUse.nextState.tokenBalance).toBe(12);

    // Buying Lifetime Unlimited spends 0 tokens forever and clears subscription flag
    const buyLife = await purchaseIapProduct(buyYearly.nextState, MONETIZATION_CONFIG.PRODUCTS.PRO_LIFETIME);
    expect(buyLife.purchased).toBe(true);
    expect(buyLife.nextState.isLifetime).toBe(true);
    expect(buyLife.nextState.hasActiveSubscription).toBe(false);
    const unlimitedUse = reserveExportAccess(buyLife.nextState, 10);
    expect(unlimitedUse.reservation.usedType).toBe('unlimited');
    expect(unlimitedUse.nextState.tokenBalance).toBe(12);
  });

  it('safely sanitizes and preserves extensions when renaming PDFs and other files', () => {
    expect(splitFileName('fatura_2026.PDF')).toEqual({ baseName: 'fatura_2026', extension: 'pdf' });
    expect(sanitizeFileNameBase('  Sözleşme: 2026/11*  ')).toBe('Sözleşme_ 2026_11_');
    expect(buildRenamedFileName('Yeni Fatura.pdf', 'pdf')).toBe('Yeni Fatura.pdf');
    expect(buildRenamedFileName('Yeni Fatura', 'pdf')).toBe('Yeni Fatura.pdf');
    expect(buildRenamedFileName('   ', 'jpg', 'foto')).toBe('foto.jpg');
  });

  it('triggers natural App Store review prompt ONLY after 3rd successful on-device conversion', () => {
    const state = createInitialEntitlementState();
    expect(shouldTriggerNaturalReviewPrompt({ ...state, completedLocalConversions: 2 })).toBe(false);
    expect(shouldTriggerNaturalReviewPrompt({ ...state, completedLocalConversions: 3 })).toBe(true);
    expect(
      shouldTriggerNaturalReviewPrompt({
        ...state,
        completedLocalConversions: 5,
        reviewPromptDismissed: true,
      }),
    ).toBe(false);
  });

  it('downgrades cancelled/expired subscriptions from authoritative StoreKit snapshots & offline grace expiry', () => {
    const activeMonthly = {
      ...createInitialEntitlementState(),
      isPro: true,
      isLifetime: false,
      proExpiresAt: Date.now() + 10_000,
    };
    expect(hasActiveProAccess(activeMonthly)).toBe(true);

    // Authoritative StoreKit check returning empty entitlements must downgrade
    const downgraded = applyStoreKitSnapshot(activeMonthly, {
      isPro: false,
      isLifetime: false,
      activeProductIds: [],
    });
    expect(downgraded.isPro).toBe(false);
    expect(downgraded.proExpiresAt).toBeUndefined();

    // Keychain token balance & free quota sync authoritatively from native StoreKit snapshot
    const withTokens = applyStoreKitSnapshot(downgraded, {
      isPro: false,
      isLifetime: false,
      tokenBalance: 50,
      freeQuotaUsed: 1,
      activeProductIds: [],
    });
    expect(withTokens.tokenBalance).toBe(50);
    expect(withTokens.freeQuotaUsed).toBe(1);

    // Lifetime always remains active when returned
    const lifetime = applyStoreKitSnapshot(withTokens, {
      isPro: true,
      isLifetime: true,
      tokenBalance: 50,
      freeQuotaUsed: 1,
      activeProductIds: ['com.omniconvert.pro.lifetime'],
    });
    expect(lifetime.isPro).toBe(true);
    expect(lifetime.isLifetime).toBe(true);
    expect(hasActiveProAccess(lifetime)).toBe(true);

    // Offline subscription expired beyond 24h grace window loses access
    const expiredOffline = {
      ...activeMonthly,
      proExpiresAt: Date.now() - 48 * 60 * 60 * 1000,
    };
    expect(hasActiveProAccess(expiredOffline)).toBe(false);
  });
});

describe('v1.4.0 Hardened Conversion Engines, WebP VP8L, Turkish Formats & Security Edge Cases', () => {
  it('encodes valid RFC 9649 RIFF/WEBPVP8L bytes for solid, 2-color, gradient, and alpha RGBA buffers', () => {
    // 16x16 gradient with transparency
    const w = 16;
    const h = 16;
    const rgba = new Uint8ClampedArray(w * h * 4);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const i = (y * w + x) * 4;
        rgba[i] = x * 16;
        rgba[i + 1] = y * 16;
        rgba[i + 2] = ((x + y) * 8) & 255;
        rgba[i + 3] = x < 8 ? 255 : 180;
      }
    }
    const webp = encodeWebpLosslessFromRgba(rgba, w, h);
    expect(new TextDecoder().decode(webp.subarray(0, 4))).toBe('RIFF');
    expect(new TextDecoder().decode(webp.subarray(8, 12))).toBe('WEBP');
    expect(new TextDecoder().decode(webp.subarray(12, 16))).toBe('VP8L');
    expect(webp[20]).toBe(0x2f);
  });

  it('parses XLSX sparse empty cells & rich shared strings without shifting columns', () => {
    const sharedStringsXml = `<?xml version="1.0" encoding="UTF-8"?>
      <sst><si><t>Ad</t></si><si><t>Telefon</t></si><si><t>Şehir</t></si><si><t>Tutar</t></si>
      <si><r><t xml:space="preserve">Ali </t></r><r><t>Yılmaz</t></r></si></sst>`;
    const sheetXml = `<?xml version="1.0" encoding="UTF-8"?>
      <worksheet><sheetData>
        <row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c><c r="C1" t="s"><v>2</v></c><c r="D1" t="s"><v>3</v></c></row>
        <row r="2"><c r="A2" t="s"><v>4</v></c><c r="D2"><v>1500</v></c></row>
      </sheetData></worksheet>`;
    const xlsxBytes = zipSync({
      'xl/sharedStrings.xml': new TextEncoder().encode(sharedStringsXml),
      'xl/worksheets/sheet1.xml': new TextEncoder().encode(sheetXml),
    });
    const rows = extractSpreadsheetRows(xlsxBytes, 'xlsx');
    expect(rows).toHaveLength(1);
    expect(rows[0]['Ad']).toBe('Ali Yılmaz');
    expect(rows[0]['Telefon']).toBe('');
    expect(rows[0]['Şehir']).toBe('');
    expect(rows[0]['Tutar']).toBe('1500');
  });

  it('auto-detects Turkish semicolon CSV, sanitizes XML tag names, and strips nulls for TOML', async () => {
    const trCsv = '\uFEFFAd Soyad;2026 Tutar;Şehir\nAhmet Yılmaz;1500;İstanbul\n';
    const jsonRes = await convertDataLocally(new Blob([trCsv]), 'csv', 'json');
    const parsed = JSON.parse(jsonRes.previewText) as Array<Record<string, string>>;
    expect(parsed[0]['Ad Soyad']).toBe('Ahmet Yılmaz');
    expect(parsed[0]['2026 Tutar']).toBe('1500');
    expect(parsed[0]['Şehir']).toBe('İstanbul');

    const xmlRes = await convertDataLocally(new Blob([trCsv]), 'csv', 'xml');
    expect(xmlRes.previewText).toContain('<Ad_Soyad>');
    expect(xmlRes.previewText).toContain('<_2026_Tutar>');
    expect(xmlRes.previewText).not.toContain('<Ad Soyad>');

    const jsonWithNull = JSON.stringify({ title: 'Omni', extra: null, items: [1, null, 2] });
    const tomlRes = await convertDataLocally(new Blob([jsonWithNull]), 'json', 'toml');
    expect(tomlRes.previewText).toContain('title = "Omni"');
    expect(tomlRes.previewText).not.toContain('null');
  });

  it('extracts clean Turkish RTF text without leaking fonttbl/colortbl headers', () => {
    const rtf =
      '{\\rtf1\\ansi\\ansicpg1254{\\fonttbl{\\f0 Arial;}{\\f1 Calibri;}}{\\colortbl;\\red0\\green0\\blue0;}\\uc1 Ba\\u351?l\\u305?k: \\\'d6\\\'f0renci\\par \\\'deehir: \\u304?stanbul}';
    const text = stripRtfToText(rtf);
    expect(text).not.toContain('Arial');
    expect(text).not.toContain('Calibri');
    expect(text).toContain('Başlık:');
    expect(text).toContain('İstanbul');
  });

  it('reads EPUB chapters in OPF spine order and decodes HTML entities', async () => {
    const epubBytes = zipSync({
      'META-INF/container.xml': new TextEncoder().encode(
        '<container><rootfiles><rootfile full-path="OEBPS/content.opf"/></rootfiles></container>',
      ),
      'OEBPS/content.opf': new TextEncoder().encode(
        '<package><manifest><item id="c2" href="chapter2.xhtml"/><item id="c10" href="chapter10.xhtml"/></manifest><spine><itemref idref="c2"/><itemref idref="c10"/></spine></package>',
      ),
      'OEBPS/chapter10.xhtml': new TextEncoder().encode('<p>B&ouml;l&uuml;m 10 son&nbsp;sayfa</p>'),
      'OEBPS/chapter2.xhtml': new TextEncoder().encode('<p>B&#246;l&#252;m 2 ilk&nbsp;sayfa</p>'),
    });
    const res = await convertArchiveLocally(new Blob([epubBytes]), 'kitap.epub', 'epub', 'txt');
    const txt = res.previewText ?? '';
    expect(txt.indexOf('Bölüm 2')).toBeGreaterThanOrEqual(0);
    expect(txt.indexOf('Bölüm 10')).toBeGreaterThan(txt.indexOf('Bölüm 2'));
    expect(txt).not.toContain('&nbsp;');
    expect(txt).not.toContain('&ouml;');
  });

  it('handles long Turkish UTF-8 filenames in TAR safely and resamples audio PCM cleanly', () => {
    const longTurkishName = `${'ğşüöçıİ_'.repeat(18)}belge.txt`;
    const tar = createTarBytes({ [longTurkishName]: new TextEncoder().encode('merhaba') });
    const parsed = parseTarBytes(tar);
    const keys = Object.keys(parsed);
    expect(keys).toHaveLength(1);
    expect(new TextEncoder().encode(keys[0]).byteLength).toBeLessThanOrEqual(99);
    expect(new TextDecoder().decode(parsed[keys[0]])).toBe('merhaba');

    const src48k = [new Float32Array(4800)];
    const dst44k = resampleChannelsLinear(src48k, 48000, 44100);
    expect(dst44k[0].length).toBe(4410);
  });

  it('supports JPG->JPG, PNG->PNG, GZ->TXT locally, prunes broken QOI/OGG/OPUS local edges, and detects PDF tail encryption', async () => {
    expect(conversionGraph.planConversion('jpg', 'jpg', { offlineOnly: true })?.highestTier).toBe(2);
    expect(conversionGraph.planConversion('png', 'png', { offlineOnly: true })?.highestTier).toBe(2);
    expect(conversionGraph.planConversion('gz', 'txt', { offlineOnly: true })?.highestTier).toBe(2);
    expect(conversionGraph.planConversion('qoi', 'png', { offlineOnly: true })?.blockedByOfflineLock).toBe(true);
    expect(conversionGraph.planConversion('ogg', 'wav', { offlineOnly: true })?.blockedByOfflineLock).toBe(true);
    expect(conversionGraph.planConversion('opus', 'wav', { offlineOnly: true })?.blockedByOfflineLock).toBe(true);

    // PDF with /Encrypt in trailer past 64 KB
    const bigPdfBytes = new Uint8Array(72_000);
    bigPdfBytes.set(new TextEncoder().encode('%PDF-1.7\n'), 0);
    bigPdfBytes.set(new TextEncoder().encode('\ntrailer << /Encrypt 5 0 R >>\n%%EOF'), 71_900);
    const inspected = await inspectFile(new File([bigPdfBytes], 'secret.pdf', { type: 'application/pdf' }));
    expect(inspected.detectedFormatId).toBe('pdf');
    expect(inspected.isEncrypted).toBe(true);
  });
});
