import React, { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { Check, Pencil, X } from 'lucide-react';
import { useApp } from '../../application/AppContext';
import { buildRenamedFileName, splitFileName } from '../../core/fileNameUtils';

interface RenameFileModalProps {
  fileName: string | null;
  onClose: () => void;
  onConfirm: (newFullFileName: string) => void;
}

export const RenameFileModal: React.FC<RenameFileModalProps> = ({
  fileName,
  onClose,
  onConfirm,
}) => {
  const { dict } = useApp();
  const [baseInput, setBaseInput] = useState('');
  const [extension, setExtension] = useState('');

  useEffect(() => {
    if (!fileName) return;
    const parts = splitFileName(fileName);
    setBaseInput(parts.baseName);
    setExtension(parts.extension);
  }, [fileName]);

  if (!fileName) return null;

  const previewName = buildRenamedFileName(baseInput, extension, splitFileName(fileName).baseName);

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!baseInput.trim()) return;
    onConfirm(previewName);
    onClose();
  };

  const modal = (
    <div
      className="modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={dict.queue.renameTitle}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="modal-sheet" style={{ maxWidth: 420 }}>
        <div className="modal-sheet-header">
          <div className="sheet-grabber" />
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10 }}>
            <div style={{ display: 'inline-flex', alignItems: 'center', gap: 8, fontWeight: 700, fontSize: '1.04rem', color: 'var(--text-primary)' }}>
              <Pencil size={17} color="var(--accent)" />
              <span>{dict.queue.renameTitle}</span>
            </div>
            <button
              type="button"
              className="icon-btn"
              onClick={onClose}
              aria-label={dict.paywall.close}
            >
              <X size={18} />
            </button>
          </div>
        </div>

        <form className="modal-sheet-body" onSubmit={handleSubmit}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <input
              type="text"
              className="input-field"
              data-testid="rename-file-input"
              autoFocus
              value={baseInput}
              onChange={(e) => setBaseInput(e.target.value)}
              placeholder={dict.queue.renamePlaceholder}
              style={{ flex: 1 }}
            />
            {extension && (
              <span
                className="tabular"
                style={{
                  padding: '10px 12px',
                  borderRadius: 12,
                  background: 'var(--bg-fill)',
                  color: 'var(--text-secondary)',
                  fontSize: '0.88rem',
                  fontWeight: 700,
                  flexShrink: 0,
                }}
              >
                .{extension}
              </span>
            )}
          </div>

          <div className="truncate" style={{ fontSize: '0.78rem', color: 'var(--text-muted)' }}>
            {previewName}
          </div>

          <div className="grid-2">
            <button type="button" className="btn btn-secondary" onClick={onClose}>
              {dict.offlineLock.cancel}
            </button>
            <button
              type="submit"
              className="btn btn-primary"
              data-testid="rename-file-confirm-btn"
              disabled={!baseInput.trim()}
            >
              <Check size={16} />
              <span>{dict.queue.save}</span>
            </button>
          </div>
        </form>
      </div>
    </div>
  );

  return typeof document !== 'undefined' ? createPortal(modal, document.body) : modal;
};
