import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { App as CapApp } from '@capacitor/app';
import { StatusBar, Style } from '@capacitor/status-bar';
import {
  DICTIONARIES,
  detectDefaultLocale,
  interpolate,
  type Dictionary,
  type LocaleCode,
} from '../core/i18n';
import { MONETIZATION_CONFIG } from '../core/constants';
import { OmniError } from '../core/errors';
import { buildRenamedFileName, splitFileName } from '../core/fileNameUtils';
import {
  type EntitlementState,
  type StoreProductMetaMap,
  type StoreProductPriceMap,
} from '../domain/entities/billing';
import type { FileInspectionResult } from '../domain/entities/format';
import {
  DEFAULT_CONVERSION_OPTIONS,
  type ConversionHistoryRecord,
  type ConversionJob,
  type ConversionOptions,
} from '../domain/entities/job';
import type { ConversionPreset } from '../domain/entities/preset';
import type { GuidedToolId } from '../domain/tools/toolCatalog';
import { conversionGraph } from '../domain/graph/conversionGraph';
import { inspectFile } from '../domain/inspector/magicByteInspector';
import { networkGuard } from '../infrastructure/cloud/networkGuard';
import { bundleFilesAsZip } from '../infrastructure/local/localArchiveConverter';
import { mergeMixedToPdfLocally } from '../infrastructure/local/localPdfConverter';
import { getPdfPageCount } from '../infrastructure/local/pdfPreviewEngine';
import {
  isNativeIos,
  OmniBilling,
  OmniNativeEngine,
  shareOrDownloadOutput,
  triggerHapticImpact,
  triggerHapticNotification,
} from '../infrastructure/native/omniNativeBridge';
import {
  localDb,
  type PersistedSettings,
  type ThemeMode,
} from '../infrastructure/storage/localDb';
import {
  applyStoreKitSnapshot,
  fetchStoreKitProductMeta,
  getBatchLimit,
  getPresetLimit,
  hasActiveProAccess,
  purchaseIapProduct,
  refundExportAccessNativeAware,
  reserveExportAccessNativeAware,
  restoreStorePurchases,
  shouldTriggerNaturalReviewPrompt,
  syncSilentEntitlements,
  type ExportReservation,
} from './billingService';
import { buildOutputFileName, runConversionJob } from './conversionOrchestrator';

export type ActiveTab = 'convert' | 'queue' | 'history' | 'settings';
export type PaywallContext = 'default' | 'export_ready' | 'pdf_save' | 'onboarding';

export interface ActiveWorkspaceState {
  toolId: GuidedToolId;
  target?: string;
  options?: Partial<ConversionOptions>;
}

export interface SelectedInputItem {
  id: string;
  file: File;
  inspection: FileInspectionResult;
  pageCount?: number;
  thumbUrl?: string;
}

interface AppContextValue {
  activeTab: ActiveTab;
  setActiveTab: (tab: ActiveTab) => void;
  activeWorkspace: ActiveWorkspaceState | null;
  openWorkspace: (workspace: ActiveWorkspaceState) => void;
  closeWorkspace: () => void;
  pdfEditorOpen: boolean;
  pdfEditorFile: File | null;
  openPdfEditor: (file?: File | null) => void;
  closePdfEditor: () => void;
  consumePdfExportProAccess: (onUnlockedAfterPurchase?: () => void) => Promise<ExportReservation | null>;
  refundPdfExportProAccess: (reservation: ExportReservation) => Promise<void>;
  unlockJobExport: (jobId: string, onUnlockedAfterPurchase?: () => void) => Promise<boolean>;
  recordEditedPdfResult: (
    sourceFile: File,
    editedBlob: Blob,
    editCount: number,
    customOutputName?: string,
  ) => void;
  hasFullscreenOverlay: boolean;
  registerOverlay: () => () => void;
  toastMessage: string | null;
  showToast: (msg: string) => void;
  paywallOpen: boolean;
  paywallContext: PaywallContext;
  setPaywallOpen: (open: boolean, context?: PaywallContext) => void;
  onboardingOpen: boolean;
  dismissOnboarding: (openPlans?: boolean) => void;
  reviewPromptVisible: boolean;
  dismissReviewPrompt: (rateNow: boolean) => void;

  settings: PersistedSettings;
  dict: Dictionary;
  toggleOfflineOnlyMode: () => void;
  setDefaultStripExif: (val: boolean) => void;
  setTheme: (theme: ThemeMode) => void;
  setLocale: (locale: LocaleCode) => void;

  selectedInputs: SelectedInputItem[];
  addFiles: (files: File[]) => Promise<SelectedInputItem[]>;
  renameSelectedInput: (id: string, newFullName: string) => void;
  removeSelectedInput: (id: string) => void;
  moveSelectedInput: (id: string, direction: 'up' | 'down') => void;
  clearSelectedInputs: () => void;

  pendingPresetLaunch: ConversionPreset | null;
  launchCustomPreset: (preset: ConversionPreset) => void;
  consumePendingPresetLaunch: () => void;

  jobs: ConversionJob[];
  activeJobsCount: number;
  enqueueAndRun: (params: {
    targetFormat: string;
    options: ConversionOptions;
    allowCloudOverride?: boolean;
  }) => Promise<boolean>;
  cancelJob: (jobId: string) => void;
  retryJob: (jobId: string) => void;
  renameJobOutput: (jobId: string, newFullName: string) => void;
  clearCompletedJobs: () => void;
  bundleCompletedAsZip: () => Promise<void>;

  history: ConversionHistoryRecord[];
  clearHistory: () => void;
  deleteHistoryItems: (ids: string[]) => void;
  customPresets: ConversionPreset[];
  saveCustomPreset: (name: string, targetFormat: string, options: ConversionOptions) => void;
  deleteCustomPreset: (id: string) => void;

  entitlements: EntitlementState;
  storePrices: StoreProductPriceMap;
  storeProductMeta: StoreProductMetaMap;
  refreshStorePrices: () => Promise<void>;
  buyProduct: (
    productId: string,
  ) => Promise<{ purchased: boolean; cancelled?: boolean; pending?: boolean; errorMessage?: string }>;
  restorePurchases: () => Promise<{ restored: boolean; errorMessage?: string }>;
  manageSubscriptions: () => Promise<void>;
  cacheBytes: number;
  clearTempCache: () => Promise<void>;
  resetAllLocalData: () => Promise<void>;
}

const AppContext = createContext<AppContextValue | null>(null);

function makeId(prefix: string): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `${prefix}_${crypto.randomUUID()}`;
  }
  return `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
}

function resolveEffectiveTheme(theme: ThemeMode): 'light' | 'dark' | 'amoled' {
  if (theme === 'system') {
    if (typeof window !== 'undefined' && window.matchMedia?.('(prefers-color-scheme: light)').matches) {
      return 'light';
    }
    return 'dark';
  }
  return theme;
}

const MERGEABLE_PDF_IMAGE_FORMATS = new Set(['pdf', 'png', 'jpg', 'webp', 'bmp', 'heic', 'heif', 'tiff', 'svg']);
const PREVIEWABLE_IMG_FORMATS = new Set(['png', 'jpg', 'webp', 'bmp', 'gif', 'ico', 'svg']);

async function buildSelectedItem(file: File): Promise<SelectedInputItem> {
  const inspection = await inspectFile(file);
  let pageCount: number | undefined;
  let thumbUrl: string | undefined;

  if (inspection.detectedFormatId === 'pdf') {
    pageCount = await getPdfPageCount(file);
  } else if (
    typeof URL !== 'undefined' &&
    typeof URL.createObjectURL === 'function' &&
    (file.type.startsWith('image/') || PREVIEWABLE_IMG_FORMATS.has(inspection.detectedFormatId))
  ) {
    thumbUrl = URL.createObjectURL(file);
  }

  return {
    id: makeId('in'),
    file,
    inspection,
    pageCount,
    thumbUrl,
  };
}

function revokeThumb(item: SelectedInputItem): void {
  if (item.thumbUrl && typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
    URL.revokeObjectURL(item.thumbUrl);
  }
}

export const AppProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [activeTab, setActiveTab] = useState<ActiveTab>('convert');
  const [activeWorkspace, setActiveWorkspace] = useState<ActiveWorkspaceState | null>(null);
  const [pdfEditorOpen, setPdfEditorOpen] = useState(false);
  const [pdfEditorFile, setPdfEditorFile] = useState<File | null>(null);

  const openPdfEditor = useCallback((file?: File | null) => {
    setActiveWorkspace(null);
    setPdfEditorFile(file ?? null);
    setPdfEditorOpen(true);
  }, []);

  const closePdfEditor = useCallback(() => {
    setPdfEditorOpen(false);
    setPdfEditorFile(null);
  }, []);

  const openWorkspace = useCallback((workspace: ActiveWorkspaceState) => {
    if (workspace.toolId === 'pdf-edit') {
      setActiveWorkspace(null);
      setPdfEditorFile(null);
      setPdfEditorOpen(true);
      return;
    }
    setActiveWorkspace(workspace);
  }, []);
  const closeWorkspace = useCallback(() => {
    setActiveWorkspace(null);
  }, []);
  const [overlayCount, setOverlayCount] = useState(0);
  const registerOverlay = useCallback(() => {
    setOverlayCount((c) => c + 1);
    return () => setOverlayCount((c) => Math.max(0, c - 1));
  }, []);
  const [settings, setSettings] = useState<PersistedSettings>(() =>
    localDb.loadSettings(detectDefaultLocale()),
  );
  const [selectedInputs, setSelectedInputs] = useState<SelectedInputItem[]>([]);
  const [pendingPresetLaunch, setPendingPresetLaunch] = useState<ConversionPreset | null>(null);
  const [jobs, setJobs] = useState<ConversionJob[]>([]);
  const [history, setHistory] = useState<ConversionHistoryRecord[]>(() => localDb.loadHistory());
  const [customPresets, setCustomPresets] = useState<ConversionPreset[]>(() =>
    localDb.loadCustomPresets(),
  );
  const [entitlements, setEntitlements] = useState<EntitlementState>(() =>
    localDb.loadEntitlements(),
  );
  const [storePrices, setStorePrices] = useState<StoreProductPriceMap>({});
  const [storeProductMeta, setStoreProductMeta] = useState<StoreProductMetaMap>({});
  const [toastMessage, setToastMessage] = useState<string | null>(null);
  const [paywallOpen, setPaywallOpen] = useState(false);
  const [paywallContext, setPaywallContext] = useState<PaywallContext>('default');
  const [onboardingOpen, setOnboardingOpen] = useState<boolean>(() => {
    const initEnt = localDb.loadEntitlements();
    return !localDb.hasSeenOnboarding() && !hasActiveProAccess(initEnt) && initEnt.tokenBalance === 0;
  });
  const [reviewPromptVisible, setReviewPromptVisible] = useState(false);
  const [cacheBytes, setCacheBytes] = useState<number>(() => localDb.estimateStorageBytes());

  const abortMapRef = useRef<Map<string, AbortController>>(new Map());
  const toastTimerRef = useRef<number | null>(null);
  const entitlementsRef = useRef(entitlements);
  entitlementsRef.current = entitlements;
  const jobsRef = useRef(jobs);
  jobsRef.current = jobs;
  const pendingAfterPurchaseRef = useRef<(() => void) | null>(null);

  const setPaywallOpenSafe = useCallback((open: boolean, context?: PaywallContext) => {
    if (open) {
      setPaywallContext(context ?? 'default');
    } else {
      pendingAfterPurchaseRef.current = null;
    }
    setPaywallOpen(open);
  }, []);

  const dismissOnboarding = useCallback((openPlans = false) => {
    localDb.markOnboardingSeen();
    setOnboardingOpen(false);
    if (openPlans) {
      setPaywallContext('onboarding');
      setPaywallOpen(true);
    }
  }, []);

  const dict = DICTIONARIES[settings.locale] ?? DICTIONARIES.tr;

  const showToast = useCallback((msg: string) => {
    setToastMessage(msg);
    if (toastTimerRef.current) window.clearTimeout(toastTimerRef.current);
    toastTimerRef.current = window.setTimeout(() => setToastMessage(null), 3400);
  }, []);

  const commitEntitlements = useCallback((next: EntitlementState) => {
    entitlementsRef.current = next;
    setEntitlements(next);
    localDb.saveEntitlements(next);
  }, []);

  const refreshCacheBytes = useCallback(async () => {
    let total = localDb.estimateStorageBytes();
    if (isNativeIos()) {
      try {
        const res = await OmniNativeEngine.getTempCacheSize();
        total += res.totalBytes ?? 0;
      } catch {
        // Non-fatal
      }
    }
    setCacheBytes(total);
  }, []);

  const refreshStorePrices = useCallback(async () => {
    const meta = await fetchStoreKitProductMeta(settings.locale);
    setStoreProductMeta(meta);
    const prices: StoreProductPriceMap = {};
    for (const [id, info] of Object.entries(meta)) {
      prices[id] = info.displayPrice;
    }
    setStorePrices(prices);
  }, [settings.locale]);

  const runSilentEntitlementSync = useCallback(async () => {
    const synced = await syncSilentEntitlements(entitlementsRef.current);
    if (
      synced.isPro !== entitlementsRef.current.isPro ||
      synced.isLifetime !== entitlementsRef.current.isLifetime ||
      synced.hasActiveSubscription !== entitlementsRef.current.hasActiveSubscription ||
      synced.hasLegacySubscription !== entitlementsRef.current.hasLegacySubscription ||
      synced.proExpiresAt !== entitlementsRef.current.proExpiresAt ||
      synced.tokenBalance !== entitlementsRef.current.tokenBalance ||
      synced.freeQuotaUsed !== entitlementsRef.current.freeQuotaUsed
    ) {
      commitEntitlements(synced);
      if (hasActiveProAccess(synced) || synced.tokenBalance > 0) {
        setOnboardingOpen(false);
      }
    }
  }, [commitEntitlements]);

  useEffect(() => {
    void refreshStorePrices();
    void runSilentEntitlementSync();
    void refreshCacheBytes();
  }, [refreshStorePrices, runSilentEntitlementSync, refreshCacheBytes]);

  useEffect(() => {
    networkGuard.setOfflineLocked(settings.offlineOnlyMode);
    localDb.saveSettings(settings);
  }, [settings]);

  useEffect(() => {
    const effective = resolveEffectiveTheme(settings.theme);
    document.documentElement.setAttribute('data-theme', effective);
    const bgHex = effective === 'light' ? '#F2F2F7' : effective === 'amoled' ? '#000000' : '#09090B';
    document.documentElement.style.backgroundColor = bgHex;
    const metaTheme = document.querySelector('meta[name="theme-color"]');
    if (metaTheme) {
      metaTheme.setAttribute('content', bgHex);
    }
    if (isNativeIos()) {
      void OmniNativeEngine.setNativeAppearance({ theme: settings.theme }).catch(() => {});
      void StatusBar.setStyle({
        style: effective === 'light' ? Style.Light : Style.Dark,
      }).catch(() => {});
    }
  }, [settings.theme]);

  useEffect(() => {
    if (!isNativeIos()) return;

    const drainSharedInbox = () => {
      void OmniNativeEngine.getSharedInboxFiles()
        .then(async ({ files, skippedLargeCount }) => {
          if (skippedLargeCount && skippedLargeCount > 0) {
            showToast(interpolate(dict.queue.skippedLargeInbox, { count: skippedLargeCount }));
          }
          if (!files || files.length === 0) return;
          const convertedFiles: File[] = files.map((f) => {
            const bin = atob(f.base64Data);
            const arr = new Uint8Array(bin.length);
            for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
            return new File([arr], f.name, { type: f.mime });
          });
          const inspected = await Promise.all(convertedFiles.map(buildSelectedItem));
          setSelectedInputs((prev) => [...prev, ...inspected]);
          setActiveTab('convert');
        })
        .catch(() => {});
    };

    // Cold start: sweep stale temp files AND immediately check Open-In shared inbox!
    void OmniNativeEngine.cleanupTempWorkspace()
      .then(() => refreshCacheBytes())
      .catch(() => {});
    drainSharedInbox();

    const appListenerPromise = CapApp.addListener('appStateChange', ({ isActive }) => {
      if (isActive) {
        drainSharedInbox();
        void runSilentEntitlementSync();
        void refreshCacheBytes();
      }
    });

    const billingListenerPromise = OmniBilling.addListener('entitlementsUpdated', (snapshot) => {
      const next = applyStoreKitSnapshot(entitlementsRef.current, snapshot);
      commitEntitlements(next);
    }).catch(() => null);

    return () => {
      void appListenerPromise.then((l) => l.remove());
      void billingListenerPromise.then((l) => l?.remove());
    };
  }, [commitEntitlements, dict.queue.skippedLargeInbox, refreshCacheBytes, runSilentEntitlementSync, showToast]);

  const toggleOfflineOnlyMode = useCallback(() => {
    void triggerHapticImpact('medium');
    setSettings((prev) => ({ ...prev, offlineOnlyMode: !prev.offlineOnlyMode }));
  }, []);

  const setDefaultStripExif = useCallback((val: boolean) => {
    setSettings((prev) => ({ ...prev, defaultStripExif: val }));
  }, []);

  const setTheme = useCallback((theme: ThemeMode) => {
    setSettings((prev) => ({ ...prev, theme }));
  }, []);

  const setLocale = useCallback((locale: LocaleCode) => {
    setSettings((prev) => ({ ...prev, locale }));
  }, []);

  const addFiles = useCallback(async (files: File[]): Promise<SelectedInputItem[]> => {
    if (files.length === 0) return [];
    const inspected = await Promise.all(files.map(buildSelectedItem));
    setSelectedInputs((prev) => [...prev, ...inspected]);
    void triggerHapticImpact('light');
    return inspected;
  }, []);

  const renameSelectedInput = useCallback(
    (id: string, newFullName: string) => {
      setSelectedInputs((prev) =>
        prev.map((item) => {
          if (item.id !== id) return item;
          const origExt = splitFileName(item.file.name).extension || item.inspection.detectedFormatId;
          const finalName = buildRenamedFileName(newFullName, origExt, splitFileName(item.file.name).baseName);
          const renamedFile = new File([item.file], finalName, {
            type: item.file.type,
            lastModified: item.file.lastModified,
          });
          return {
            ...item,
            file: renamedFile,
            inspection: {
              ...item.inspection,
              fileName: finalName,
            },
          };
        }),
      );
      showToast(dict.queue.renamedToast);
    },
    [dict.queue.renamedToast, showToast],
  );

  const removeSelectedInput = useCallback((id: string) => {
    setSelectedInputs((prev) => {
      const target = prev.find((i) => i.id === id);
      if (target) revokeThumb(target);
      return prev.filter((item) => item.id !== id);
    });
  }, []);

  const moveSelectedInput = useCallback((id: string, direction: 'up' | 'down') => {
    setSelectedInputs((prev) => {
      const idx = prev.findIndex((i) => i.id === id);
      if (idx === -1) return prev;
      const swapIdx = direction === 'up' ? idx - 1 : idx + 1;
      if (swapIdx < 0 || swapIdx >= prev.length) return prev;
      const next = [...prev];
      const [moved] = next.splice(idx, 1);
      next.splice(swapIdx, 0, moved);
      return next;
    });
    void triggerHapticImpact('light');
  }, []);

  const clearSelectedInputs = useCallback(() => {
    setSelectedInputs((prev) => {
      prev.forEach(revokeThumb);
      return [];
    });
  }, []);

  const launchCustomPreset = useCallback((preset: ConversionPreset) => {
    setActiveTab('convert');
    setActiveWorkspace({
      toolId: 'universal',
      target: preset.targetFormat,
      options: preset.options,
    });
  }, []);

  const consumePendingPresetLaunch = useCallback(() => {
    setPendingPresetLaunch(null);
  }, []);

  const appendHistory = useCallback((record: ConversionHistoryRecord) => {
    setHistory((prev) => {
      const next = [record, ...prev].slice(0, 250);
      localDb.saveHistory(next);
      setCacheBytes(localDb.estimateStorageBytes());
      return next;
    });
  }, []);

  const executeJobInternal = useCallback(
    async (job: ConversionJob, _batchSize: number) => {
      const controller = new AbortController();
      abortMapRef.current.set(job.id, controller);

      setJobs((prev) =>
        prev.map((j) => (j.id === job.id ? { ...j, status: 'running', progress: 5 } : j)),
      );

      try {
        const res = await runConversionJob(job, controller.signal, {
          onProgress: (progress, stageLabel, etaSeconds) => {
            setJobs((prev) =>
              prev.map((j) =>
                j.id === job.id ? { ...j, progress, stageLabel, etaSeconds } : j,
              ),
            );
          },
        });

        const unlockedImmediately = hasActiveProAccess(entitlementsRef.current);

        setJobs((prev) =>
          prev.map((j) =>
            j.id === job.id
              ? {
                  ...j,
                  status: 'completed',
                  progress: 100,
                  completedAt: Date.now(),
                  output: res.output,
                  cloudWiped: res.cloudWiped,
                  exportUnlocked: unlockedImmediately,
                }
              : j,
          ),
        );

        appendHistory({
          id: job.id,
          timestamp: Date.now(),
          sourceFileName: job.file.name,
          sourceFormat: job.inspection.detectedFormatId,
          targetFormat: job.targetFormat,
          sourceBytes: job.file.size,
          outputBytes: res.output.sizeBytes,
          tier: job.plan.highestTier,
          stepsChain: [job.plan.sourceFormat, ...job.plan.steps.map((s) => s.target)],
          status: 'completed',
          durationMs: res.durationMs,
          strippedExif: job.options.stripExif,
        });

        const nextEnt: EntitlementState = {
          ...entitlementsRef.current,
          completedLocalConversions: entitlementsRef.current.completedLocalConversions + 1,
        };
        commitEntitlements(nextEnt);
        if (shouldTriggerNaturalReviewPrompt(nextEnt)) {
          setReviewPromptVisible(true);
        }
        void triggerHapticNotification('success');
      } catch (err) {
        const isCancel = err instanceof OmniError && err.code === 'JOB_CANCELLED';
        const errCode = err instanceof OmniError ? err.code : 'CONVERSION_ERROR';
        const errMsg = err instanceof Error ? err.message : 'Unexpected conversion error';

        setJobs((prev) =>
          prev.map((j) =>
            j.id === job.id
              ? {
                  ...j,
                  status: isCancel ? 'cancelled' : 'failed',
                  errorCode: errCode,
                  errorMessage: errMsg,
                }
              : j,
          ),
        );

        appendHistory({
          id: job.id,
          timestamp: Date.now(),
          sourceFileName: job.file.name,
          sourceFormat: job.inspection.detectedFormatId,
          targetFormat: job.targetFormat,
          sourceBytes: job.file.size,
          outputBytes: 0,
          tier: job.plan.highestTier,
          stepsChain: [job.plan.sourceFormat, ...job.plan.steps.map((s) => s.target)],
          status: isCancel ? 'cancelled' : 'failed',
          durationMs: 0,
          strippedExif: job.options.stripExif,
        });

        void triggerHapticNotification(isCancel ? 'warning' : 'error');
      } finally {
        abortMapRef.current.delete(job.id);
      }
    },
    [appendHistory, commitEntitlements],
  );

  const executeMergedPdfJobInternal = useCallback(
    async (
      jobId: string,
      sources: Array<{ file: File; formatId: string }>,
      options: ConversionOptions,
    ): Promise<boolean> => {
      const hasAnyPdf = sources.some((s) => s.formatId === 'pdf');
      const totalBytes = sources.reduce((sum, item) => sum + item.file.size, 0);
      setJobs((prev) =>
        prev.map((j) => (j.id === jobId ? { ...j, status: 'running', progress: 25 } : j)),
      );

      try {
        const start = performance.now();
        const res = await mergeMixedToPdfLocally(
          sources.map((item) => ({ blob: item.file, formatId: item.formatId })),
          options,
        );
        const fileName = buildOutputFileName(
          `birlesik_${sources.length}_dosya`,
          'pdf',
          options.customOutputName,
        );
        const unlockedImmediately = hasActiveProAccess(entitlementsRef.current);
        setJobs((prev) =>
          prev.map((j) =>
            j.id === jobId
              ? {
                  ...j,
                  status: 'completed',
                  progress: 100,
                  completedAt: Date.now(),
                  exportUnlocked: unlockedImmediately,
                  output: {
                    fileName,
                    mime: res.mime,
                    formatId: 'pdf',
                    sizeBytes: res.blob.size,
                    blob: res.blob,
                  },
                }
              : j,
          ),
        );
        appendHistory({
          id: jobId,
          timestamp: Date.now(),
          sourceFileName: `${sources.length} dosya (${hasAnyPdf ? 'PDF' : 'Görsel'})`,
          sourceFormat: hasAnyPdf ? 'pdf' : sources[0].formatId,
          targetFormat: 'pdf',
          sourceBytes: totalBytes,
          outputBytes: res.blob.size,
          tier: 2,
          stepsChain: [hasAnyPdf ? 'pdf' : sources[0].formatId, 'pdf'],
          status: 'completed',
          durationMs: Math.round(performance.now() - start),
          strippedExif: options.stripExif,
        });
        const nextEnt: EntitlementState = {
          ...entitlementsRef.current,
          completedLocalConversions: entitlementsRef.current.completedLocalConversions + 1,
        };
        commitEntitlements(nextEnt);
        if (shouldTriggerNaturalReviewPrompt(nextEnt)) {
          setReviewPromptVisible(true);
        }
        void triggerHapticNotification('success');
        return true;
      } catch (err) {
        setJobs((prev) =>
          prev.map((j) =>
            j.id === jobId
              ? {
                  ...j,
                  status: 'failed',
                  errorMessage: err instanceof Error ? err.message : 'PDF birleştirme başarısız oldu',
                }
              : j,
          ),
        );
        void triggerHapticNotification('error');
        return true;
      }
    },
    [appendHistory, commitEntitlements],
  );

  const enqueueAndRun = useCallback(
    async ({
      targetFormat,
      options,
      allowCloudOverride = false,
    }: {
      targetFormat: string;
      options: ConversionOptions;
      allowCloudOverride?: boolean;
    }): Promise<boolean> => {
      if (selectedInputs.length === 0) return false;

      const batchLimit = getBatchLimit(entitlementsRef.current);
      if (selectedInputs.length > batchLimit && !entitlementsRef.current.isPro) {
        showToast(dict.queue.batchLimitReached);
        setPaywallOpen(true);
        return false;
      }

      // Unified Merge Fast-Path: Merges 2+ PDFs, 2+ Images, OR Mixed PDFs + Images in exact order!
      const allMergeableToPdf = selectedInputs.every((i) =>
        MERGEABLE_PDF_IMAGE_FORMATS.has(i.inspection.detectedFormatId),
      );

      if (targetFormat === 'pdf' && options.mergeIntoSinglePdf && allMergeableToPdf && selectedInputs.length > 1) {
        const snapshot = [...selectedInputs];
        const jobId = makeId('job');
        const first = snapshot[0];
        const totalBytes = snapshot.reduce((sum, item) => sum + item.file.size, 0);
        const mergedSources = snapshot.map((item) => ({
          file: item.file,
          formatId: item.inspection.detectedFormatId,
        }));
        const plan = conversionGraph.planConversion(first.inspection.detectedFormatId, 'pdf', {
          offlineOnly: settings.offlineOnlyMode,
          inspection: first.inspection,
        }) ?? {
          sourceFormat: first.inspection.detectedFormatId,
          targetFormat: 'pdf',
          steps: [
            {
              source: first.inspection.detectedFormatId,
              target: 'pdf',
              tier: 2 as const,
              engineId: 'local_pdf',
              qualityLoss: 0,
              latencyMsEst: 300,
            },
          ],
          highestTier: 2 as const,
          totalWeight: 20,
          warnings: [],
          blockedByOfflineLock: false,
          requiresCloud: false,
          estimatedMs: 300,
          estimatedCreditCost: 0,
        };

        const mergedJob: ConversionJob = {
          id: jobId,
          createdAt: Date.now(),
          file: new File([first.file], `${snapshot.length}_dosya`, { type: first.file.type }),
          mergedSources,
          inspection: first.inspection,
          targetFormat: 'pdf',
          plan,
          options,
          allowCloudOverride: false,
          status: 'queued',
          progress: 0,
          stageLabel: `${snapshot.length} → PDF`,
        };
        Object.defineProperty(mergedJob.file, 'size', { value: totalBytes });

        setJobs((prev) => [mergedJob, ...prev]);
        snapshot.forEach(revokeThumb);
        setSelectedInputs([]);
        setActiveTab('queue');

        return executeMergedPdfJobInternal(jobId, mergedSources, options);
      }

      const snapshot = [...selectedInputs];
      const newJobs: ConversionJob[] = [];
      let skippedCount = 0;
      for (const item of snapshot) {
        const plan = conversionGraph.planConversion(
          item.inspection.detectedFormatId,
          targetFormat,
          {
            offlineOnly: settings.offlineOnlyMode && !allowCloudOverride,
            inspection: item.inspection,
            hasPassword: Boolean(options.password?.trim()),
          },
        );
        if (!plan) {
          skippedCount += 1;
          continue;
        }
        newJobs.push({
          id: makeId('job'),
          createdAt: Date.now(),
          file: item.file,
          inspection: item.inspection,
          targetFormat,
          plan,
          options: { ...DEFAULT_CONVERSION_OPTIONS, ...options },
          allowCloudOverride,
          status: 'queued',
          progress: 0,
          stageLabel: `${plan.sourceFormat.toUpperCase()} → ${targetFormat.toUpperCase()}`,
        });
      }

      if (newJobs.length === 0) {
        showToast(dict.targetPicker.noResults);
        return false;
      }

      if (skippedCount > 0) {
        showToast(interpolate(dict.queue.skippedIncompatible, { count: skippedCount }));
      }

      const batchSize = newJobs.length;
      setJobs((prev) => [...newJobs, ...prev]);
      snapshot.forEach(revokeThumb);
      setSelectedInputs([]);
      setActiveTab('queue');

      const concurrency = 3;
      for (let i = 0; i < newJobs.length; i += concurrency) {
        const batch = newJobs.slice(i, i + concurrency);
        await Promise.all(batch.map((job) => executeJobInternal(job, batchSize)));
      }
      return true;
    },
    [
      dict.queue.batchLimitReached,
      dict.queue.skippedIncompatible,
      dict.targetPicker.noResults,
      executeJobInternal,
      executeMergedPdfJobInternal,
      selectedInputs,
      settings.offlineOnlyMode,
      showToast,
    ],
  );

  const cancelJob = useCallback((jobId: string) => {
    const ctrl = abortMapRef.current.get(jobId);
    if (ctrl) ctrl.abort();
    setJobs((prev) =>
      prev.map((j) =>
        j.id === jobId && (j.status === 'queued' || j.status === 'running')
          ? { ...j, status: 'cancelled' }
          : j,
      ),
    );
  }, []);

  const retryJob = useCallback(
    (jobId: string) => {
      const target = jobs.find((j) => j.id === jobId);
      if (!target) return;
      const resetJob: ConversionJob = {
        ...target,
        status: 'queued',
        progress: 0,
        errorMessage: undefined,
        errorCode: undefined,
        trialRefunded: false,
      };
      setJobs((prev) => prev.map((j) => (j.id === jobId ? resetJob : j)));
      if (target.mergedSources && target.mergedSources.length > 1) {
        void executeMergedPdfJobInternal(jobId, target.mergedSources, target.options);
      } else {
        void executeJobInternal(resetJob, 1);
      }
    },
    [executeJobInternal, executeMergedPdfJobInternal, jobs],
  );

  const renameJobOutput = useCallback(
    (jobId: string, newFullName: string) => {
      let updatedFinalName: string | null = null;
      setJobs((prev) =>
        prev.map((j) => {
          if (j.id !== jobId || !j.output) return j;
          const origExt = splitFileName(j.output.fileName).extension || j.output.formatId;
          const finalName = buildRenamedFileName(
            newFullName,
            origExt,
            splitFileName(j.output.fileName).baseName,
          );
          updatedFinalName = finalName;
          return {
            ...j,
            output: {
              ...j.output,
              fileName: finalName,
            },
          };
        }),
      );
      if (updatedFinalName) {
        const finalName = updatedFinalName;
        setHistory((prev) => {
          const next = prev.map((rec) =>
            rec.id === jobId ? { ...rec, sourceFileName: finalName } : rec,
          );
          localDb.saveHistory(next);
          return next;
        });
        showToast(dict.queue.renamedToast);
      }
    },
    [dict.queue.renamedToast, showToast],
  );

  const clearCompletedJobs = useCallback(() => {
    setJobs((prev) => prev.filter((j) => j.status === 'running' || j.status === 'queued'));
  }, []);

  const unlockJobExport = useCallback(
    async (jobId: string, onUnlockedAfterPurchase?: () => void): Promise<boolean> => {
      const target = jobsRef.current.find((j) => j.id === jobId);
      if (!target) return false;
      if (target.exportUnlocked || hasActiveProAccess(entitlementsRef.current)) {
        if (!target.exportUnlocked) {
          setJobs((prev) =>
            prev.map((j) => (j.id === jobId ? { ...j, exportUnlocked: true } : j)),
          );
        }
        return true;
      }
      try {
        const res = await reserveExportAccessNativeAware(
          entitlementsRef.current,
          MONETIZATION_CONFIG.TOKENS_PER_EXPORT,
        );
        commitEntitlements(res.nextState);
        setJobs((prev) =>
          prev.map((j) => (j.id === jobId ? { ...j, exportUnlocked: true } : j)),
        );
        return true;
      } catch {
        pendingAfterPurchaseRef.current = onUnlockedAfterPurchase ?? null;
        setPaywallContext('export_ready');
        setPaywallOpen(true);
        return false;
      }
    },
    [commitEntitlements],
  );

  const bundleCompletedAsZip = useCallback(async () => {
    const done = jobsRef.current.filter((j) => j.status === 'completed' && j.output?.blob);
    if (done.length === 0) return;

    const lockedJobs = done.filter((j) => !j.exportUnlocked);
    if (lockedJobs.length > 0 && !hasActiveProAccess(entitlementsRef.current)) {
      try {
        const res = await reserveExportAccessNativeAware(entitlementsRef.current, lockedJobs.length);
        commitEntitlements(res.nextState);
        const unlockedIds = new Set(lockedJobs.map((j) => j.id));
        setJobs((prev) =>
          prev.map((j) => (unlockedIds.has(j.id) ? { ...j, exportUnlocked: true } : j)),
        );
      } catch {
        pendingAfterPurchaseRef.current = () => {
          void bundleCompletedAsZip();
        };
        setPaywallContext('export_ready');
        setPaywallOpen(true);
        return;
      }
    }

    const zipBlob = await bundleFilesAsZip(
      done.map((j) => ({ name: j.output!.fileName, blob: j.output!.blob! })),
    );
    await shareOrDownloadOutput(zipBlob, `OmniConvert_${Date.now()}.zip`);
    void triggerHapticNotification('success');
  }, [commitEntitlements]);

  const clearHistory = useCallback(() => {
    localDb.clearHistory();
    setHistory([]);
    setCacheBytes(localDb.estimateStorageBytes());
  }, []);

  const deleteHistoryItems = useCallback((ids: string[]) => {
    const removeSet = new Set(ids);
    setHistory((prev) => {
      const next = prev.filter((r) => !removeSet.has(r.id));
      localDb.saveHistory(next);
      setCacheBytes(localDb.estimateStorageBytes());
      return next;
    });
  }, []);

  const saveCustomPreset = useCallback(
    (name: string, targetFormat: string, options: ConversionOptions) => {
      if (customPresets.length >= getPresetLimit(entitlementsRef.current)) {
        showToast(dict.history.presetLimitReached);
        setPaywallOpen(true);
        return;
      }
      const preset: ConversionPreset = {
        id: makeId('preset'),
        customName: name.trim(),
        description: `${targetFormat.toUpperCase()} • ${options.quality}%${options.stripExif ? ' • EXIF' : ''}`,
        targetFormat,
        compatibleCategories: ['image', 'pdf', 'document', 'data', 'archive', 'audio', 'video'],
        options,
        isBuiltIn: false,
        createdAt: Date.now(),
      };
      setCustomPresets((prev) => {
        const next = [preset, ...prev];
        localDb.saveCustomPresets(next);
        return next;
      });
      showToast(dict.history.presetSaved);
    },
    [customPresets.length, dict.history.presetLimitReached, dict.history.presetSaved, showToast],
  );

  const deleteCustomPreset = useCallback((id: string) => {
    setCustomPresets((prev) => {
      const next = prev.filter((p) => p.id !== id);
      localDb.saveCustomPresets(next);
      return next;
    });
  }, []);

  const buyProduct = useCallback(
    async (
      productId: string,
    ): Promise<{ purchased: boolean; cancelled?: boolean; pending?: boolean; errorMessage?: string }> => {
      try {
        const res = await purchaseIapProduct(entitlementsRef.current, productId);
        if (res.purchased) {
          commitEntitlements(res.nextState);
          if (hasActiveProAccess(res.nextState)) {
            setJobs((prev) => prev.map((j) => (j.status === 'completed' ? { ...j, exportUnlocked: true } : j)));
          }
          if (res.creditedTokens && res.creditedTokens > 0) {
            showToast(interpolate(dict.paywall.tokensAddedToast, { count: res.creditedTokens }));
          } else {
            showToast(dict.paywall.purchaseSuccess);
          }
          void triggerHapticNotification('success');
          const pending = pendingAfterPurchaseRef.current;
          pendingAfterPurchaseRef.current = null;
          if (pending) {
            window.setTimeout(() => {
              pending();
            }, 220);
          }
        } else if (res.pending) {
          showToast(dict.paywall.purchasePending);
        }
        return {
          purchased: res.purchased,
          cancelled: res.cancelled,
          pending: res.pending,
        };
      } catch (err) {
        const errorMessage = err instanceof Error ? err.message : dict.paywall.purchaseFailed;
        showToast(errorMessage);
        return { purchased: false, errorMessage };
      }
    },
    [
      commitEntitlements,
      dict.paywall.purchaseFailed,
      dict.paywall.purchasePending,
      dict.paywall.purchaseSuccess,
      dict.paywall.tokensAddedToast,
      showToast,
    ],
  );

  const restorePurchases = useCallback(async (): Promise<{ restored: boolean; errorMessage?: string }> => {
    try {
      const res = await restoreStorePurchases(entitlementsRef.current);
      commitEntitlements(res.nextState);
      if (res.restoredAny) {
        showToast(dict.settings.restoreSuccess);
        void triggerHapticNotification('success');
        const pending = pendingAfterPurchaseRef.current;
        pendingAfterPurchaseRef.current = null;
        if (pending) {
          window.setTimeout(() => {
            pending();
          }, 220);
        }
      } else {
        showToast(dict.settings.restoreEmpty);
      }
      return { restored: res.restoredAny };
    } catch (err) {
      const errorMessage = err instanceof Error ? err.message : dict.paywall.purchaseFailed;
      showToast(errorMessage);
      return { restored: false, errorMessage };
    }
  }, [commitEntitlements, dict.paywall.purchaseFailed, dict.settings.restoreEmpty, dict.settings.restoreSuccess, showToast]);

  const manageSubscriptions = useCallback(async () => {
    if (!isNativeIos()) {
      setPaywallOpen(true);
      return;
    }
    try {
      await OmniBilling.showManageSubscriptions();
      await runSilentEntitlementSync();
    } catch (err) {
      showToast(err instanceof Error ? err.message : dict.paywall.purchaseFailed);
    }
  }, [dict.paywall.purchaseFailed, runSilentEntitlementSync, showToast]);

  const clearTempCache = useCallback(async () => {
    if (isNativeIos()) {
      await OmniNativeEngine.cleanupTempWorkspace().catch(() => {});
    }
    setJobs((prev) => prev.filter((j) => j.status === 'running' || j.status === 'queued'));
    await refreshCacheBytes();
    showToast(dict.settings.cacheCleared);
  }, [dict.settings.cacheCleared, refreshCacheBytes, showToast]);

  const resetAllLocalData = useCallback(async () => {
    if (isNativeIos()) {
      await OmniNativeEngine.cleanupTempWorkspace().catch(() => {});
    }
    // NEVER wipe a paying customer's Pro / Lifetime entitlement when clearing local history & presets!
    const preservedEntitlements = entitlementsRef.current;
    localDb.wipeAllLocalData();
    localDb.saveEntitlements(preservedEntitlements);
    setHistory([]);
    setCustomPresets([]);
    setJobs([]);
    clearSelectedInputs();
    await runSilentEntitlementSync();
    await refreshCacheBytes();
    showToast(dict.settings.cacheCleared);
  }, [clearSelectedInputs, dict.settings.cacheCleared, refreshCacheBytes, runSilentEntitlementSync, showToast]);

  const dismissReviewPrompt = useCallback((rateNow: boolean) => {
    setReviewPromptVisible(false);
    const next = { ...entitlementsRef.current, reviewPromptDismissed: true };
    commitEntitlements(next);
    if (rateNow && isNativeIos()) {
      void OmniBilling.requestAppStoreReview().catch(() => {});
    }
  }, [commitEntitlements]);

  const consumePdfExportProAccess = useCallback(
    async (onUnlockedAfterPurchase?: () => void): Promise<ExportReservation | null> => {
      try {
        const res = await reserveExportAccessNativeAware(
          entitlementsRef.current,
          MONETIZATION_CONFIG.TOKENS_PER_EXPORT,
        );
        commitEntitlements(res.nextState);
        return res.reservation;
      } catch {
        pendingAfterPurchaseRef.current = onUnlockedAfterPurchase ?? null;
        setPaywallContext('pdf_save');
        setPaywallOpen(true);
        return null;
      }
    },
    [commitEntitlements],
  );

  const refundPdfExportProAccess = useCallback(
    async (reservation: ExportReservation) => {
      if (reservation.usedType === 'unlimited') return;
      const restored = await refundExportAccessNativeAware(entitlementsRef.current, reservation);
      commitEntitlements(restored);
    },
    [commitEntitlements],
  );

  const recordEditedPdfResult = useCallback(
    (sourceFile: File, editedBlob: Blob, editCount: number, customOutputName?: string) => {
      const jobId = makeId('job');
      const baseName = sourceFile.name.replace(/\.pdf$/i, '') || 'belge';
      const outName = customOutputName?.trim()
        ? buildRenamedFileName(customOutputName, 'pdf', `${baseName}_duzenlendi`)
        : `${baseName}_duzenlendi.pdf`;
      const plan = {
        sourceFormat: 'pdf',
        targetFormat: 'pdf',
        steps: [
          {
            source: 'pdf',
            target: 'pdf',
            tier: 2 as const,
            engineId: 'local_pdf' as const,
            qualityLoss: 0,
            latencyMsEst: 150,
          },
        ],
        highestTier: 2 as const,
        totalWeight: 10,
        warnings: [],
        blockedByOfflineLock: false,
        requiresCloud: false,
        estimatedMs: 150,
        estimatedCreditCost: 0,
      };
      const completedJob: ConversionJob = {
        id: jobId,
        createdAt: Date.now(),
        completedAt: Date.now(),
        file: sourceFile,
        inspection: {
          fileName: sourceFile.name,
          detectedFormatId: 'pdf',
          detectedMime: 'application/pdf',
          claimedExtension: 'pdf',
          confidence: 'magic_bytes',
          isExtensionMismatch: false,
          isEncrypted: false,
          hasDrm: false,
          fileSizeBytes: sourceFile.size,
          warnings: [],
        },
        targetFormat: 'pdf',
        plan,
        options: { ...DEFAULT_CONVERSION_OPTIONS, stripExif: settings.defaultStripExif },
        allowCloudOverride: false,
        status: 'completed',
        progress: 100,
        stageLabel: `PDF (${editCount})`,
        exportUnlocked: true,
        output: {
          fileName: outName,
          mime: 'application/pdf',
          formatId: 'pdf',
          sizeBytes: editedBlob.size,
          blob: editedBlob,
        },
      };
      setJobs((prev) => [completedJob, ...prev]);
      appendHistory({
        id: jobId,
        timestamp: Date.now(),
        sourceFileName: outName,
        sourceFormat: 'pdf',
        targetFormat: 'pdf',
        sourceBytes: sourceFile.size,
        outputBytes: editedBlob.size,
        tier: 2,
        stepsChain: ['pdf', 'pdf'],
        status: 'completed',
        durationMs: 120,
        strippedExif: settings.defaultStripExif,
      });
      setActiveTab('queue');
      void triggerHapticNotification('success');
    },
    [appendHistory, settings.defaultStripExif],
  );

  const activeJobsCount = useMemo(
    () => jobs.filter((j) => j.status === 'running' || j.status === 'queued').length,
    [jobs],
  );

  const value: AppContextValue = {
    activeTab,
    setActiveTab,
    activeWorkspace,
    openWorkspace,
    closeWorkspace,
    pdfEditorOpen,
    pdfEditorFile,
    openPdfEditor,
    closePdfEditor,
    consumePdfExportProAccess,
    refundPdfExportProAccess,
    unlockJobExport,
    recordEditedPdfResult,
    hasFullscreenOverlay: overlayCount > 0 || activeWorkspace !== null || pdfEditorOpen,
    registerOverlay,
    toastMessage,
    showToast,
    paywallOpen,
    paywallContext,
    setPaywallOpen: setPaywallOpenSafe,
    onboardingOpen,
    dismissOnboarding,
    reviewPromptVisible,
    dismissReviewPrompt,
    settings,
    dict,
    toggleOfflineOnlyMode,
    setDefaultStripExif,
    setTheme,
    setLocale,
    selectedInputs,
    addFiles,
    renameSelectedInput,
    removeSelectedInput,
    moveSelectedInput,
    clearSelectedInputs,
    pendingPresetLaunch,
    launchCustomPreset,
    consumePendingPresetLaunch,
    jobs,
    activeJobsCount,
    enqueueAndRun,
    cancelJob,
    retryJob,
    renameJobOutput,
    clearCompletedJobs,
    bundleCompletedAsZip,
    history,
    clearHistory,
    deleteHistoryItems,
    customPresets,
    saveCustomPreset,
    deleteCustomPreset,
    entitlements,
    storePrices,
    storeProductMeta,
    refreshStorePrices,
    buyProduct,
    restorePurchases,
    manageSubscriptions,
    cacheBytes,
    clearTempCache,
    resetAllLocalData,
  };

  return <AppContext.Provider value={value}>{children}</AppContext.Provider>;
};

export function useApp(): AppContextValue {
  const ctx = useContext(AppContext);
  if (!ctx) throw new Error('useApp must be used inside AppProvider');
  return ctx;
}
