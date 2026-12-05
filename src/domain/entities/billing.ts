import { MONETIZATION_CONFIG } from '../../core/constants';

export type PlanProductKind = 'yearly' | 'lifetime' | 'monthly' | 'tokens_50' | 'tokens_15';

export interface ProPlanProduct {
  productId: string;
  kind: PlanProductKind;
  group: 'pro' | 'tokens';
  isSubscription?: boolean;
  tokenGrant?: number;
  fallbackPriceDisplay: string;
  badgeText?: string;
}

export interface StoreProductPriceMap {
  [productId: string]: string;
}

export interface StoreProductMeta {
  displayPrice: string;
  hasFreeTrial?: boolean;
  freeTrialDays?: number;
  isEligibleForIntroOffer?: boolean;
}

export interface StoreProductMetaMap {
  [productId: string]: StoreProductMeta;
}

export interface EntitlementState {
  isPro: boolean;
  isLifetime: boolean;
  hasActiveSubscription?: boolean;
  hasLegacySubscription?: boolean;
  proExpiresAt?: number;
  /** Never-expiring consumable token balance (persisted in native iOS Keychain). */
  tokenBalance: number;
  /** Lifetime free export count used (MONETIZATION_CONFIG.FREE_EXPORT_LIMIT = 0). */
  freeQuotaUsed: number;
  completedLocalConversions: number;
  reviewPromptDismissed: boolean;
  lastRestoredAt?: number;
}

export const PRO_SUBSCRIPTION_PRODUCTS: readonly ProPlanProduct[] = [
  {
    productId: MONETIZATION_CONFIG.PRODUCTS.PRO_YEARLY,
    kind: 'yearly',
    group: 'pro',
    isSubscription: true,
    fallbackPriceDisplay: '$17.99',
    badgeText: '%50',
  },
  {
    productId: MONETIZATION_CONFIG.PRODUCTS.PRO_LIFETIME,
    kind: 'lifetime',
    group: 'pro',
    isSubscription: false,
    fallbackPriceDisplay: '$29.99',
  },
  {
    productId: MONETIZATION_CONFIG.PRODUCTS.PRO_MONTHLY,
    kind: 'monthly',
    group: 'pro',
    isSubscription: true,
    fallbackPriceDisplay: '$2.99',
  },
];

export const TOKEN_PACK_PRODUCTS: readonly ProPlanProduct[] = [
  {
    productId: MONETIZATION_CONFIG.PRODUCTS.TOKENS_50,
    kind: 'tokens_50',
    group: 'tokens',
    tokenGrant: 50,
    fallbackPriceDisplay: '$1.99',
  },
  {
    productId: MONETIZATION_CONFIG.PRODUCTS.TOKENS_15,
    kind: 'tokens_15',
    group: 'tokens',
    tokenGrant: 15,
    fallbackPriceDisplay: '$0.99',
  },
];

export const PRO_PLAN_PRODUCTS: readonly ProPlanProduct[] = [
  ...PRO_SUBSCRIPTION_PRODUCTS,
  ...TOKEN_PACK_PRODUCTS,
];

export function createInitialEntitlementState(): EntitlementState {
  return {
    isPro: false,
    isLifetime: false,
    hasActiveSubscription: false,
    hasLegacySubscription: false,
    tokenBalance: 0,
    freeQuotaUsed: 0,
    completedLocalConversions: 0,
    reviewPromptDismissed: false,
  };
}
