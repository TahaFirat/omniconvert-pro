import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlignCenter,
  AlignLeft,
  AlignRight,
  ArrowDown,
  ArrowLeft,
  ArrowRight,
  ArrowUp,
  Bold,
  Check,
  ChevronLeft,
  ChevronRight,
  Eraser,
  FilePlus2,
  Italic,
  Maximize2,
  Minus,
  Pencil,
  PenLine,
  Plus,
  Redo2,
  RotateCcw,
  Search,
  Trash2,
  Type,
  Undo2,
  X,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import { useApp } from '../../application/AppContext';
import { interpolate } from '../../core/i18n';
import { RenameFileModal } from '../components/RenameFileModal';
import {
  applyPdfTextEditsLocally,
  PdfEditorSession,
  type PdfDetectedTextBlock,
  type PdfEditorPageData,
  type PdfFontFamilyKey,
  type PdfSearchMatch,
  type PdfTextAlign,
  type PdfTextPatchOp,
} from '../../infrastructure/local/pdfTextEditorEngine';

type EditorMode = 'edit' | 'add' | 'whiteout';

const TEXT_COLOR_SWATCHES = ['#111111', '#4B5563', '#1D4ED8', '#DC2626', '#15803D', '#7C3AED', '#FFFFFF'];
const BG_COLOR_SWATCHES = ['#FFFFFF', '#FDF8EE', '#F3F4F6', '#111111', 'transparent'];

function cssFontFamily(key: PdfFontFamilyKey): string {
  if (key === 'serif') return 'Georgia, "Times New Roman", serif';
  if (key === 'mono') return 'var(--font-mono)';
  return 'var(--font-sans)';
}

function makeOpId(): string {
  return `op_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
}

interface PdfEditorScreenProps {
  initialFile: File | null;
  onClose: () => void;
}

export const PdfEditorScreen: React.FC<PdfEditorScreenProps> = ({ initialFile, onClose }) => {
  const {
    dict,
    settings,
    showToast,
    consumePdfExportProAccess,
    refundPdfExportProAccess,
    recordEditedPdfResult,
  } = useApp();
  const copy = dict.pdfEditor;

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const stageContainerRef = useRef<HTMLDivElement | null>(null);
  const sessionRef = useRef<PdfEditorSession | null>(null);

  const [sourceFile, setSourceFile] = useState<File | null>(initialFile);
  const [customOutputName, setCustomOutputName] = useState<string>('');
  const [renameModalOpen, setRenameModalOpen] = useState(false);
  const [pageIndex, setPageIndex] = useState(0);
  const [pageData, setPageData] = useState<PdfEditorPageData | null>(null);
  const [loadingDoc, setLoadingDoc] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [mode, setMode] = useState<EditorMode>('edit');
  const [zoom, setZoom] = useState(1);
  const [containerWidth, setContainerWidth] = useState(360);

  // Declarative Undo / Redo Operation History
  const [historyStack, setHistoryStack] = useState<PdfTextPatchOp[][]>([[]]);
  const [historyIndex, setHistoryIndex] = useState(0);
  const ops = historyStack[historyIndex] ?? [];

  // Active editing draft (live preview while typing before committing to undo stack)
  const [activeDraft, setActiveDraft] = useState<PdfTextPatchOp | null>(null);
  const [saving, setSaving] = useState(false);
  const [confirmCloseOpen, setConfirmCloseOpen] = useState(false);

  // Find & Replace Bar
  const [searchOpen, setSearchOpen] = useState(false);
  const [findQuery, setFindQuery] = useState('');
  const [replaceQuery, setReplaceQuery] = useState('');
  const [matchCase, setMatchCase] = useState(false);
  const [matches, setMatches] = useState<PdfSearchMatch[]>([]);
  const [activeMatchIdx, setActiveMatchIdx] = useState(0);

  // Dragging state for newly added text boxes (tracks moved flag so trailing click never resets dragged coords!)
  const dragRef = useRef<{
    opId: string;
    startClientX: number;
    startClientY: number;
    origX: number;
    origY: number;
    moved: boolean;
  } | null>(null);
  const suppressNextAddedClickRef = useRef(false);
  const pageIndexRef = useRef(pageIndex);
  pageIndexRef.current = pageIndex;

  const commitOps = useCallback((nextOps: PdfTextPatchOp[]) => {
    setHistoryStack((prev) => {
      const sliced = prev.slice(0, historyIndex + 1);
      return [...sliced, nextOps];
    });
    setHistoryIndex((i) => i + 1);
  }, [historyIndex]);

  const canUndo = historyIndex > 0;
  const canRedo = historyIndex < historyStack.length - 1;

  const handleUndo = () => {
    if (!canUndo) return;
    setActiveDraft(null);
    setHistoryIndex((i) => Math.max(0, i - 1));
  };

  const handleRedo = () => {
    if (!canRedo) return;
    setActiveDraft(null);
    setHistoryIndex((i) => Math.min(historyStack.length - 1, i + 1));
  };

  // Track responsive stage width so PDF page fits cleanly edge-to-edge on any iPhone/iPad/Desktop
  useEffect(() => {
    const el = stageContainerRef.current;
    if (!el) return;
    const measure = () => {
      const w = el.clientWidth - 24;
      if (w > 120) setContainerWidth(w);
    };
    measure();
    if (typeof ResizeObserver !== 'undefined') {
      const obs = new ResizeObserver(measure);
      obs.observe(el);
      return () => obs.disconnect();
    }
    window.addEventListener('resize', measure);
    return () => window.removeEventListener('resize', measure);
  }, [sourceFile]);

  // Open & parse PDF document session when file changes
  useEffect(() => {
    let cancelled = false;
    setPageData(null);
    setLoadError(null);
    setPageIndex(0);
    setHistoryStack([[]]);
    setHistoryIndex(0);
    setActiveDraft(null);
    setMatches([]);

    const cleanupPrev = async () => {
      if (sessionRef.current) {
        await sessionRef.current.destroy();
        sessionRef.current = null;
      }
    };

    if (!sourceFile) {
      void cleanupPrev();
      return;
    }

    setLoadingDoc(true);
    void cleanupPrev()
      .then(() => PdfEditorSession.open(sourceFile))
      .then(async (session) => {
        if (cancelled) {
          await session.destroy();
          return;
        }
        sessionRef.current = session;
        const firstPage = await session.loadPage(0, 2.0);
        if (!cancelled) {
          setPageData(firstPage);
        }
      })
      .catch((err) => {
        if (!cancelled) {
          setLoadError(err instanceof Error ? err.message : 'PDF açılamadı');
        }
      })
      .finally(() => {
        if (!cancelled) setLoadingDoc(false);
      });

    return () => {
      cancelled = true;
    };
  }, [sourceFile]);

  // Dispose session cleanly on unmount
  useEffect(() => {
    return () => {
      if (sessionRef.current) {
        void sessionRef.current.destroy();
        sessionRef.current = null;
      }
    };
  }, []);

  // Load page when pageIndex changes
  useEffect(() => {
    const session = sessionRef.current;
    if (!session) return;
    let cancelled = false;
    setLoadingDoc(true);
    void session
      .loadPage(pageIndex, 2.0)
      .then((data) => {
        if (!cancelled) setPageData(data);
      })
      .catch(() => {})
      .finally(() => {
        if (!cancelled) setLoadingDoc(false);
      });
    return () => {
      cancelled = true;
    };
  }, [pageIndex]);

  // Live Find across ALL pages (excludes `pageIndex` from deps so navigating to page 2+ matches never snaps back!)
  useEffect(() => {
    if (!searchOpen || !findQuery.trim() || !sessionRef.current) {
      setMatches([]);
      setActiveMatchIdx(0);
      return;
    }
    let cancelled = false;
    const timer = window.setTimeout(() => {
      void sessionRef.current?.searchAllPages(findQuery, matchCase).then((found) => {
        if (!cancelled) {
          setMatches(found);
          setActiveMatchIdx(0);
          if (found.length > 0 && found[0].pageIndex !== pageIndexRef.current) {
            setPageIndex(found[0].pageIndex);
          }
        }
      });
    }, 180);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [searchOpen, findQuery, matchCase]);

  const handleFilePick = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (file) {
      setSourceFile(file);
    setCustomOutputName('');
    }
  };

  // Compute display scale (1.0 zoom = perfect Fit-to-Width on current screen)
  const fitScale = pageData ? Math.min(2.2, Math.max(0.35, containerWidth / Math.max(1, pageData.widthPt))) : 1;
  const displayScale = fitScale * zoom;

  // Map current page's committed ops + active draft for live WYSIWYG overlay
  const effectiveOps = useMemo(() => {
    if (!activeDraft) return ops;
    const exists = ops.some((o) => o.id === activeDraft.id);
    return exists
      ? ops.map((o) => (o.id === activeDraft.id ? activeDraft : o))
      : [...ops, activeDraft];
  }, [ops, activeDraft]);

  const pageOps = useMemo(
    () => effectiveOps.filter((o) => o.pageIndex === pageIndex),
    [effectiveOps, pageIndex],
  );

  const patchByBlockId = useMemo(() => {
    const m = new Map<string, PdfTextPatchOp>();
    for (const op of pageOps) {
      if (op.sourceBlockId) m.set(op.sourceBlockId, op);
    }
    return m;
  }, [pageOps]);

  const addedPageOps = useMemo(
    () => pageOps.filter((o) => o.kind === 'add' || !o.sourceBlockId),
    [pageOps],
  );

  const handleSelectExistingBlock = (block: PdfDetectedTextBlock) => {
    const existingOp = ops.find((o) => o.sourceBlockId === block.id);

    if (mode === 'whiteout') {
      // One-tap toggle whiteout over this block
      if (existingOp && existingOp.kind === 'whiteout') {
        commitOps(ops.filter((o) => o.id !== existingOp.id));
        setActiveDraft(null);
      } else {
        const whiteoutOp: PdfTextPatchOp = {
          id: existingOp?.id ?? makeOpId(),
          pageIndex: block.pageIndex,
          kind: 'whiteout',
          x: block.x,
          y: block.y,
          width: block.width,
          height: block.height,
          baselineOffset: block.baselineOffset,
          originalText: block.text,
          text: '',
          fontFamily: block.fontFamily,
          bold: block.bold,
          italic: block.italic,
          fontSize: block.fontSize,
          textColor: block.textColor,
          bgColor: block.bgColor,
          align: 'left',
          autoFit: true,
          sourceBlockId: block.id,
        };
        const next = existingOp
          ? ops.map((o) => (o.id === existingOp.id ? whiteoutOp : o))
          : [...ops, whiteoutOp];
        commitOps(next);
        setActiveDraft(null);
      }
      return;
    }

    // Edit mode (or clicking an already-patched block): open contextual editor pre-populated with exact font/colors!
    if (existingOp) {
      setActiveDraft({ ...existingOp, kind: existingOp.kind === 'whiteout' ? 'replace' : existingOp.kind });
      return;
    }

    setActiveDraft({
      id: makeOpId(),
      pageIndex: block.pageIndex,
      kind: 'replace',
      x: block.x,
      y: block.y,
      width: block.width,
      height: block.height,
      baselineOffset: block.baselineOffset,
      originalText: block.text,
      text: block.text,
      fontFamily: block.fontFamily,
      bold: block.bold,
      italic: block.italic,
      fontSize: Math.max(7, Math.round(block.fontSize)),
      textColor: block.textColor,
      bgColor: block.bgColor,
      align: 'left',
      autoFit: true,
      sourceBlockId: block.id,
    });
  };

  const handleStageClick = (e: React.MouseEvent<HTMLDivElement>) => {
    if (!pageData) return;
    if (e.target !== e.currentTarget) return;

    if (mode === 'add') {
      const rect = e.currentTarget.getBoundingClientRect();
      const clickX = Math.max(8, (e.clientX - rect.left) / displayScale);
      const clickY = Math.max(8, (e.clientY - rect.top) / displayScale);
      const fontSize = 14;
      const newOp: PdfTextPatchOp = {
        id: makeOpId(),
        pageIndex,
        kind: 'add',
        x: Math.min(pageData.widthPt - 80, clickX),
        y: Math.min(pageData.heightPt - 28, Math.max(4, clickY - fontSize * 0.6)),
        width: 160,
        height: fontSize * 1.3,
        baselineOffset: fontSize * 0.85,
        text: copy.newTextDefault,
        fontFamily: 'sans',
        bold: false,
        italic: false,
        fontSize,
        textColor: '#111111',
        bgColor: 'transparent',
        align: 'left',
        autoFit: false,
      };
      setActiveDraft(newOp);
      return;
    }

    if (mode === 'whiteout') {
      const rect = e.currentTarget.getBoundingClientRect();
      const clickX = Math.max(4, (e.clientX - rect.left) / displayScale);
      const clickY = Math.max(4, (e.clientY - rect.top) / displayScale);
      const patchOp: PdfTextPatchOp = {
        id: makeOpId(),
        pageIndex,
        kind: 'whiteout',
        x: Math.min(pageData.widthPt - 90, Math.max(4, clickX - 45)),
        y: Math.min(pageData.heightPt - 22, Math.max(4, clickY - 11)),
        width: 90,
        height: 22,
        baselineOffset: 16,
        text: '',
        fontFamily: 'sans',
        bold: false,
        italic: false,
        fontSize: 12,
        textColor: '#111111',
        bgColor: '#FFFFFF',
        align: 'left',
        autoFit: false,
      };
      commitOps([...ops, patchOp]);
      return;
    }

    // In Edit mode, tapping blank canvas commits current draft if changed or dismisses selection
    if (activeDraft) {
      commitDraft();
    }
  };

  const commitDraft = useCallback(() => {
    if (!activeDraft) return;
    const isUnchangedReplace =
      activeDraft.kind === 'replace' &&
      activeDraft.sourceBlockId &&
      activeDraft.text === activeDraft.originalText &&
      !ops.some((o) => o.id === activeDraft.id);

    if (isUnchangedReplace) {
      setActiveDraft(null);
      return;
    }

    if (activeDraft.kind === 'add' && !activeDraft.text.trim()) {
      commitOps(ops.filter((o) => o.id !== activeDraft.id));
      setActiveDraft(null);
      return;
    }

    const exists = ops.some((o) => o.id === activeDraft.id);
    const next = exists
      ? ops.map((o) => (o.id === activeDraft.id ? activeDraft : o))
      : [...ops, activeDraft];
    commitOps(next);
    setActiveDraft(null);
  }, [activeDraft, ops, commitOps]);

  const handleEraseActiveDraft = () => {
    if (!activeDraft) return;
    if (activeDraft.kind === 'add') {
      commitOps(ops.filter((o) => o.id !== activeDraft.id));
      setActiveDraft(null);
      return;
    }
    const whiteout: PdfTextPatchOp = {
      ...activeDraft,
      kind: 'whiteout',
      text: '',
    };
    const exists = ops.some((o) => o.id === whiteout.id);
    commitOps(exists ? ops.map((o) => (o.id === whiteout.id ? whiteout : o)) : [...ops, whiteout]);
    setActiveDraft(null);
  };

  const handleRevertActiveDraft = () => {
    if (!activeDraft) return;
    if (ops.some((o) => o.id === activeDraft.id)) {
      commitOps(ops.filter((o) => o.id !== activeDraft.id));
    }
    setActiveDraft(null);
  };

  const nudgeActiveDraft = (dx: number, dy: number) => {
    setActiveDraft((prev) => (prev ? { ...prev, x: Math.max(0, prev.x + dx), y: Math.max(0, prev.y + dy) } : null));
  };

  // Drag handlers for added/freeform boxes (commits final coords cleanly without onClick snap-back!)
  const handleAddedPointerDown = (e: React.PointerEvent, op: PdfTextPatchOp) => {
    e.stopPropagation();
    setActiveDraft((prev) => (prev && prev.id === op.id ? prev : { ...op }));
    dragRef.current = {
      opId: op.id,
      startClientX: e.clientX,
      startClientY: e.clientY,
      origX: op.x,
      origY: op.y,
      moved: false,
    };
    suppressNextAddedClickRef.current = false;
    (e.currentTarget as HTMLElement).setPointerCapture?.(e.pointerId);
  };

  const handleAddedPointerMove = (e: React.PointerEvent) => {
    const drag = dragRef.current;
    if (!drag) return;
    const dx = (e.clientX - drag.startClientX) / displayScale;
    const dy = (e.clientY - drag.startClientY) / displayScale;
    if (Math.abs(dx) < 1 && Math.abs(dy) < 1) return;
    drag.moved = true;
    const maxX = pageData ? Math.max(0, pageData.widthPt - 24) : 9999;
    const maxY = pageData ? Math.max(0, pageData.heightPt - 18) : 9999;
    const nextX = Math.min(maxX, Math.max(0, drag.origX + dx));
    const nextY = Math.min(maxY, Math.max(0, drag.origY + dy));
    setActiveDraft((prev) =>
      prev && prev.id === drag.opId ? { ...prev, x: nextX, y: nextY } : prev,
    );
  };

  const handleAddedPointerUp = () => {
    if (dragRef.current?.moved) {
      suppressNextAddedClickRef.current = true;
    }
    dragRef.current = null;
  };

  // Replace single active search match or ALL matches across the entire multi-page PDF!
  const replaceSingleMatch = (m: PdfSearchMatch) => {
    const existing = ops.find((o) => o.sourceBlockId === m.blockId);
    const currentText = existing ? existing.text : m.block.text;
    const flags = matchCase ? 'g' : 'gi';
    const escaped = findQuery.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const replaced = currentText.replace(new RegExp(escaped, flags), replaceQuery);

    const nextOp: PdfTextPatchOp = existing
      ? { ...existing, kind: 'replace', text: replaced }
      : {
          id: makeOpId(),
          pageIndex: m.pageIndex,
          kind: 'replace',
          x: m.block.x,
          y: m.block.y,
          width: m.block.width,
          height: m.block.height,
          baselineOffset: m.block.baselineOffset,
          originalText: m.block.text,
          text: replaced,
          fontFamily: m.block.fontFamily,
          bold: m.block.bold,
          italic: m.block.italic,
          fontSize: Math.max(7, Math.round(m.block.fontSize)),
          textColor: m.block.textColor,
          bgColor: m.block.bgColor,
          align: 'left',
          autoFit: true,
          sourceBlockId: m.blockId,
        };

    const next = existing ? ops.map((o) => (o.id === existing.id ? nextOp : o)) : [...ops, nextOp];
    commitOps(next);
    setActiveDraft(null);
    if (m.pageIndex !== pageIndex) setPageIndex(m.pageIndex);
  };

  const replaceAllMatches = () => {
    if (matches.length === 0 || !findQuery.trim()) return;
    const flags = matchCase ? 'g' : 'gi';
    const escaped = findQuery.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const regex = new RegExp(escaped, flags);

    let nextOps = [...ops];
    let replacedCount = 0;

    for (const m of matches) {
      const idx = nextOps.findIndex((o) => o.sourceBlockId === m.blockId);
      const currentText = idx >= 0 ? nextOps[idx].text : m.block.text;
      const updatedText = currentText.replace(regex, replaceQuery);
      if (updatedText === currentText) continue;
      replacedCount += 1;

      if (idx >= 0) {
        nextOps[idx] = { ...nextOps[idx], kind: 'replace', text: updatedText };
      } else {
        nextOps.push({
          id: makeOpId(),
          pageIndex: m.pageIndex,
          kind: 'replace',
          x: m.block.x,
          y: m.block.y,
          width: m.block.width,
          height: m.block.height,
          baselineOffset: m.block.baselineOffset,
          originalText: m.block.text,
          text: updatedText,
          fontFamily: m.block.fontFamily,
          bold: m.block.bold,
          italic: m.block.italic,
          fontSize: Math.max(7, Math.round(m.block.fontSize)),
          textColor: m.block.textColor,
          bgColor: m.block.bgColor,
          align: 'left',
          autoFit: true,
          sourceBlockId: m.blockId,
        });
      }
    }

    if (replacedCount > 0) {
      commitOps(nextOps);
      setActiveDraft(null);
      showToast(interpolate(copy.replacedAllToast, { count: replacedCount }));
    }
  };

  const handleSavePdf = async () => {
    if (!sourceFile || !sessionRef.current) return;
    // Include any live draft currently open in the bottom editor
    const finalOps = activeDraft
      ? ops.some((o) => o.id === activeDraft.id)
        ? ops.map((o) => (o.id === activeDraft.id ? activeDraft : o))
        : activeDraft.kind === 'replace' && activeDraft.text === activeDraft.originalText
          ? ops
          : [...ops, activeDraft]
      : ops;

    if (finalOps.length === 0) return;

    // Export / Save Gate: free users can open & edit freely on canvas, then use their 1 free export right, 1 token, or Unlimited on Save!
    const reservation = await consumePdfExportProAccess(() => {
      void handleSavePdf();
    });
    if (!reservation) {
      return;
    }

    setSaving(true);
    try {
      const result = await applyPdfTextEditsLocally(sessionRef.current.sourceBytes, finalOps, {
        stripMetadata: settings.defaultStripExif,
      });
      recordEditedPdfResult(sourceFile, result.blob, result.editCount, customOutputName || undefined);
      showToast(interpolate(copy.savedToast, { count: result.editCount }));
      onClose();
    } catch (err) {
      await refundPdfExportProAccess(reservation);
      showToast(err instanceof Error ? err.message : 'PDF kaydedilemedi');
    } finally {
      setSaving(false);
    }
  };

  const totalPendingEdits = effectiveOps.filter(
    (o) => !(o.kind === 'replace' && o.sourceBlockId && o.text === o.originalText && !ops.some((x) => x.id === o.id)),
  ).length;

  const handleRequestClose = () => {
    if (totalPendingEdits > 0) {
      setConfirmCloseOpen(true);
    } else {
      onClose();
    }
  };

  const activeMatch = matches[activeMatchIdx] ?? null;

  return (
    <div className="fullscreen-view fullscreen-view--flow" role="dialog" aria-modal="true" aria-label={copy.title}>
      <input
        ref={fileInputRef}
        data-testid="pdf-editor-file-input"
        type="file"
        accept=".pdf,application/pdf"
        style={{ display: 'none' }}
        onChange={handleFilePick}
      />

      {/* 1. Slim 3-Zone Native iOS Top Bar (< Kapat | Readable Title | Kaydet) */}
      <header className="fullscreen-header">
        <div className="fullscreen-header-inner" style={{ gap: 8 }}>
          <button
            type="button"
            className="nav-back-btn"
            data-testid="pdf-editor-close-btn"
            onClick={handleRequestClose}
            aria-label={dict.paywall.close}
          >
            <ChevronLeft size={22} strokeWidth={2.3} />
            <span>{dict.paywall.close}</span>
          </button>

          <div style={{ minWidth: 0, flex: 1, textAlign: 'center', padding: '0 4px' }}>
            {sourceFile ? (
              <button
                type="button"
                data-testid="pdf-editor-rename-btn"
                onClick={() => setRenameModalOpen(true)}
                aria-label={dict.queue.renameTitle}
                style={{
                  maxWidth: '100%',
                  display: 'inline-flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  gap: 5,
                  padding: '3px 8px',
                  borderRadius: 8,
                  color: 'var(--text-primary)',
                }}
              >
                <span className="truncate" style={{ fontWeight: 700, fontSize: '0.94rem' }}>
                  {customOutputName || sourceFile.name}
                </span>
                <Pencil size={13} color="var(--accent)" style={{ flexShrink: 0 }} />
              </button>
            ) : (
              <div className="truncate" style={{ fontWeight: 700, fontSize: '0.96rem', color: 'var(--text-primary)' }}>
                {copy.title}
              </div>
            )}
            {totalPendingEdits > 0 && (
              <div className="tabular" style={{ fontSize: '0.72rem', fontWeight: 600, color: 'var(--accent)' }}>
                {interpolate(copy.editCountBadge, { count: totalPendingEdits })}
              </div>
            )}
          </div>

          {sourceFile ? (
            <button
              type="button"
              className="btn btn-primary"
              data-testid="pdf-editor-save-btn"
              disabled={saving || totalPendingEdits === 0}
              onClick={() => void handleSavePdf()}
              style={{ minHeight: 38, padding: '6px 14px', fontSize: '0.86rem', borderRadius: 11, flexShrink: 0 }}
            >
              {saving ? '...' : copy.savePdf}
            </button>
          ) : (
            <div style={{ width: 64 }} />
          )}
        </div>
      </header>

      {/* 2. Mode & Compact Utility Strip (Only when a PDF is loaded) */}
      {sourceFile && (
        <div className="pdf-editor-toolbar">
          <div className="pdf-editor-toolbar-inner">
            <div className="ios-segmented" style={{ flex: 1 }}>
              {(
                [
                  ['edit', copy.modeEdit, <PenLine key="e" size={14} />],
                  ['add', copy.modeAdd, <Type key="a" size={14} />],
                  ['whiteout', copy.modeWhiteout, <Eraser key="w" size={14} />],
                ] as const
              ).map(([m, label, icon]) => (
                <button
                  key={m}
                  type="button"
                  data-testid={`pdf-mode-${m}`}
                  className={`ios-segmented-btn${mode === m ? ' is-active' : ''}`}
                  style={{ display: 'inline-flex', alignItems: 'center', justifyContent: 'center', gap: 5 }}
                  onClick={() => {
                    if (activeDraft) commitDraft();
                    setMode(m);
                  }}
                >
                  {icon}
                  <span>{label}</span>
                </button>
              ))}
            </div>
          </div>

          {/* Balanced Secondary Row: Undo / Redo / Search | Page Switcher | Zoom */}
          {pageData && (
            <div className="pdf-editor-subbar">
              <div style={{ display: 'flex', alignItems: 'center', gap: 5 }}>
                <button
                  type="button"
                  className="pdf-mini-btn"
                  disabled={!canUndo}
                  onClick={handleUndo}
                  aria-label="Undo"
                  data-testid="pdf-editor-undo-btn"
                >
                  <Undo2 size={16} />
                </button>
                <button
                  type="button"
                  className="pdf-mini-btn"
                  disabled={!canRedo}
                  onClick={handleRedo}
                  aria-label="Redo"
                  data-testid="pdf-editor-redo-btn"
                >
                  <Redo2 size={16} />
                </button>
                <button
                  type="button"
                  className={`pdf-mini-btn${searchOpen ? ' is-active' : ''}`}
                  onClick={() => setSearchOpen((v) => !v)}
                  aria-label={copy.searchFindPlaceholder}
                  data-testid="pdf-editor-search-toggle"
                >
                  <Search size={16} />
                </button>
              </div>

              <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
                {pageData.pageCount > 1 && (
                  <button
                    type="button"
                    className="pdf-mini-btn"
                    disabled={pageIndex <= 0 || loadingDoc}
                    onClick={() => {
                      if (activeDraft) commitDraft();
                      setPageIndex((p) => Math.max(0, p - 1));
                    }}
                    aria-label="Previous page"
                  >
                    <ChevronLeft size={16} />
                  </button>
                )}
                <span className="tabular" style={{ fontSize: '0.76rem', fontWeight: 700, color: 'var(--text-secondary)', padding: '0 4px' }}>
                  {pageData.pageNumber} / {pageData.pageCount}
                </span>
                {pageData.pageCount > 1 && (
                  <button
                    type="button"
                    className="pdf-mini-btn"
                    disabled={pageIndex >= pageData.pageCount - 1 || loadingDoc}
                    onClick={() => {
                      if (activeDraft) commitDraft();
                      setPageIndex((p) => Math.min(pageData.pageCount - 1, p + 1));
                    }}
                    aria-label="Next page"
                  >
                    <ChevronRight size={16} />
                  </button>
                )}
              </div>

              <div style={{ display: 'flex', alignItems: 'center', gap: 5 }}>
                <button
                  type="button"
                  className="pdf-mini-btn"
                  disabled={zoom <= 0.75}
                  onClick={() => setZoom((z) => Math.max(0.75, +(z - 0.25).toFixed(2)))}
                  aria-label="Zoom out"
                >
                  <ZoomOut size={15} />
                </button>
                <button
                  type="button"
                  className="pdf-mini-btn tabular"
                  style={{ width: 'auto', padding: '0 7px', fontSize: '0.73rem', fontWeight: 600 }}
                  onClick={() => setZoom(1)}
                  aria-label={copy.fitWidth}
                >
                  {zoom === 1 ? copy.fitWidth : `${Math.round(zoom * 100)}%`}
                </button>
                <button
                  type="button"
                  className="pdf-mini-btn"
                  disabled={zoom >= 2.25}
                  onClick={() => setZoom((z) => Math.min(2.25, +(z + 0.25).toFixed(2)))}
                  aria-label="Zoom in"
                >
                  <ZoomIn size={15} />
                </button>
              </div>
            </div>
          )}

          {/* Collapsible Find & Replace Bar */}
          {searchOpen && (
            <div className="pdf-find-bar" data-testid="pdf-find-bar">
              <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                <input
                  type="search"
                  className="input-field"
                  style={{ minHeight: 38, padding: '6px 10px', flex: 1 }}
                  placeholder={copy.searchFindPlaceholder}
                  value={findQuery}
                  onChange={(e) => setFindQuery(e.target.value)}
                  data-testid="pdf-find-input"
                />
                <button
                  type="button"
                  className={`pdf-mini-btn${matchCase ? ' is-active' : ''}`}
                  onClick={() => setMatchCase((v) => !v)}
                  style={{ width: 'auto', padding: '0 9px', fontSize: '0.78rem', fontWeight: 700 }}
                  aria-pressed={matchCase}
                >
                  {copy.matchCase}
                </button>
                <span className="tabular" style={{ fontSize: '0.75rem', color: 'var(--text-muted)', minWidth: 38, textAlign: 'center' }}>
                  {matches.length > 0 ? `${activeMatchIdx + 1}/${matches.length}` : '0'}
                </span>
                <button
                  type="button"
                  className="pdf-mini-btn"
                  disabled={matches.length < 2}
                  onClick={() => {
                    const nextIdx = (activeMatchIdx - 1 + matches.length) % matches.length;
                    setActiveMatchIdx(nextIdx);
                    if (matches[nextIdx].pageIndex !== pageIndex) setPageIndex(matches[nextIdx].pageIndex);
                  }}
                  aria-label="Previous match"
                >
                  <ChevronLeft size={16} />
                </button>
                <button
                  type="button"
                  className="pdf-mini-btn"
                  disabled={matches.length < 2}
                  onClick={() => {
                    const nextIdx = (activeMatchIdx + 1) % matches.length;
                    setActiveMatchIdx(nextIdx);
                    if (matches[nextIdx].pageIndex !== pageIndex) setPageIndex(matches[nextIdx].pageIndex);
                  }}
                  aria-label="Next match"
                >
                  <ChevronRight size={16} />
                </button>
              </div>

              <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                <input
                  type="text"
                  className="input-field"
                  style={{ minHeight: 38, padding: '6px 10px', flex: 1 }}
                  placeholder={copy.searchReplacePlaceholder}
                  value={replaceQuery}
                  onChange={(e) => setReplaceQuery(e.target.value)}
                  data-testid="pdf-replace-input"
                />
                <button
                  type="button"
                  className="btn btn-secondary"
                  style={{ minHeight: 38, padding: '6px 10px', fontSize: '0.78rem' }}
                  disabled={!activeMatch}
                  onClick={() => activeMatch && replaceSingleMatch(activeMatch)}
                  data-testid="pdf-replace-one-btn"
                >
                  {copy.replaceOne}
                </button>
                <button
                  type="button"
                  className="btn btn-primary"
                  style={{ minHeight: 38, padding: '6px 10px', fontSize: '0.78rem' }}
                  disabled={matches.length === 0}
                  onClick={replaceAllMatches}
                  data-testid="pdf-replace-all-btn"
                >
                  {copy.replaceAll}
                </button>
              </div>
            </div>
          )}
        </div>
      )}

      {/* 3. Center Interactive PDF Page Stage */}
      <div
        ref={stageContainerRef}
        className="fullscreen-body"
        style={{
          background: sourceFile ? 'var(--preview-canvas-bg)' : 'var(--bg-app)',
          overflow: 'auto',
          WebkitOverflowScrolling: 'touch',
        }}
      >
        {!sourceFile ? (
          <div className="fullscreen-body-inner" style={{ paddingTop: 28 }}>
            <button
              type="button"
              data-testid="pdf-editor-pick-btn"
              className="card"
              onClick={() => fileInputRef.current?.click()}
              style={{
                width: '100%',
                padding: '40px 22px',
                border: '1.5px dashed var(--separator-strong)',
                display: 'flex',
                flexDirection: 'column',
                alignItems: 'center',
                gap: 14,
                textAlign: 'center',
              }}
            >
              <div
                style={{
                  width: 60,
                  height: 60,
                  borderRadius: 18,
                  background: 'var(--accent-soft)',
                  color: 'var(--accent)',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                }}
              >
                <FilePlus2 size={28} />
              </div>
              <div style={{ fontWeight: 700, fontSize: '1.08rem', color: 'var(--text-primary)' }}>
                {copy.pickTitle}
              </div>
              <div style={{ fontSize: '0.86rem', color: 'var(--text-muted)', maxWidth: 330, lineHeight: 1.48 }}>
                {copy.pickSubtitle}
              </div>
              <span className="btn btn-primary" style={{ marginTop: 4, pointerEvents: 'none' }}>
                {copy.pickBtn}
              </span>
            </button>
          </div>
        ) : loadingDoc && !pageData ? (
          <div style={{ padding: 56, textAlign: 'center', fontSize: '0.92rem', color: 'var(--text-muted)' }}>
            {copy.loadingDoc}
          </div>
        ) : loadError ? (
          <div className="fullscreen-body-inner">
            <div className="card" style={{ textAlign: 'center', padding: 24, color: 'var(--red-text)' }}>
              {loadError}
            </div>
          </div>
        ) : pageData ? (
          <div
            style={{
              padding: 12,
              display: 'flex',
              justifyContent: zoom > 1 ? 'flex-start' : 'center',
              alignItems: 'flex-start',
              minHeight: '100%',
            }}
          >
            {/* Visual Page Canvas + Interactive Text Layer */}
            <div
              data-testid="pdf-editor-page-stage"
              onClick={handleStageClick}
              style={{
                position: 'relative',
                width: Math.round(pageData.widthPt * displayScale),
                height: Math.round(pageData.heightPt * displayScale),
                background: '#FFFFFF',
                borderRadius: 6,
                boxShadow: '0 8px 28px rgba(0,0,0,0.22)',
                flexShrink: 0,
                overflow: 'hidden',
                cursor: mode === 'add' ? 'crosshair' : 'default',
                userSelect: 'none',
              }}
            >
              {pageData.imageDataUrl && (
                <img
                  src={pageData.imageDataUrl}
                  alt={`PDF page ${pageData.pageNumber}`}
                  draggable={false}
                  style={{
                    position: 'absolute',
                    inset: 0,
                    width: '100%',
                    height: '100%',
                    display: 'block',
                    pointerEvents: 'none',
                  }}
                />
              )}

              {/* Detected Existing PDF Text Blocks (Tap-to-Edit / Tap-to-Whiteout / Live WYSIWYG Patch) */}
              {pageData.blocks.map((block) => {
                const patch = patchByBlockId.get(block.id);
                const isSelected = activeDraft?.sourceBlockId === block.id;
                const isSearchMatch = activeMatch?.blockId === block.id && activeMatch.pageIndex === pageIndex;

                const leftPx = (patch ? patch.x : block.x) * displayScale;
                const topPx = (patch ? patch.y : block.y) * displayScale;
                const widthPx = Math.max(14, (patch ? patch.width : block.width) * displayScale);
                const heightPx = Math.max(12, (patch ? patch.height : block.height) * displayScale);

                // Compute approximate live auto-fit visual font size
                let visualFontPx = (patch ? patch.fontSize : block.fontSize) * displayScale;
                if (patch && patch.kind === 'replace' && patch.autoFit !== false && patch.text.length > 0 && block.text.length > 0) {
                  const lenRatio = patch.text.length / Math.max(1, block.text.length);
                  if (lenRatio > 1.08) {
                    visualFontPx = Math.max(7, visualFontPx * Math.max(0.64, 1 / lenRatio));
                  }
                }

                return (
                  <button
                    key={block.id}
                    type="button"
                    data-testid={`pdf-text-block-${block.id}`}
                    onClick={(e) => {
                      e.stopPropagation();
                      handleSelectExistingBlock(block);
                    }}
                    style={{
                      position: 'absolute',
                      left: patch ? leftPx - 2 : leftPx,
                      top: patch ? topPx - 1 : topPx,
                      minWidth: patch ? widthPx + 4 : widthPx,
                      height: patch ? undefined : heightPx,
                      minHeight: patch ? heightPx + 2 : heightPx,
                      padding: patch ? '1px 2px' : 0,
                      margin: 0,
                      borderRadius: 3,
                      border: isSelected
                        ? '2px solid var(--accent)'
                        : isSearchMatch
                          ? '2px solid #F59E0B'
                          : patch
                            ? '1px solid rgba(10, 132, 255, 0.55)'
                            : mode === 'whiteout'
                              ? '1px dashed rgba(229, 57, 53, 0.45)'
                              : mode === 'edit'
                                ? '1px dashed rgba(0, 122, 255, 0.35)'
                                : 'none',
                      background: patch
                        ? patch.bgColor === 'transparent'
                          ? 'transparent'
                          : patch.bgColor
                        : isSearchMatch
                          ? 'rgba(245, 158, 11, 0.25)'
                          : isSelected
                            ? 'rgba(0, 122, 255, 0.08)'
                            : 'transparent',
                      color: patch ? patch.textColor : 'transparent',
                      fontFamily: patch ? cssFontFamily(patch.fontFamily) : undefined,
                      fontSize: `${visualFontPx}px`,
                      fontWeight: patch?.bold ? 700 : 400,
                      fontStyle: patch?.italic ? 'italic' : 'normal',
                      textAlign: patch?.align ?? 'left',
                      lineHeight: 1.2,
                      whiteSpace: 'pre',
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent:
                        patch?.align === 'center'
                          ? 'center'
                          : patch?.align === 'right'
                            ? 'flex-end'
                            : 'flex-start',
                      overflow: 'visible',
                      zIndex: isSelected ? 20 : patch ? 10 : 5,
                      pointerEvents: mode === 'add' && !patch ? 'none' : 'auto',
                    }}
                    title={block.text}
                  >
                    {patch && patch.kind === 'replace' ? patch.text : null}
                  </button>
                );
              })}

              {/* Freeform Added Text Boxes & Custom Whiteout Patches */}
              {addedPageOps.map((op) => {
                const isSelected = activeDraft?.id === op.id;
                const leftPx = op.x * displayScale;
                const topPx = op.y * displayScale;
                const widthPx = Math.max(24, op.width * displayScale);
                const heightPx = Math.max(18, op.height * displayScale);

                return (
                  <div
                    key={op.id}
                    data-testid={`pdf-added-op-${op.id}`}
                    onPointerDown={(e) => handleAddedPointerDown(e, op)}
                    onPointerMove={handleAddedPointerMove}
                    onPointerUp={handleAddedPointerUp}
                    onClick={(e) => {
                      e.stopPropagation();
                      if (suppressNextAddedClickRef.current) {
                        suppressNextAddedClickRef.current = false;
                        return;
                      }
                      setActiveDraft((prev) => (prev && prev.id === op.id ? prev : { ...op }));
                    }}
                    style={{
                      position: 'absolute',
                      left: leftPx,
                      top: topPx,
                      minWidth: widthPx,
                      minHeight: heightPx,
                      padding: '2px 4px',
                      borderRadius: 4,
                      border: isSelected
                        ? '2px solid var(--accent)'
                        : '1px dashed rgba(0, 122, 255, 0.5)',
                      background: op.bgColor === 'transparent' ? 'transparent' : op.bgColor,
                      color: op.textColor,
                      fontFamily: cssFontFamily(op.fontFamily),
                      fontSize: `${op.fontSize * displayScale}px`,
                      fontWeight: op.bold ? 700 : 400,
                      fontStyle: op.italic ? 'italic' : 'normal',
                      textAlign: op.align,
                      lineHeight: 1.22,
                      whiteSpace: 'pre-wrap',
                      cursor: 'move',
                      touchAction: 'none',
                      zIndex: isSelected ? 30 : 15,
                    }}
                  >
                    {op.kind === 'whiteout' ? '' : op.text}
                  </div>
                );
              })}
            </div>
          </div>
        ) : null}
      </div>

      {/* 4. Mobile-First Docked Bottom Contextual Property & Text Editor Bar (ZERO Overlap!) */}
      {sourceFile && pageData && (
        <footer className="pdf-editor-footer">
          {activeDraft ? (
            <div className="pdf-editor-inspector" data-testid="pdf-editor-inspector">
              {/* Top Action Row: Original Preview + Revert / Erase / Apply */}
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                <div className="truncate" style={{ fontSize: '0.76rem', color: 'var(--text-muted)', flex: 1 }}>
                  {activeDraft.originalText
                    ? `${copy.originalLabel}: "${activeDraft.originalText}"`
                    : copy.modeAdd}
                </div>
                <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
                  {activeDraft.sourceBlockId && (
                    <button
                      type="button"
                      className="pdf-mini-btn"
                      onClick={handleRevertActiveDraft}
                      title={copy.revertBtn}
                      aria-label={copy.revertBtn}
                    >
                      <RotateCcw size={15} />
                    </button>
                  )}
                  <button
                    type="button"
                    className="pdf-mini-btn"
                    style={{ background: 'var(--red-soft)', color: 'var(--red-text)' }}
                    onClick={handleEraseActiveDraft}
                    title={copy.eraseBtn}
                    aria-label={copy.eraseBtn}
                    data-testid="pdf-draft-erase-btn"
                  >
                    <Trash2 size={15} />
                  </button>
                  <button
                    type="button"
                    className="btn btn-primary"
                    style={{ minHeight: 36, padding: '6px 14px', fontSize: '0.84rem', borderRadius: 10 }}
                    onClick={commitDraft}
                    data-testid="pdf-draft-apply-btn"
                  >
                    <Check size={15} />
                    <span>{copy.applyBtn}</span>
                  </button>
                </div>
              </div>

              {/* Main Text Input (16px font prevents iOS Safari/WKWebView auto-zoom!) */}
              {activeDraft.kind !== 'whiteout' && (
                <textarea
                  rows={2}
                  className="input-field"
                  data-testid="pdf-draft-textarea"
                  placeholder={copy.textPlaceholder}
                  value={activeDraft.text}
                  onChange={(e) => setActiveDraft((prev) => (prev ? { ...prev, text: e.target.value } : null))}
                  style={{ minHeight: 54, resize: 'none', padding: '8px 12px', lineHeight: 1.35 }}
                />
              )}

              {/* Row A: Typography Controls (Fits cleanly even on 375px screens!) */}
              {activeDraft.kind !== 'whiteout' && (
                <div className="pill-strip pill-strip--fade" style={{ alignItems: 'center', gap: 6 }}>
                  <div className="pdf-prop-group">
                    {(
                      [
                        ['sans', copy.fontSans],
                        ['serif', copy.fontSerif],
                        ['mono', copy.fontMono],
                      ] as const
                    ).map(([f, lbl]) => (
                      <button
                        key={f}
                        type="button"
                        className={`pdf-prop-btn${activeDraft.fontFamily === f ? ' is-active' : ''}`}
                        onClick={() => setActiveDraft((p) => (p ? { ...p, fontFamily: f } : null))}
                      >
                        {lbl}
                      </button>
                    ))}
                  </div>

                  <div className="pdf-prop-group">
                    <button
                      type="button"
                      className="pdf-prop-btn"
                      onClick={() =>
                        setActiveDraft((p) => (p ? { ...p, fontSize: Math.max(6, p.fontSize - 1) } : null))
                      }
                      aria-label="Decrease font size"
                    >
                      <Minus size={14} />
                    </button>
                    <span className="tabular" style={{ fontSize: '0.78rem', fontWeight: 700, padding: '0 5px', color: 'var(--text-primary)' }}>
                      {Math.round(activeDraft.fontSize)}
                    </span>
                    <button
                      type="button"
                      className="pdf-prop-btn"
                      onClick={() =>
                        setActiveDraft((p) => (p ? { ...p, fontSize: Math.min(72, p.fontSize + 1) } : null))
                      }
                      aria-label="Increase font size"
                    >
                      <Plus size={14} />
                    </button>
                  </div>

                  <div className="pdf-prop-group">
                    <button
                      type="button"
                      className={`pdf-prop-btn${activeDraft.bold ? ' is-active' : ''}`}
                      onClick={() => setActiveDraft((p) => (p ? { ...p, bold: !p.bold } : null))}
                      aria-label="Bold"
                      aria-pressed={activeDraft.bold}
                    >
                      <Bold size={14} />
                    </button>
                    <button
                      type="button"
                      className={`pdf-prop-btn${activeDraft.italic ? ' is-active' : ''}`}
                      onClick={() => setActiveDraft((p) => (p ? { ...p, italic: !p.italic } : null))}
                      aria-label="Italic"
                      aria-pressed={activeDraft.italic}
                    >
                      <Italic size={14} />
                    </button>
                  </div>

                  <div className="pdf-prop-group">
                    {(
                      [
                        ['left', <AlignLeft key="l" size={14} />],
                        ['center', <AlignCenter key="c" size={14} />],
                        ['right', <AlignRight key="r" size={14} />],
                      ] as const
                    ).map(([al, icon]) => (
                      <button
                        key={al}
                        type="button"
                        className={`pdf-prop-btn${activeDraft.align === al ? ' is-active' : ''}`}
                        onClick={() => setActiveDraft((p) => (p ? { ...p, align: al as PdfTextAlign } : null))}
                        aria-label={`Align ${al}`}
                      >
                        {icon}
                      </button>
                    ))}
                  </div>
                </div>
              )}

              {/* Row B: Auto-Fit, Auto-Sampled Colors & Precision Position Nudge */}
              <div className="pill-strip pill-strip--fade" style={{ alignItems: 'center', gap: 6 }}>
                {activeDraft.kind === 'replace' && (
                  <button
                    type="button"
                    className={`pdf-prop-pill${activeDraft.autoFit !== false ? ' is-active' : ''}`}
                    onClick={() => setActiveDraft((p) => (p ? { ...p, autoFit: p.autoFit === false } : null))}
                  >
                    <Maximize2 size={13} />
                    <span>{copy.autoFit}</span>
                  </button>
                )}

                {activeDraft.kind !== 'whiteout' && (
                  <div className="pdf-prop-group" style={{ padding: '4px 6px', gap: 5 }}>
                    {Array.from(new Set([activeDraft.textColor, ...TEXT_COLOR_SWATCHES])).map((hex) => (
                      <button
                        key={`tc-${hex}`}
                        type="button"
                        onClick={() => setActiveDraft((p) => (p ? { ...p, textColor: hex } : null))}
                        aria-label={`Text color ${hex}`}
                        style={{
                          width: 22,
                          height: 22,
                          borderRadius: '50%',
                          background: hex,
                          border:
                            activeDraft.textColor.toLowerCase() === hex.toLowerCase()
                              ? '2.5px solid var(--accent)'
                              : '1px solid var(--separator-strong)',
                          flexShrink: 0,
                        }}
                      />
                    ))}
                  </div>
                )}

                <div className="pdf-prop-group" style={{ padding: '4px 6px', gap: 5 }}>
                  {Array.from(new Set([activeDraft.bgColor, ...BG_COLOR_SWATCHES])).map((hex) => (
                    <button
                      key={`bg-${hex}`}
                      type="button"
                      onClick={() => setActiveDraft((p) => (p ? { ...p, bgColor: hex } : null))}
                      aria-label={`Background ${hex}`}
                      style={{
                        width: 22,
                        height: 22,
                        borderRadius: 6,
                        background: hex === 'transparent' ? 'transparent' : hex,
                        backgroundImage:
                          hex === 'transparent'
                            ? 'linear-gradient(45deg, #ccc 25%, transparent 25%, transparent 75%, #ccc 75%), linear-gradient(45deg, #ccc 25%, transparent 25%, transparent 75%, #ccc 75%)'
                            : undefined,
                        backgroundSize: hex === 'transparent' ? '8px 8px' : undefined,
                        backgroundPosition: hex === 'transparent' ? '0 0, 4px 4px' : undefined,
                        border:
                          activeDraft.bgColor.toLowerCase() === hex.toLowerCase()
                            ? '2.5px solid var(--accent)'
                            : '1px solid var(--separator-strong)',
                        flexShrink: 0,
                      }}
                    />
                  ))}
                </div>

                <div className="pdf-prop-group" aria-label={copy.dragHint}>
                  <button type="button" className="pdf-prop-btn" onClick={() => nudgeActiveDraft(-2, 0)} aria-label="Left">
                    <ArrowLeft size={14} />
                  </button>
                  <button type="button" className="pdf-prop-btn" onClick={() => nudgeActiveDraft(0, -2)} aria-label="Up">
                    <ArrowUp size={14} />
                  </button>
                  <button type="button" className="pdf-prop-btn" onClick={() => nudgeActiveDraft(0, 2)} aria-label="Down">
                    <ArrowDown size={14} />
                  </button>
                  <button type="button" className="pdf-prop-btn" onClick={() => nudgeActiveDraft(2, 0)} aria-label="Right">
                    <ArrowRight size={14} />
                  </button>
                </div>
              </div>
            </div>
          ) : (
            <div style={{ maxWidth: 720, margin: '0 auto', textAlign: 'center', fontSize: '0.8rem', color: 'var(--text-muted)', lineHeight: 1.4 }}>
              {pageData.blocks.length === 0 && mode === 'edit'
                ? copy.scannedNotice
                : mode === 'edit'
                  ? interpolate(copy.tapHintEdit, { count: pageData.blocks.length })
                  : mode === 'add'
                    ? copy.tapHintAdd
                    : copy.tapHintWhiteout}
            </div>
          )}
        </footer>
      )}

      {/* Unsaved Edits Confirmation Dialog */}
      {confirmCloseOpen && (
        <div
          className="modal-backdrop"
          role="alertdialog"
          aria-modal="true"
          onClick={(e) => {
            if (e.target === e.currentTarget) setConfirmCloseOpen(false);
          }}
        >
          <div className="modal-sheet" style={{ maxWidth: 400 }}>
            <div className="modal-sheet-header">
              <div className="sheet-grabber" />
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                <span style={{ fontWeight: 700, fontSize: '1.02rem' }}>{copy.title}</span>
                <button type="button" className="icon-btn" onClick={() => setConfirmCloseOpen(false)} aria-label={copy.cancelBtn}>
                  <X size={18} />
                </button>
              </div>
            </div>
            <div className="modal-sheet-body">
              <p style={{ margin: 0, fontSize: '0.9rem', color: 'var(--text-secondary)', lineHeight: 1.48 }}>
                {interpolate(copy.unsavedConfirm, { count: totalPendingEdits })}
              </p>
              <div className="grid-2">
                <button type="button" className="btn btn-secondary" onClick={() => setConfirmCloseOpen(false)}>
                  {copy.cancelBtn}
                </button>
                <button
                  type="button"
                  className="btn btn-danger"
                  onClick={() => {
                    setConfirmCloseOpen(false);
                    onClose();
                  }}
                >
                  {dict.paywall.close}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
      <RenameFileModal
        fileName={renameModalOpen && sourceFile ? customOutputName || sourceFile.name : null}
        onClose={() => setRenameModalOpen(false)}
        onConfirm={(newName) => {
          setCustomOutputName(newName);
          showToast(dict.queue.renamedToast);
        }}
      />
    </div>
  );
};
