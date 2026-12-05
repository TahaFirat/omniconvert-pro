import React, { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { Check, Coins, Crown, ShieldCheck, Sparkles, X } from 'lucide-react';
import { useApp } from '../../application/AppContext';
import { getTokenBalance } from '../../application/billingService';
import { APP_CONFIG, MONETIZATION_CONFIG } from '../../core/constants';
import { interpolate } from '../../core/i18n';
import {
  PRO_SUBSCRIPTION_PRODUCTS,
  TOKEN_PACK_PRODUCTS,
  type ProPlanProduct,
} from '../../domain/entities/billing';

type PaywallTab = 'pro' | 'tokens';

export const PaywallModal: React.FC = () => {
  const {
    dict,
    entitlements,
    paywallOpen,
    paywallContext,
    setPaywallOpen,
    buyProduct,
    restorePurchases,
    storePrices,
    storeProductMeta,
    refreshStorePrices,
  } = useApp();

  const [tab, setTab] = useState<PaywallTab>('pro');
  const [selectedId, setSelectedId] = useState<string>(MONETIZATION_CONFIG.PRODUCTS.PRO_YEARLY);
  const [busy, setBusy] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);
  const [infoText, setInfoText] = useState<string | null>(null);

  useEffect(() => {
    if (!paywallOpen) {
      setErrorText(null);
      setInfoText(null);
      return;
    }
    setTab('pro');
    setSelectedId(MONETIZATION_CONFIG.PRODUCTS.PRO_YEARLY);
    void refreshStorePrices();
  }, [paywallOpen, refreshStorePrices]);

  if (!paywallOpen) return null;

  const tokenBalance = getTokenBalance(entitlements);
  const visiblePlans: readonly ProPlanProduct[] =
    tab === 'pro' ? PRO_SUBSCRIPTION_PRODUCTS : TOKEN_PACK_PRODUCTS;

  const yearlyMeta = storeProductMeta[MONETIZATION_CONFIG.PRODUCTS.PRO_YEARLY];
  const yearlyTrialEligible = Boolean(
    yearlyMeta?.hasFreeTrial && yearlyMeta?.isEligibleForIntroOffer && (yearlyMeta?.freeTrialDays ?? 0) > 0,
  );
  const yearlyTrialDays = yearlyMeta?.freeTrialDays || 3;

  const headerTitle =
    paywallContext === 'export_ready'
      ? dict.paywall.contextExportTitle
      : paywallContext === 'pdf_save'
        ? dict.paywall.contextPdfTitle
        : dict.paywall.title;

  const headerSubtitle =
    paywallContext === 'export_ready'
      ? dict.paywall.contextExportSubtitle
      : paywallContext === 'pdf_save'
        ? dict.paywall.contextPdfSubtitle
        : dict.paywall.subtitle;

  const features = [
    dict.paywall.featurePdf,
    dict.paywall.featureMedia,
    dict.paywall.featureOcrRaw,
    dict.paywall.featureBatch,
  ];

  const handleTabSwitch = (nextTab: PaywallTab) => {
    setTab(nextTab);
    setErrorText(null);
    setInfoText(null);
    if (nextTab === 'pro') {
      setSelectedId(MONETIZATION_CONFIG.PRODUCTS.PRO_YEARLY);
    } else {
      setSelectedId(MONETIZATION_CONFIG.PRODUCTS.TOKENS_50);
    }
  };

  const selectedPlan =
    visiblePlans.find((p) => p.productId === selectedId) ?? visiblePlans[0];
  const selectedPrice =
    storePrices[selectedPlan.productId] || selectedPlan.fallbackPriceDisplay;

  const ctaText = (() => {
    if (selectedPlan.kind === 'yearly') {
      return yearlyTrialEligible
        ? interpolate(dict.paywall.ctaStartTrial, {
            days: yearlyTrialDays,
            price: selectedPrice,
          })
        : interpolate(dict.paywall.ctaYearly, { price: selectedPrice });
    }
    if (selectedPlan.kind === 'monthly') {
      return interpolate(dict.paywall.ctaMonthly, { price: selectedPrice });
    }
    if (selectedPlan.kind === 'lifetime') {
      return interpolate(dict.paywall.ctaLifetime, { price: selectedPrice });
    }
    if (selectedPlan.kind === 'tokens_50') {
      return interpolate(dict.paywall.ctaTokens, { count: 50, price: selectedPrice });
    }
    return interpolate(dict.paywall.ctaTokens, { count: 15, price: selectedPrice });
  })();

  const handleContinue = async () => {
    setBusy(true);
    setErrorText(null);
    setInfoText(null);
    try {
      const res = await buyProduct(selectedPlan.productId);
      if (res.purchased) {
        setPaywallOpen(false);
      } else if (res.pending) {
        setInfoText(dict.paywall.purchasePending);
      } else if (res.errorMessage) {
        setErrorText(res.errorMessage);
      }
    } finally {
      setBusy(false);
    }
  };

  const handleRestore = async () => {
    setBusy(true);
    setErrorText(null);
    setInfoText(null);
    try {
      const res = await restorePurchases();
      if (res.restored) {
        setPaywallOpen(false);
      } else if (res.errorMessage) {
        setErrorText(res.errorMessage);
      } else {
        setInfoText(dict.settings.restoreEmpty);
      }
    } finally {
      setBusy(false);
    }
  };

  const modal = (
    <div
      className="modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={headerTitle}
      onClick={(e) => {
        if (e.target === e.currentTarget) setPaywallOpen(false);
      }}
    >
      <div className="modal-sheet">
        <div className="modal-sheet-header">
          <div className="sheet-grabber" />
          <div style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 12 }}>
            <div style={{ minWidth: 0 }}>
              <h2 style={{ margin: 0, fontSize: '1.18rem', fontWeight: 800, letterSpacing: '-0.02em', color: 'var(--text-primary)' }}>
                {headerTitle}
              </h2>
              <p style={{ margin: '4px 0 0 0', fontSize: '0.8rem', color: 'var(--text-muted)', lineHeight: 1.38 }}>
                {headerSubtitle}
              </p>
            </div>
            <button
              type="button"
              className="icon-btn"
              data-testid="paywall-close-btn"
              aria-label={dict.paywall.close}
              onClick={() => setPaywallOpen(false)}
            >
              <X size={19} />
            </button>
          </div>
        </div>

        <div className="modal-sheet-body">
          {/* 2-Tab Clean Switcher: Unlimited Pro vs Pay-Per-Use Tokens */}
          <div className="ios-segmented" role="tablist" aria-label={dict.paywall.title}>
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'pro'}
              data-testid="paywall-tab-pro"
              className={`ios-segmented-btn${tab === 'pro' ? ' is-active' : ''}`}
              onClick={() => handleTabSwitch('pro')}
            >
              {dict.paywall.tabPro}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'tokens'}
              data-testid="paywall-tab-tokens"
              className={`ios-segmented-btn${tab === 'tokens' ? ' is-active' : ''}`}
              onClick={() => handleTabSwitch('tokens')}
            >
              {dict.paywall.tabTokens}
            </button>
          </div>

          {/* Trust Banner */}
          <div
            data-testid="paywall-campaign-banner"
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              gap: 6,
              padding: '7px 10px',
              borderRadius: 'var(--radius-sm)',
              background: 'var(--green-soft)',
              color: 'var(--green-text)',
              fontSize: '0.74rem',
              fontWeight: 700,
              textAlign: 'center',
              lineHeight: 1.35,
            }}
          >
            <ShieldCheck size={15} strokeWidth={2.3} style={{ flexShrink: 0 }} />
            <span>
              {tab === 'pro' ? dict.paywall.proTrustBanner : dict.paywall.campaignBanner}
            </span>
          </div>

          {!entitlements.isPro && tokenBalance > 0 && (
            <div
              data-testid="paywall-balance-banner"
              className="tabular"
              style={{
                fontSize: '0.76rem',
                fontWeight: 600,
                color: 'var(--text-secondary)',
                textAlign: 'center',
              }}
            >
              {interpolate(dict.paywall.balanceBanner, { tokens: tokenBalance })}
            </div>
          )}

          {/* Compact 4-Point Benefits */}
          <div className="ios-group" style={{ background: 'var(--sheet-card)' }}>
            {features.map((feat) => (
              <div key={feat} className="ios-row" style={{ minHeight: 32, padding: '5px 12px' }}>
                <span style={{ display: 'inline-flex', alignItems: 'flex-start', gap: 9, fontSize: '0.79rem', lineHeight: 1.32, color: 'var(--text-primary)' }}>
                  <Check size={14} color="var(--accent)" strokeWidth={2.5} style={{ flexShrink: 0, marginTop: 2 }} />
                  <span>{feat}</span>
                </span>
              </div>
            ))}
          </div>

          {/* Plan Cards for Active Tab */}
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            {visiblePlans.map((plan) => {
              const active = selectedPlan.productId === plan.productId;
              const livePrice = storePrices[plan.productId] || plan.fallbackPriceDisplay;

              const title =
                plan.kind === 'yearly'
                  ? dict.paywall.yearlyTitle
                  : plan.kind === 'monthly'
                    ? dict.paywall.monthlyTitle
                    : plan.kind === 'lifetime'
                      ? dict.paywall.lifetimeTitle
                      : plan.kind === 'tokens_50'
                        ? dict.paywall.tokens50Title
                        : dict.paywall.tokens15Title;

              const sub =
                plan.kind === 'yearly'
                  ? yearlyTrialEligible
                    ? interpolate(dict.paywall.yearlySubTrial, {
                        days: yearlyTrialDays,
                        price: livePrice,
                      })
                    : dict.paywall.yearlySub
                  : plan.kind === 'monthly'
                    ? dict.paywall.monthlySub
                    : plan.kind === 'lifetime'
                      ? dict.paywall.lifetimeSub
                      : plan.kind === 'tokens_50'
                        ? dict.paywall.tokens50Sub
                        : dict.paywall.tokens15Sub;

              const badge =
                plan.kind === 'yearly'
                  ? yearlyTrialEligible
                    ? interpolate(dict.paywall.trialBadge, { days: yearlyTrialDays })
                    : dict.paywall.yearlyBadge
                  : plan.kind === 'lifetime'
                    ? dict.paywall.lifetimeBadge
                    : plan.kind === 'tokens_50'
                      ? dict.paywall.tokens50Badge
                      : plan.kind === 'tokens_15'
                        ? dict.paywall.tokens15Badge
                        : null;

              const priceSuffix =
                plan.kind === 'yearly'
                  ? dict.paywall.perYear
                  : plan.kind === 'monthly'
                    ? dict.paywall.perMonth
                    : '';

              return (
                <button
                  key={plan.productId}
                  type="button"
                  data-testid={`plan-${plan.kind}`}
                  onClick={() => {
                    setSelectedId(plan.productId);
                    setErrorText(null);
                    setInfoText(null);
                  }}
                  style={{
                    width: '100%',
                    minHeight: 58,
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: 10,
                    padding: '10px 14px',
                    borderRadius: 'var(--radius-md)',
                    border: `1.5px solid ${active ? 'var(--accent)' : 'var(--separator)'}`,
                    background: active ? 'var(--accent-soft)' : 'var(--sheet-card)',
                    color: 'var(--text-primary)',
                    textAlign: 'left',
                  }}
                >
                  <div style={{ minWidth: 0 }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                      {plan.group === 'tokens' ? (
                        <Coins size={15} color="var(--accent)" strokeWidth={2.2} style={{ flexShrink: 0 }} />
                      ) : plan.kind === 'yearly' ? (
                        <Sparkles size={15} color="var(--accent)" strokeWidth={2.3} style={{ flexShrink: 0 }} />
                      ) : (
                        <Crown size={15} color="var(--accent)" strokeWidth={2.3} style={{ flexShrink: 0 }} />
                      )}
                      <span style={{ fontWeight: 700, fontSize: '0.94rem', color: 'var(--text-primary)' }}>
                        {title}
                      </span>
                      {badge && (
                        <span
                          style={{
                            padding: '2px 7px',
                            borderRadius: 'var(--radius-full)',
                            background:
                              plan.kind === 'yearly' || plan.kind === 'lifetime'
                                ? 'var(--green)'
                                : 'var(--accent)',
                            color: '#FFFFFF',
                            fontSize: '0.62rem',
                            fontWeight: 700,
                            letterSpacing: '0.02em',
                          }}
                        >
                          {badge}
                        </span>
                      )}
                    </div>
                    <div style={{ fontSize: '0.73rem', color: 'var(--text-muted)', marginTop: 2, lineHeight: 1.32 }}>
                      {sub}
                    </div>
                  </div>
                  <div style={{ textAlign: 'right', flexShrink: 0 }}>
                    <div
                      className="tabular"
                      style={{
                        fontWeight: 800,
                        fontSize: '1.02rem',
                        color: active ? 'var(--accent)' : 'var(--text-primary)',
                      }}
                    >
                      {livePrice}
                    </div>
                    {priceSuffix && (
                      <div style={{ fontSize: '0.68rem', color: 'var(--text-muted)', fontWeight: 600 }}>
                        {priceSuffix}
                      </div>
                    )}
                  </div>
                </button>
              );
            })}
          </div>

          {errorText && (
            <div
              role="alert"
              style={{
                padding: '9px 12px',
                borderRadius: 'var(--radius-sm)',
                background: 'var(--red-soft)',
                color: 'var(--red-text)',
                fontSize: '0.79rem',
                fontWeight: 600,
                lineHeight: 1.4,
                textAlign: 'center',
              }}
            >
              {errorText}
            </div>
          )}

          {infoText && (
            <div
              role="status"
              style={{
                padding: '9px 12px',
                borderRadius: 'var(--radius-sm)',
                background: 'var(--accent-soft)',
                color: 'var(--accent)',
                fontSize: '0.79rem',
                fontWeight: 600,
                lineHeight: 1.4,
                textAlign: 'center',
              }}
            >
              {infoText}
            </div>
          )}

          <button
            type="button"
            className="btn btn-primary btn-lg"
            disabled={busy}
            data-testid="paywall-continue-btn"
            onClick={() => void handleContinue()}
            style={{ width: '100%' }}
          >
            {busy ? '...' : ctaText}
          </button>

          <button
            type="button"
            className="btn btn-ghost"
            disabled={busy}
            data-testid="paywall-restore-btn"
            onClick={() => void handleRestore()}
            style={{ width: '100%', minHeight: 34, padding: '6px 12px', fontSize: '0.84rem' }}
          >
            {dict.paywall.restorePurchases}
          </button>

          <p style={{ margin: 0, fontSize: '0.67rem', color: 'var(--text-muted)', lineHeight: 1.4, textAlign: 'center' }}>
            {tab === 'pro' ? dict.paywall.subscriptionDisclosure : dict.paywall.autoRenewalDisclosure}
          </p>

          <div style={{ display: 'flex', justifyContent: 'center', gap: 20, fontSize: '0.76rem' }}>
            <a
              href={APP_CONFIG.privacyPolicyUrl}
              target="_blank"
              rel="noopener noreferrer"
              style={{ color: 'var(--text-muted)', textDecoration: 'none', padding: '4px 4px' }}
            >
              {dict.settings.privacyPolicy}
            </a>
            <a
              href={APP_CONFIG.termsOfUseUrl}
              target="_blank"
              rel="noopener noreferrer"
              style={{ color: 'var(--text-muted)', textDecoration: 'none', padding: '4px 4px' }}
            >
              {dict.settings.termsOfUse}
            </a>
          </div>
        </div>
      </div>
    </div>
  );

  return typeof document !== 'undefined' ? createPortal(modal, document.body) : modal;
};
