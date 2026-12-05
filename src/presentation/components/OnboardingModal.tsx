import React from 'react';
import { createPortal } from 'react-dom';
import { FileEdit, Layers, ShieldCheck, Sparkles, X } from 'lucide-react';
import { useApp } from '../../application/AppContext';

export const OnboardingModal: React.FC = () => {
  const { dict, onboardingOpen, dismissOnboarding } = useApp();

  if (!onboardingOpen) return null;

  const pillars = [
    {
      icon: <FileEdit size={18} color="var(--accent)" strokeWidth={2.2} />,
      title: dict.onboarding.pillarPdfTitle,
      desc: dict.onboarding.pillarPdfDesc,
    },
    {
      icon: <Layers size={18} color="var(--accent)" strokeWidth={2.2} />,
      title: dict.onboarding.pillarConvertTitle,
      desc: dict.onboarding.pillarConvertDesc,
    },
    {
      icon: <ShieldCheck size={18} color="var(--green)" strokeWidth={2.2} />,
      title: dict.onboarding.pillarPrivacyTitle,
      desc: dict.onboarding.pillarPrivacyDesc,
    },
  ];

  const modal = (
    <div
      className="modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={dict.onboarding.title}
      data-testid="onboarding-modal"
    >
      <div className="modal-sheet" style={{ maxWidth: 460 }}>
        <div className="modal-sheet-header">
          <div className="sheet-grabber" />
          <div style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 12 }}>
            <div style={{ minWidth: 0 }}>
              <div
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 5,
                  padding: '3px 9px',
                  borderRadius: 'var(--radius-full)',
                  background: 'var(--accent-soft)',
                  color: 'var(--accent)',
                  fontSize: '0.7rem',
                  fontWeight: 700,
                  marginBottom: 8,
                }}
              >
                <Sparkles size={13} strokeWidth={2.3} />
                <span>{dict.onboarding.badge}</span>
              </div>
              <h2 style={{ margin: 0, fontSize: '1.26rem', fontWeight: 800, letterSpacing: '-0.02em', color: 'var(--text-primary)', lineHeight: 1.22 }}>
                {dict.onboarding.title}
              </h2>
              <p style={{ margin: '5px 0 0 0', fontSize: '0.84rem', color: 'var(--text-muted)', lineHeight: 1.4 }}>
                {dict.onboarding.subtitle}
              </p>
            </div>
            <button
              type="button"
              className="icon-btn"
              data-testid="onboarding-close-btn"
              aria-label={dict.paywall.close}
              onClick={() => dismissOnboarding(false)}
            >
              <X size={19} />
            </button>
          </div>
        </div>

        <div className="modal-sheet-body" style={{ gap: 14 }}>
          <div className="ios-group" style={{ background: 'var(--sheet-card)' }}>
            {pillars.map((item) => (
              <div key={item.title} className="ios-row" style={{ alignItems: 'flex-start', gap: 12, padding: '12px 14px' }}>
                <div
                  style={{
                    width: 36,
                    height: 36,
                    borderRadius: 10,
                    background: 'var(--bg-fill)',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    flexShrink: 0,
                  }}
                >
                  {item.icon}
                </div>
                <div style={{ minWidth: 0, flex: 1 }}>
                  <div style={{ fontWeight: 700, fontSize: '0.9rem', color: 'var(--text-primary)', lineHeight: 1.28 }}>
                    {item.title}
                  </div>
                  <div style={{ fontSize: '0.78rem', color: 'var(--text-muted)', marginTop: 2, lineHeight: 1.38 }}>
                    {item.desc}
                  </div>
                </div>
              </div>
            ))}
          </div>

          <button
            type="button"
            className="btn btn-primary btn-lg"
            data-testid="onboarding-plans-btn"
            onClick={() => dismissOnboarding(true)}
            style={{ width: '100%' }}
          >
            {dict.onboarding.primaryCta}
          </button>

          <button
            type="button"
            className="btn btn-ghost"
            data-testid="onboarding-try-preview-btn"
            onClick={() => dismissOnboarding(false)}
            style={{ width: '100%', minHeight: 38, padding: '6px 12px', fontSize: '0.86rem' }}
          >
            {dict.onboarding.secondaryCta}
          </button>
        </div>
      </div>
    </div>
  );

  return typeof document !== 'undefined' ? createPortal(modal, document.body) : modal;
};
