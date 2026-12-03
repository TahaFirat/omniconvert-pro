import { MONETIZATION_CONFIG } from '../core/constants';
import { InsufficientCreditsError } from '../core/errors';
import {
  getTodayIsoDate,
  PRO_PLAN_PRODUCTS,
  type EntitlementState,
  type StoreProductPriceMap,
} from '../domain/entities/billing';
import type { ConversionOptions, ConversionPlan } from '../domain/entities/job';
import {
  isNativeIos,
  OmniBilling,
  type NativeEntitlementsSnapshot,
} from '../infrastructure/native/omniNativeBridge';

export interface ProTrialReservation {
  usedType: 'free_standard' | 'pro' | 'daily_trial';
}

export interface PurchaseProductResult {
  nextState: EntitlementState;
  purchased: boolean;
  cancelled?: boolean;
  pending?: boolean;
}

export interface RestorePurchasesResult {
  nextState: EntitlementState;
  restoredAny: boolean;
}

const PRO_RAW_SOURCES = new Set(['dng', 'cr2', 'nef', 'arw']);
const PRO_MEDIA_ENGINES = new Set(['ios_avfoundation', 'ios_vision_ocr', 'ios_pdfkit']);
const OFFLINE_EXPIRY_GRACE_MS = 24 * 60 * 60 * 1000;

/**
 * Returns whether the user currently holds an active (non-expired) Pro entitlement.
 */
export function hasActiveProAccess(state: EntitlementState, nowMs = Date.now()): boolean {
  if (state.isLifetime) return true;
  if (!state.isPro) return false;
  if (state.proExpiresAt && state.proExpiresAt + OFFLINE_EXPIRY_GRACE_MS < nowMs) {
    return false;
  }
  return true;
}

/**
 * Determines whether a conversion uses an advanced Pro feature.
 */
export function isProFeatureJob(
  plan: ConversionPlan,
  options: ConversionOptions,
  batchSize: number,
): boolean {
  if (batchSize > MONETIZATION_CONFIG.FREE_BATCH_LIMIT) return true;
  if (PRO_RAW_SOURCES.has(plan.sourceFormat)) return true;
  if (plan.steps.some((s) => PRO_MEDIA_ENGINES.has(s.engineId))) return true;
  if (plan.targetFormat === 'pdf') return true;
  if (plan.sourceFormat === 'pdf') return true;
  if (options.pdfPageRange?.trim()) return true;
  if (options.pdfRotateDegrees) return true;
  return false;
}

export function normalizeDailyTrials(state: EntitlementState): EntitlementState {
  const today = getTodayIsoDate();
  const effectivePro = hasActiveProAccess(state);
  const baseState =
    state.isPro !== effectivePro
      ? { ...state, isPro: effectivePro, proExpiresAt: effectivePro ? state.proExpiresAt : undefined }
      : state;

  if (baseState.dailyProTrialsDate !== today) {
    return {
      ...baseState,
      dailyProTrialsUsed: 0,
      dailyProTrialsDate: today,
    };
  }
  return baseState;
}

export function getRemainingDailyProTrials(state: EntitlementState): number {
  if (hasActiveProAccess(state)) return MONETIZATION_CONFIG.FREE_DAILY_PRO_TRIALS;
  const normalized = normalizeDailyTrials(state);
  return Math.max(0, MONETIZATION_CONFIG.FREE_DAILY_PRO_TRIALS - normalized.dailyProTrialsUsed);
}

export function getBatchLimit(state: EntitlementState): number {
  return hasActiveProAccess(state)
    ? MONETIZATION_CONFIG.PRO_BATCH_LIMIT
    : MONETIZATION_CONFIG.FREE_BATCH_LIMIT;
}

export function getPresetLimit(state: EntitlementState): number {
  return hasActiveProAccess(state) ? 999 : MONETIZATION_CONFIG.FREE_CUSTOM_PRESETS_LIMIT;
}

/**
 * Atomically checks/reserves a daily free Pro trial if the user is on Free tier and runs a Pro feature.
 * Standard conversions NEVER consume trials — they are free & unlimited forever!
 */
export function reserveProAccess(
  state: EntitlementState,
  usesProFeature: boolean,
): { nextState: EntitlementState; reservation: ProTrialReservation } {
  if (!usesProFeature) {
    return { nextState: state, reservation: { usedType: 'free_standard' } };
  }
  const normalized = normalizeDailyTrials(state);
  if (hasActiveProAccess(normalized)) {
    return { nextState: normalized, reservation: { usedType: 'pro' } };
  }
  if (normalized.dailyProTrialsUsed < MONETIZATION_CONFIG.FREE_DAILY_PRO_TRIALS) {
    return {
      nextState: {
        ...normalized,
        dailyProTrialsUsed: normalized.dailyProTrialsUsed + 1,
      },
      reservation: { usedType: 'daily_trial' },
    };
  }
  throw new InsufficientCreditsError();
}

/**
 * Fairness Rule: automatically refunds the daily free Pro trial if a job fails or is cancelled.
 */
export function refundProAccess(
  state: EntitlementState,
  reservation: ProTrialReservation,
): EntitlementState {
  if (reservation.usedType === 'daily_trial') {
    return {
      ...state,
      dailyProTrialsUsed: Math.max(0, state.dailyProTrialsUsed - 1),
    };
  }
  return state;
}

/**
 * Applies an authoritative StoreKit 2 entitlement snapshot from Apple (both upgrades AND expirations/revocations).
 */
export function applyStoreKitSnapshot(
  state: EntitlementState,
  snapshot: NativeEntitlementsSnapshot,
): EntitlementState {
  const activeIds = snapshot.activeProductIds ?? [];
  const hasLifetime =
    Boolean(snapshot.isLifetime) || activeIds.includes(MONETIZATION_CONFIG.PRODUCTS.PRO_LIFETIME);
  const isPro = Boolean(snapshot.isPro || hasLifetime);

  return {
    ...state,
    isPro,
    isLifetime: hasLifetime,
    proExpiresAt: hasLifetime ? undefined : isPro ? snapshot.expiresAtMs ?? state.proExpiresAt : undefined,
  };
}

/**
 * Loads live localized StoreKit 2 displayPrice values directly from Apple App Store (TRY/USD/EUR).
 */
export async function fetchStoreKitPrices(locale = 'tr'): Promise<StoreProductPriceMap> {
  const defaults: StoreProductPriceMap = {};
  const fallbackByLocale: Record<string, Record<string, string>> = {
    tr: {
      [MONETIZATION_CONFIG.PRODUCTS.PRO_YEARLY]: '₺999,99',
      [MONETIZATION_CONFIG.PRODUCTS.PRO_LIFETIME]: '₺1.999,99',
      [MONETIZATION_CONFIG.PRODUCTS.PRO_MONTHLY]: '₺199,99',
    },
    de: {
      [MONETIZATION_CONFIG.PRODUCTS.PRO_YEARLY]: '€19,99',
      [MONETIZATION_CONFIG.PRODUCTS.PRO_LIFETIME]: '€34,99',
      [MONETIZATION_CONFIG.PRODUCTS.PRO_MONTHLY]: '€2,99',
    },
    es: {
      [MONETIZATION_CONFIG.PRODUCTS.PRO_YEARLY]: '€19,99',
      [MONETIZATION_CONFIG.PRODUCTS.PRO_LIFETIME]: '€34,99',
      [MONETIZATION_CONFIG.PRODUCTS.PRO_MONTHLY]: '€2,99',
    },
  };
  const locMap = fallbackByLocale[locale];
  for (const p of PRO_PLAN_PRODUCTS) {
    defaults[p.productId] = locMap?.[p.productId] ?? p.fallbackPriceDisplay;
  }
  if (!isNativeIos()) return defaults;
  try {
    const res = await OmniBilling.getProducts({
      productIds: PRO_PLAN_PRODUCTS.map((p) => p.productId),
    });
    for (const prod of res.products ?? []) {
      if (prod.id && prod.displayPrice) {
        defaults[prod.id] = prod.displayPrice;
      }
    }
  } catch {
    // Keep localized fallback prices if offline
  }
  return defaults;
}

export async function purchaseIapProduct(
  state: EntitlementState,
  productId: string,
): Promise<PurchaseProductResult> {
  let nativeExpiresAt: number | undefined;
  if (isNativeIos()) {
    const res = await OmniBilling.purchaseProduct({ productId });
    if (!res.success) {
      return {
        nextState: state,
        purchased: false,
        cancelled: Boolean(res.cancelled),
        pending: Boolean(res.pending),
      };
    }
    nativeExpiresAt = res.expiresAtMs;
  }

  if (productId === MONETIZATION_CONFIG.PRODUCTS.PRO_LIFETIME) {
    return {
      nextState: {
        ...state,
        isPro: true,
        isLifetime: true,
        proExpiresAt: undefined,
      },
      purchased: true,
    };
  }

  if (
    productId === MONETIZATION_CONFIG.PRODUCTS.PRO_MONTHLY ||
    productId === MONETIZATION_CONFIG.PRODUCTS.PRO_YEARLY
  ) {
    const durationMs =
      productId === MONETIZATION_CONFIG.PRODUCTS.PRO_YEARLY
        ? 365 * 24 * 60 * 60 * 1000
        : 30 * 24 * 60 * 60 * 1000;
    return {
      nextState: {
        ...state,
        isPro: true,
        proExpiresAt: nativeExpiresAt ?? Date.now() + durationMs,
      },
      purchased: true,
    };
  }

  return { nextState: state, purchased: false };
}

/**
 * Authoritative silent sync with Apple StoreKit 2 Transaction.currentEntitlements.
 * Correctly upgrades new purchases AND downgrades expired/revoked subscriptions.
 * When offline / unreachable, preserves cached entitlements within offline grace window.
 */
export async function syncSilentEntitlements(
  state: EntitlementState,
): Promise<EntitlementState> {
  if (!isNativeIos()) {
    return normalizeDailyTrials(state);
  }
  try {
    const res = await OmniBilling.checkActiveEntitlements();
    return applyStoreKitSnapshot(state, res);
  } catch {
    // Offline fallback: honor cached active subscription within grace window
    return normalizeDailyTrials(state);
  }
}

export async function restoreStorePurchases(
  state: EntitlementState,
): Promise<RestorePurchasesResult> {
  if (isNativeIos()) {
    const res = await OmniBilling.restorePurchases();
    const updated = applyStoreKitSnapshot(state, {
      isPro: res.isPro,
      isLifetime: res.isLifetime,
      activeProductIds: res.restoredProductIds ?? res.activeProductIds ?? [],
      expiresAtMs: res.expiresAtMs,
    });
    return {
      nextState: {
        ...updated,
        lastRestoredAt: Date.now(),
      },
      restoredAny: updated.isPro,
    };
  }
  return {
    nextState: {
      ...state,
      lastRestoredAt: Date.now(),
    },
    restoredAny: state.isPro,
  };
}

export function shouldTriggerNaturalReviewPrompt(state: EntitlementState): boolean {
  return (
    !state.reviewPromptDismissed &&
    state.completedLocalConversions >= MONETIZATION_CONFIG.REVIEW_PROMPT_AFTER_LOCAL_SUCCESSES
  );
}
