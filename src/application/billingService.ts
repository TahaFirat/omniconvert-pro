import { MONETIZATION_CONFIG } from '../core/constants';
import { InsufficientCreditsError } from '../core/errors';
import {
  PRO_PLAN_PRODUCTS,
  type EntitlementState,
  type StoreProductPriceMap,
} from '../domain/entities/billing';
import {
  isNativeIos,
  OmniBilling,
  type NativeEntitlementsSnapshot,
} from '../infrastructure/native/omniNativeBridge';

export interface ExportReservation {
  usedType: 'unlimited' | 'free_right' | 'tokens' | 'mixed';
  freeUsed: number;
  tokensSpent: number;
}

export interface PurchaseProductResult {
  nextState: EntitlementState;
  purchased: boolean;
  creditedTokens?: number;
  cancelled?: boolean;
  pending?: boolean;
}

export interface RestorePurchasesResult {
  nextState: EntitlementState;
  restoredAny: boolean;
}

const OFFLINE_EXPIRY_GRACE_MS = 24 * 60 * 60 * 1000;

/**
 * Returns whether the user currently holds active Unlimited access
 * (Lifetime non-consumable OR a grandfathered v1.4.0 subscription).
 */
export function hasActiveProAccess(state: EntitlementState, nowMs = Date.now()): boolean {
  if (state.isLifetime) return true;
  if (!state.isPro) return false;
  if (state.proExpiresAt && state.proExpiresAt + OFFLINE_EXPIRY_GRACE_MS < nowMs) {
    return false;
  }
  return true;
}

export function normalizeEntitlementState(state: EntitlementState, nowMs = Date.now()): EntitlementState {
  const effectivePro = hasActiveProAccess(state, nowMs);
  if (state.isPro !== effectivePro) {
    return {
      ...state,
      isPro: effectivePro,
      hasLegacySubscription: effectivePro ? state.hasLegacySubscription : false,
      proExpiresAt: effectivePro ? state.proExpiresAt : undefined,
    };
  }
  return state;
}

export function getRemainingFreeExports(state: EntitlementState): number {
  if (hasActiveProAccess(state)) return 0;
  return Math.max(0, MONETIZATION_CONFIG.FREE_EXPORT_LIMIT - (state.freeQuotaUsed ?? 0));
}

export function getTokenBalance(state: EntitlementState): number {
  return Math.max(0, state.tokenBalance ?? 0);
}

export function getTotalAvailableExports(state: EntitlementState): number {
  if (hasActiveProAccess(state)) return Number.POSITIVE_INFINITY;
  return getRemainingFreeExports(state) + getTokenBalance(state);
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
 * Pure synchronous quota reservation (used on Web & in unit tests).
 * Consumes the 1 lifetime free export right first, then never-expiring tokens.
 * Unlimited users spend 0 tokens.
 */
export function reserveExportAccess(
  state: EntitlementState,
  amount: number = MONETIZATION_CONFIG.TOKENS_PER_EXPORT,
): { nextState: EntitlementState; reservation: ExportReservation } {
  const normalized = normalizeEntitlementState(state);
  if (hasActiveProAccess(normalized)) {
    return {
      nextState: normalized,
      reservation: { usedType: 'unlimited', freeUsed: 0, tokensSpent: 0 },
    };
  }
  const needed = Math.max(1, Math.floor(amount));
  const freeAvailable = Math.max(0, MONETIZATION_CONFIG.FREE_EXPORT_LIMIT - normalized.freeQuotaUsed);
  const useFree = Math.min(freeAvailable, needed);
  const tokensNeeded = needed - useFree;

  if (normalized.tokenBalance >= tokensNeeded) {
    const nextState: EntitlementState = {
      ...normalized,
      freeQuotaUsed: normalized.freeQuotaUsed + useFree,
      tokenBalance: normalized.tokenBalance - tokensNeeded,
    };
    const usedType: ExportReservation['usedType'] =
      useFree > 0 && tokensNeeded > 0
        ? 'mixed'
        : useFree > 0
          ? 'free_right'
          : 'tokens';
    return {
      nextState,
      reservation: { usedType, freeUsed: useFree, tokensSpent: tokensNeeded },
    };
  }

  throw new InsufficientCreditsError();
}

/**
 * Native-aware export quota reservation.
 * On iOS, atomically deducts from the reinstall-safe Keychain TokenVault via StoreKit/Swift.
 */
export async function reserveExportAccessNativeAware(
  state: EntitlementState,
  amount: number = MONETIZATION_CONFIG.TOKENS_PER_EXPORT,
): Promise<{ nextState: EntitlementState; reservation: ExportReservation }> {
  const normalized = normalizeEntitlementState(state);
  if (hasActiveProAccess(normalized)) {
    return {
      nextState: normalized,
      reservation: { usedType: 'unlimited', freeUsed: 0, tokensSpent: 0 },
    };
  }

  if (isNativeIos()) {
    const res = await OmniBilling.consumeQuota({
      amount: Math.max(1, Math.floor(amount)),
      freeLimit: MONETIZATION_CONFIG.FREE_EXPORT_LIMIT,
    });
    const synced: EntitlementState = {
      ...normalized,
      tokenBalance: Math.max(0, res.tokenBalance),
      freeQuotaUsed: Math.max(0, res.freeQuotaUsed),
    };
    if (!res.allowed) {
      throw new InsufficientCreditsError();
    }
    const usedType: ExportReservation['usedType'] =
      res.freeUsed === 0 && res.tokensSpent === 0
        ? 'unlimited'
        : res.freeUsed > 0 && res.tokensSpent > 0
          ? 'mixed'
          : res.freeUsed > 0
            ? 'free_right'
            : 'tokens';
    return {
      nextState: synced,
      reservation: { usedType, freeUsed: res.freeUsed, tokensSpent: res.tokensSpent },
    };
  }

  return reserveExportAccess(normalized, amount);
}

/**
 * Pure synchronous refund (fairness guarantee if PDF/file export fails unexpectedly).
 */
export function refundExportAccess(
  state: EntitlementState,
  reservation: ExportReservation,
): EntitlementState {
  if (reservation.usedType === 'unlimited' || (reservation.freeUsed === 0 && reservation.tokensSpent === 0)) {
    return state;
  }
  return {
    ...state,
    freeQuotaUsed: Math.max(0, state.freeQuotaUsed - reservation.freeUsed),
    tokenBalance: Math.max(0, state.tokenBalance + reservation.tokensSpent),
  };
}

/**
 * Native-aware refund (syncs refunded tokens / free right straight back into iOS Keychain).
 */
export async function refundExportAccessNativeAware(
  state: EntitlementState,
  reservation: ExportReservation,
): Promise<EntitlementState> {
  if (reservation.usedType === 'unlimited' || (reservation.freeUsed === 0 && reservation.tokensSpent === 0)) {
    return state;
  }
  if (isNativeIos()) {
    try {
      const res = await OmniBilling.refundQuota({
        freeUsed: reservation.freeUsed,
        tokensSpent: reservation.tokensSpent,
      });
      return {
        ...state,
        tokenBalance: Math.max(0, res.tokenBalance),
        freeQuotaUsed: Math.max(0, res.freeQuotaUsed),
      };
    } catch {
      return refundExportAccess(state, reservation);
    }
  }
  return refundExportAccess(state, reservation);
}

/**
 * Applies an authoritative StoreKit 2 + Keychain TokenVault snapshot from iOS.
 */
export function applyStoreKitSnapshot(
  state: EntitlementState,
  snapshot: NativeEntitlementsSnapshot,
): EntitlementState {
  const activeIds = snapshot.activeProductIds ?? [];
  const hasLifetime =
    Boolean(snapshot.isLifetime) || activeIds.includes(MONETIZATION_CONFIG.PRODUCTS.PRO_LIFETIME);
  const isPro = Boolean(snapshot.isPro || hasLifetime);
  const hasLegacySubscription = Boolean(snapshot.hasLegacySubscription && !hasLifetime && isPro);

  return {
    ...state,
    isPro,
    isLifetime: hasLifetime,
    hasLegacySubscription,
    proExpiresAt: hasLifetime ? undefined : isPro ? snapshot.expiresAtMs ?? state.proExpiresAt : undefined,
    tokenBalance:
      typeof snapshot.tokenBalance === 'number' && Number.isFinite(snapshot.tokenBalance)
        ? Math.max(0, Math.floor(snapshot.tokenBalance))
        : state.tokenBalance,
    freeQuotaUsed:
      typeof snapshot.freeQuotaUsed === 'number' && Number.isFinite(snapshot.freeQuotaUsed)
        ? Math.max(0, Math.floor(snapshot.freeQuotaUsed))
        : state.freeQuotaUsed,
  };
}

/**
 * Loads live localized StoreKit 2 displayPrice values directly from Apple App Store (TRY/USD/EUR).
 */
export async function fetchStoreKitPrices(locale = 'tr'): Promise<StoreProductPriceMap> {
  const defaults: StoreProductPriceMap = {};
  const fallbackByLocale: Record<string, Record<string, string>> = {
    tr: {
      [MONETIZATION_CONFIG.PRODUCTS.TOKENS_15]: '₺59,99',
      [MONETIZATION_CONFIG.PRODUCTS.TOKENS_50]: '₺119,99',
      [MONETIZATION_CONFIG.PRODUCTS.PRO_LIFETIME]: '₺299,99',
    },
    de: {
      [MONETIZATION_CONFIG.PRODUCTS.TOKENS_15]: '€0,99',
      [MONETIZATION_CONFIG.PRODUCTS.TOKENS_50]: '€1,99',
      [MONETIZATION_CONFIG.PRODUCTS.PRO_LIFETIME]: '€5,99',
    },
    es: {
      [MONETIZATION_CONFIG.PRODUCTS.TOKENS_15]: '€0,99',
      [MONETIZATION_CONFIG.PRODUCTS.TOKENS_50]: '€1,99',
      [MONETIZATION_CONFIG.PRODUCTS.PRO_LIFETIME]: '€5,99',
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
  const tokenGrant = MONETIZATION_CONFIG.TOKEN_GRANTS[productId] ?? 0;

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

    const nextState: EntitlementState = {
      ...state,
      isPro: Boolean(res.isPro ?? state.isPro) || productId === MONETIZATION_CONFIG.PRODUCTS.PRO_LIFETIME,
      isLifetime:
        Boolean(res.isLifetime ?? state.isLifetime) ||
        productId === MONETIZATION_CONFIG.PRODUCTS.PRO_LIFETIME,
      hasLegacySubscription:
        productId === MONETIZATION_CONFIG.PRODUCTS.PRO_LIFETIME ? false : state.hasLegacySubscription,
      proExpiresAt:
        productId === MONETIZATION_CONFIG.PRODUCTS.PRO_LIFETIME
          ? undefined
          : res.expiresAtMs ?? state.proExpiresAt,
      tokenBalance:
        typeof res.tokenBalance === 'number'
          ? Math.max(0, res.tokenBalance)
          : state.tokenBalance + (res.creditedTokens ?? tokenGrant),
      freeQuotaUsed:
        typeof res.freeQuotaUsed === 'number' ? Math.max(0, res.freeQuotaUsed) : state.freeQuotaUsed,
    };

    return {
      nextState,
      purchased: true,
      creditedTokens: res.creditedTokens ?? tokenGrant,
    };
  }

  // Web / test simulation
  if (productId === MONETIZATION_CONFIG.PRODUCTS.PRO_LIFETIME) {
    return {
      nextState: {
        ...state,
        isPro: true,
        isLifetime: true,
        hasLegacySubscription: false,
        proExpiresAt: undefined,
      },
      purchased: true,
      creditedTokens: 0,
    };
  }

  if (tokenGrant > 0) {
    return {
      nextState: {
        ...state,
        tokenBalance: state.tokenBalance + tokenGrant,
      },
      purchased: true,
      creditedTokens: tokenGrant,
    };
  }

  return { nextState: state, purchased: false };
}

/**
 * Authoritative silent sync with Apple StoreKit 2 + Keychain TokenVault.
 */
export async function syncSilentEntitlements(
  state: EntitlementState,
): Promise<EntitlementState> {
  if (!isNativeIos()) {
    return normalizeEntitlementState(state);
  }
  try {
    const res = await OmniBilling.checkActiveEntitlements();
    return applyStoreKitSnapshot(state, res);
  } catch {
    return normalizeEntitlementState(state);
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
      hasLegacySubscription: res.hasLegacySubscription,
      tokenBalance: res.tokenBalance,
      freeQuotaUsed: res.freeQuotaUsed,
      activeProductIds: res.restoredProductIds ?? res.activeProductIds ?? [],
      expiresAtMs: res.expiresAtMs,
    });
    return {
      nextState: {
        ...updated,
        lastRestoredAt: Date.now(),
      },
      restoredAny: updated.isPro || updated.tokenBalance > 0,
    };
  }
  return {
    nextState: {
      ...state,
      lastRestoredAt: Date.now(),
    },
    restoredAny: state.isPro || state.tokenBalance > 0,
  };
}

export function shouldTriggerNaturalReviewPrompt(state: EntitlementState): boolean {
  return (
    !state.reviewPromptDismissed &&
    state.completedLocalConversions >= MONETIZATION_CONFIG.REVIEW_PROMPT_AFTER_LOCAL_SUCCESSES
  );
}
