import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { PDFDocument } from 'pdf-lib';
import { beforeEach, describe, expect, it } from 'vitest';
import { App } from '../App';

function createSampleJsonFile(): File {
  const payload = JSON.stringify([{ id: 1, title: 'OmniConvert' }], null, 2);
  return new File([payload], 'data.json', { type: 'application/json' });
}

async function createSamplePdfFile(name: string, pages = 1): Promise<File> {
  const doc = await PDFDocument.create();
  for (let i = 0; i < pages; i++) {
    doc.addPage([400, 600]);
  }
  const bytes = await doc.save();
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return new File([copy], name, { type: 'application/pdf' });
}

describe('OmniConvert Pro UI, PDF Merge, Preview & Store Compliance Flows', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it('toggles Offline Mode from TopBar and displays subtle offline status', () => {
    render(<App />);
    const toggle = screen.getByTestId('offline-lock-toggle');
    expect(toggle).toHaveAttribute('aria-pressed', 'false');

    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByTestId('offline-lock-banner')).toBeInTheDocument();
  });

  it('runs a real local JSON -> YAML conversion end-to-end and opens Preview modal', async () => {
    render(<App />);
    const fileInput = screen.getByTestId('file-input');
    fireEvent.change(fileInput, { target: { files: [createSampleJsonFile()] } });

    const chooseBtn = await screen.findByTestId('choose-target-btn');
    // Dock CTA sits cleanly outside scroll-viewport while BottomNav is visible
    expect(screen.getByTestId('nav-convert')).toBeInTheDocument();
    fireEvent.click(chooseBtn);

    const yamlOpt = await screen.findByTestId('target-option-yaml');
    // Inside ToolWorkspaceSheet, TopBar and BottomNav MUST NOT exist in the DOM at all
    expect(screen.queryByTestId('nav-convert')).not.toBeInTheDocument();
    expect(screen.queryByTestId('offline-lock-toggle')).not.toBeInTheDocument();
    fireEvent.click(yamlOpt);

    const startBtn = screen.getByTestId('start-conversion-btn');
    fireEvent.click(startBtn);

    await waitFor(() => {
      expect(screen.getByTestId('queue-job-completed')).toBeInTheDocument();
    });

    // Open live preview modal and verify converted YAML content is shown
    fireEvent.click(screen.getByTestId('queue-preview-btn'));
    expect(await screen.findByText(/OmniConvert/)).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('preview-close-btn'));

    // Rename the converted output file directly from QueueScreen
    fireEvent.click(screen.getByTestId('queue-rename-btn'));
    const renameInput = await screen.findByTestId('rename-file-input');
    fireEvent.change(renameInput, { target: { value: 'rapor_guncel' } });
    fireEvent.click(screen.getByTestId('rename-file-confirm-btn'));
    expect(await screen.findByText('rapor_guncel.yaml')).toBeInTheDocument();
  });

  it('completes the guided PDF Merge workflow with 2 PDFs end-to-end', async () => {
    const pdf1 = await createSamplePdfFile('sozlesme_1.pdf', 1);
    const pdf2 = await createSamplePdfFile('ek_2.pdf', 2);

    render(<App />);
    fireEvent.click(screen.getByTestId('tool-card-pdf-merge'));

    const wsInput = await screen.findByTestId('workspace-file-input');
    fireEvent.change(wsInput, { target: { files: [pdf1, pdf2] } });

    const mergeBtn = await screen.findByTestId('start-conversion-btn');
    await waitFor(() => {
      expect(mergeBtn).not.toBeDisabled();
    });

    fireEvent.click(mergeBtn);

    await waitFor(() => {
      expect(screen.getByTestId('queue-job-completed')).toBeInTheDocument();
    });
  });

  it('opens Token & Unlimited Paywall (15 Tokens, 50 Tokens, Lifetime) with Restore Purchases and gates 2nd save after 1 free right', async () => {
    render(<App />);
    // 1. Open Paywall from Settings and verify zero subscriptions — only 15 Tokens, 50 Tokens & Lifetime!
    fireEvent.click(screen.getByTestId('nav-settings'));
    fireEvent.click(await screen.findByTestId('open-paywall-btn'));

    expect(await screen.findByTestId('plan-tokens_15')).toBeInTheDocument();
    expect(screen.getByTestId('plan-tokens_50')).toBeInTheDocument();
    expect(screen.getByTestId('plan-lifetime')).toBeInTheDocument();
    expect(screen.getByTestId('paywall-restore-btn')).toBeInTheDocument();
    expect(screen.queryByTestId('plan-monthly')).not.toBeInTheDocument();
    expect(screen.queryByTestId('plan-yearly')).not.toBeInTheDocument();

    // Close paywall, convert 2 JSON -> YAML files, verify 1st save uses 1 free right & 2nd save opens Paywall!
    fireEvent.click(screen.getByRole('button', { name: /Kapat|Close/i }));
    fireEvent.click(screen.getByTestId('nav-convert'));

    const fileInput = screen.getByTestId('file-input');
    fireEvent.change(fileInput, {
      target: {
        files: [
          new File([JSON.stringify({ a: 1 })], 'dosya1.json', { type: 'application/json' }),
          new File([JSON.stringify({ b: 2 })], 'dosya2.json', { type: 'application/json' }),
        ],
      },
    });

    fireEvent.click(await screen.findByTestId('choose-target-btn'));
    fireEvent.click(await screen.findByTestId('target-option-yaml'));
    fireEvent.click(screen.getByTestId('start-conversion-btn'));

    await waitFor(() => {
      expect(screen.getAllByTestId('queue-job-completed').length).toBe(2);
    });

    const shareBtns = screen.getAllByTestId('queue-share-btn');
    // 1st file save uses the 1 free right (no paywall!)
    fireEvent.click(shareBtns[0]);
    await waitFor(() => {
      expect(screen.queryByTestId('plan-tokens_50')).not.toBeInTheDocument();
    });

    // Re-saving the SAME 1st file costs 0 extra tokens (already unlocked!)
    fireEvent.click(shareBtns[0]);
    await waitFor(() => {
      expect(screen.queryByTestId('plan-tokens_50')).not.toBeInTheDocument();
    });

    // 2nd distinct file save triggers Token & Unlimited Paywall!
    fireEvent.click(shareBtns[1]);
    expect(await screen.findByTestId('plan-tokens_50')).toBeInTheDocument();

    // Buying 15 Tokens right from the save-triggered Paywall deducts 1 token for the pending 2nd file (15 -> 14)!
    fireEvent.click(screen.getByTestId('plan-tokens_15'));
    fireEvent.click(screen.getByTestId('paywall-continue-btn'));
    await waitFor(() => {
      expect(screen.queryByTestId('plan-tokens_50')).not.toBeInTheDocument();
    });
    await waitFor(
      () => {
        expect(screen.getByTestId('topbar-balance-btn')).toHaveTextContent('14');
      },
      { timeout: 2000 },
    );
  });

  it('opens PDF Text Editor exclusively with TopBar and BottomNav hidden', async () => {
    render(<App />);
    fireEvent.click(screen.getByTestId('tool-card-pdf-edit'));

    expect(await screen.findByTestId('pdf-editor-pick-btn')).toBeInTheDocument();
    expect(screen.queryByTestId('nav-convert')).not.toBeInTheDocument();
    expect(screen.queryByTestId('offline-lock-toggle')).not.toBeInTheDocument();

    fireEvent.click(screen.getByTestId('pdf-editor-close-btn'));
    expect(await screen.findByTestId('nav-convert')).toBeInTheDocument();
  });

  it('exposes Restore Purchases and Open Source Licenses in Settings', async () => {
    render(<App />);
    fireEvent.click(screen.getByTestId('nav-settings'));

    expect(await screen.findByTestId('settings-restore-btn')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('open-licenses-btn'));
    expect(await screen.findByText(/Capacitor \(Core & iOS\)/i)).toBeInTheDocument();
    expect(await screen.findByText(/PDF\.js/i)).toBeInTheDocument();
    expect(await screen.findByText(/Zero GPL/i)).toBeInTheDocument();
  });
});
