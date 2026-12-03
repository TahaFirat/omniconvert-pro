import React, { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { Check, Sparkles, X } from 'lucide-react';
import { useApp } from '../../application/AppContext';
import { APP_CONFIG, MONETIZATION_CONFIG } from '../../core/constants';
import { PRO_PLAN_PRODUCTS } from '../../domain/entities/billing';

export const PaywallModal: React.FC = () => {
  const {
    dict,
    paywallOpen,
    setPaywallOpen,
    buyProduct,
    restorePurchases,
    storePrices,
    refreshStorePrices,
  } = useApp();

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
    void refreshStorePrices();
  }, [paywallOpen, refreshStorePrices]);

  if (!paywallOpen) return null;

  const features = [
    dict.paywall.featureBatch,
    dict.paywall.featurePdf,
    dict.paywall.featureMedia,
    dict.paywall.featureOcrRaw,
  ];

  const handleContinue = async () => {
    setBusy(true);
    setErrorText(null);
    setInfoText(null);
    try {
      const res = await buyProduct(selectedId);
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
      aria-label={dict.paywall.title}
      onClick={(e) => {
        if (e.target === e.currentTarget) setPaywallOpen(false);
      }}
    >
      <div className="modal-sheet">
        <div className="modal-sheet-header">
          <div className="sheet-grabber" />
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
            <div style={{ minWidth: 0 }}>
              <h2 style={{ margin: 0, fontSize: '1.22rem', fontWeight: 700, letterSpacing: '-0.02em', color: 'var(--text-primary)' }}>
                {dict.paywall.title}
              </h2>
              <p style={{ margin: '4px 0 0 0', fontSize: '0.84rem', color: 'var(--text-muted)', lineHeight: 1.4 }}>
                {dict.paywall.subtitle}
              </p>
            </div>
            <button
              type="button"
              className="icon-btn"
              aria-label={dict.paywall.close}
              onClick={() => setPaywallOpen(false)}
            >
              <X size={19} />
            </button>
          </div>
        </div>

        <div className="modal-sheet-body">
          {/* Clean Launch Campaign Banner (100% App Store Guideline 3.1.2 compliant, matches live StoreKit prices) */}
          <div
            data-testid="paywall-campaign-banner"
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              gap: 6,
              padding: '7px 12px',
              borderRadius: 'var(--radius-sm)',
              background: 'var(--accent-soft)',
              color: 'var(--accent)',
              fontSize: '0.78rem',
              fontWeight: 700,
              textAlign: 'center',
            }}
          >
            <Sparkles size={14} strokeWidth={2.3} style={{ flexShrink: 0 }} />
            <span>{dict.paywall.campaignBanner}</span>
          </div>

          {/* Clean 4-Point Pro Benefits (Compact zero-clip fit) */}
          <div className="ios-group" style={{ background: 'var(--sheet-card)' }}>
            {features.map((feat) => (
              <div key={feat} className="ios-row" style={{ minHeight: 38, padding: '8px 12px' }}>
                <span style={{ display: 'inline-flex', alignItems: 'flex-start', gap: 9, fontSize: '0.84rem', lineHeight: 1.34, color: 'var(--text-primary)' }}>
                  <Check size={16} color="var(--accent)" strokeWidth={2.4} style={{ flexShrink: 0, marginTop: 2 }} />
                  <span>{feat}</span>
                </span>
              </div>
            ))}
          </div>

          {/* Fair 3-Plan Selector with Live StoreKit 2 Prices */}
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            {PRO_PLAN_PRODUCTS.map((plan) => {
              const active = selectedId === plan.productId;
              const title =
                plan.kind === 'yearly'
                  ? dict.paywall.yearlyTitle
                  : plan.kind === 'lifetime'
                    ? dict.paywall.lifetimeTitle
                    : dict.paywall.monthlyTitle;
              const sub =
                plan.kind === 'yearly'
                  ? dict.paywall.yearlySub
                  : plan.kind === 'lifetime'
                    ? dict.paywall.lifetimeSub
                    : dict.paywall.monthlySub;
              const livePrice = storePrices[plan.productId] || plan.fallbackPriceDisplay;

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
                    <div style={{ display: 'flex', alignItems: 'center', gap: 7, flexWrap: 'wrap' }}>
                      <span style={{ fontWeight: 700, fontSize: '0.96rem', color: 'var(--text-primary)' }}>{title}</span>
                      {plan.kind === 'yearly' && (
                        <span
                          style={{
                            padding: '2px 7px',
                            borderRadius: 'var(--radius-full)',
                            background: 'var(--accent)',
                            color: '#FFFFFF',
                            fontSize: '0.65rem',
                            fontWeight: 700,
                            letterSpacing: '0.02em',
                          }}
                        >
                          {dict.paywall.yearlyBadge}
                        </span>
                      )}
                    </div>
                    <div style={{ fontSize: '0.76rem', color: 'var(--text-muted)', marginTop: 2 }}>
                      {sub}
                    </div>
                  </div>
                  <div className="tabular" style={{ fontWeight: 700, fontSize: '1.06rem', color: active ? 'var(--accent)' : 'var(--text-primary)', flexShrink: 0 }}>
                    {livePrice}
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
                fontSize: '0.8rem',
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
                fontSize: '0.8rem',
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
            {busy ? '...' : dict.paywall.continueCta}
          </button>

          <button
            type="button"
            className="btn btn-ghost"
            disabled={busy}
            data-testid="paywall-restore-btn"
            onClick={() => void handleRestore()}
            style={{ width: '100%', minHeight: 38, padding: '6px 12px', fontSize: '0.88rem' }}
          >
            {dict.paywall.restorePurchases}
          </button>

          <p style={{ margin: 0, fontSize: '0.7rem', color: 'var(--text-muted)', lineHeight: 1.42, textAlign: 'center' }}>
            {dict.paywall.autoRenewalDisclosure}
          </p>

          <div style={{ display: 'flex', justifyContent: 'center', gap: 20, fontSize: '0.78rem' }}>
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
