import React from 'react';
import { Coins, Crown, WifiOff } from 'lucide-react';
import { useApp } from '../../application/AppContext';
import { getRemainingFreeExports, getTokenBalance, hasActiveProAccess } from '../../application/billingService';
import { interpolate } from '../../core/i18n';

export const TopBar: React.FC = () => {
  const { activeTab, settings, dict, entitlements, setPaywallOpen, toggleOfflineOnlyMode, hasFullscreenOverlay } = useApp();
  if (hasFullscreenOverlay) return null;
  const isOffline = settings.offlineOnlyMode;
  const isUnlimited = hasActiveProAccess(entitlements);
  const tokenBalance = getTokenBalance(entitlements);
  const remainingFree = getRemainingFreeExports(entitlements);

  const pageTitle =
    activeTab === 'convert'
      ? dict.nav.convert
      : activeTab === 'queue'
        ? dict.nav.queue
        : activeTab === 'history'
          ? dict.nav.history
          : dict.nav.settings;

  const balancePillLabel = isUnlimited
    ? dict.badges.proTag
    : tokenBalance > 0
      ? interpolate(dict.badges.tokensPill, { count: tokenBalance })
      : remainingFree > 0
        ? dict.badges.freeRightPill
        : dict.badges.getTokensPill;

  return (
    <header className="top-bar">
      <div className="top-bar-inner">
        <h1 className="nav-large-title truncate">{pageTitle}</h1>

        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexShrink: 0 }}>
          {!isUnlimited ? (
            <button
              type="button"
              data-testid="topbar-balance-btn"
              onClick={() => setPaywallOpen(true)}
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 5,
                padding: '8px 12px',
                minHeight: 40,
                borderRadius: 'var(--radius-full)',
                background: 'var(--accent-soft)',
                color: 'var(--accent)',
                fontWeight: 700,
                fontSize: '0.8rem',
                whiteSpace: 'nowrap',
              }}
            >
              <Coins size={14} strokeWidth={2.2} />
              <span className="tabular">{balancePillLabel}</span>
            </button>
          ) : (
            <span
              data-testid="topbar-unlimited-badge"
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 5,
                padding: '8px 11px',
                minHeight: 40,
                borderRadius: 'var(--radius-full)',
                background: 'var(--green-soft)',
                color: 'var(--green-text)',
                fontWeight: 700,
                fontSize: '0.78rem',
                whiteSpace: 'nowrap',
              }}
            >
              <Crown size={14} strokeWidth={2.2} />
              <span>{dict.badges.proTag}</span>
            </span>
          )}

          <button
            type="button"
            onClick={toggleOfflineOnlyMode}
            aria-pressed={isOffline}
            aria-label={dict.offlineLock.ariaToggle}
            data-testid="offline-lock-toggle"
            style={{
              display: 'inline-flex',
              alignItems: 'center',
              gap: 6,
              padding: '8px 12px',
              minHeight: 40,
              borderRadius: 'var(--radius-full)',
              border: '0.5px solid var(--separator-strong)',
              background: isOffline ? 'var(--green-soft)' : 'var(--bg-fill)',
              color: isOffline ? 'var(--green-text)' : 'var(--text-secondary)',
              fontWeight: 600,
              fontSize: '0.8rem',
              flexShrink: 0,
              whiteSpace: 'nowrap',
              transition: 'background-color 0.18s ease, color 0.18s ease',
            }}
          >
            <WifiOff size={15} strokeWidth={2.1} />
            <span>{dict.offlineLock.activeShort}</span>
          </button>
        </div>
      </div>

      {isOffline && (
        <div
          role="status"
          data-testid="offline-lock-banner"
          style={{
            maxWidth: 720,
            margin: '8px auto 0 auto',
            fontSize: '0.78rem',
            color: 'var(--green-text)',
            fontWeight: 500,
          }}
        >
          {dict.offlineLock.bannerActive}
        </div>
      )}
    </header>
  );
};
