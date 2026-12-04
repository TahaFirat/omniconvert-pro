import { MONETIZATION_CONFIG } from '../../core/constants';

export interface ProPlanProduct {
  productId: string;
  kind: 'tokens_15' | 'tokens_50' | 'lifetime';
  tokenGrant?: number;
  fallbackPriceDisplay: string;
  badgeText?: string;
}

export interface StoreProductPriceMap {
  [productId: string]: string;
}

export interface EntitlementState {
  isPro: boolean;
  isLifetime: boolean;
  hasLegacySubscription?: boolean;
  proExpiresAt?: number;
  /** Never-expiring consumable token balance (persisted in native iOS Keychain). */
  tokenBalance: number;
  /** Number of lifetime free export/save rights consumed (max MONETIZATION_CONFIG.FREE_EXPORT_LIMIT = 1). */
  freeQuotaUsed: number;
  completedLocalConversions: number;
  reviewPromptDismissed: boolean;
  lastRestoredAt?: number;
}

export const PRO_PLAN_PRODUCTS: readonly ProPlanProduct[] = [
  {
    productId: MONETIZATION_CONFIG.PRODUCTS.TOKENS_15,
    kind: 'tokens_15',
    tokenGrant: 15,
    fallbackPriceDisplay: '$0.99',
  },
  {
    productId: MONETIZATION_CONFIG.PRODUCTS.TOKENS_50,
    kind: 'tokens_50',
    tokenGrant: 50,
    fallbackPriceDisplay: '$1.99',
  },
  {
    productId: MONETIZATION_CONFIG.PRODUCTS.PRO_LIFETIME,
    kind: 'lifetime',
    fallbackPriceDisplay: '$4.99',
  },
];

export function createInitialEntitlementState(): EntitlementState {
  return {
    isPro: false,
    isLifetime: false,
    hasLegacySubscription: false,
    tokenBalance: 0,
    freeQuotaUsed: 0,
    completedLocalConversions: 0,
    reviewPromptDismissed: false,
  };
}
