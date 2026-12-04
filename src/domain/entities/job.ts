import type { ConversionTier, EngineId, FileInspectionResult, WarningCode } from './format';

export interface ConversionOptions {
  quality: number; // 10..100
  maxDimension?: number; // px, optional resize cap
  dpi?: number; // 72..300
  stripExif: boolean;
  password?: string;
  customOutputName?: string;
  ocrLanguage: 'tr' | 'en' | 'de' | 'es';
  mergeIntoSinglePdf?: boolean;
  pdfPageFit?: 'fit' | 'a4';
  pdfPageRange?: string; // e.g. "1-3, 5"
  pdfRotateDegrees?: 0 | 90 | 180 | 270;
  videoResolution?: '1080p' | '720p' | '480p';
  ringtoneDurationSec?: number; // max 30s for M4R
  sampleRate?: number;
}

export const DEFAULT_CONVERSION_OPTIONS: ConversionOptions = {
  quality: 85,
  stripExif: true,
  ocrLanguage: 'tr',
  dpi: 150,
  mergeIntoSinglePdf: false,
  pdfPageFit: 'fit',
  pdfRotateDegrees: 0,
  videoResolution: '720p',
  ringtoneDurationSec: 30,
};

export interface ConversionStep {
  source: string;
  target: string;
  engineId: EngineId;
  tier: ConversionTier;
  latencyMsEst: number;
  qualityLoss: number;
  warningCode?: WarningCode;
}

export interface ConversionPlan {
  sourceFormat: string;
  targetFormat: string;
  steps: ConversionStep[];
  highestTier: ConversionTier;
  requiresCloud: boolean;
  usesProFeature?: boolean;
  totalWeight: number;
  estimatedMs: number;
  warnings: WarningCode[];
  blockedByOfflineLock: boolean;
  blockedReason?: WarningCode;
}

export type JobStatus = 'queued' | 'running' | 'completed' | 'failed' | 'cancelled';

export interface ConversionOutput {
  fileName: string;
  mime: string;
  formatId: string;
  sizeBytes: number;
  blob?: Blob;
  nativeUri?: string;
  previewText?: string;
}

export interface ConversionJob {
  id: string;
  createdAt: number;
  completedAt?: number;
  file: File;
  /** Preserved input list for merged PDF jobs so Retry re-merges ALL files instead of only the first file. */
  mergedSources?: Array<{ file: File; formatId: string }>;
  inspection: FileInspectionResult;
  targetFormat: string;
  plan: ConversionPlan;
  options: ConversionOptions;
  allowCloudOverride: boolean;
  status: JobStatus;
  progress: number; // 0..100
  stageLabel: string;
  etaSeconds?: number;
  output?: ConversionOutput;
  errorMessage?: string;
  errorCode?: string;
  cloudWiped?: boolean;
  trialRefunded?: boolean;
  /** True once this converted/edited output has been unlocked for saving/sharing (prevents double-charging). */
  exportUnlocked?: boolean;
}

export interface ConversionHistoryRecord {
  id: string;
  timestamp: number;
  sourceFileName: string;
  sourceFormat: string;
  targetFormat: string;
  sourceBytes: number;
  outputBytes: number;
  tier: ConversionTier;
  stepsChain: string[];
  status: 'completed' | 'failed' | 'cancelled';
  durationMs: number;
  strippedExif: boolean;
}
