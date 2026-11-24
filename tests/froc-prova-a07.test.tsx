// @vitest-environment happy-dom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ExportModal } from '../src/components/ExportModal';

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});

describe('A07: Modal de exportação acessibilidade', () => {
  it('A07: deve possuir role="dialog", aria-modal="true" e botão fechar com rótulo acessível', async () => {
    const dummySite = {
      title: 'Projeto Teste',
      html: '<h1>Teste</h1>',
    };

    await act(async () => {
      root.render(
        <ExportModal site={dummySite} isOpen={true} onClose={() => {}} />
      );
    });

    const dialog = container.querySelector('[role="dialog"]');
    expect(dialog).not.toBeNull();
    expect(dialog?.getAttribute('aria-modal')).toBe('true');

    // Botão fechar deve ter um aria-label ou texto acessível
    const closeButtons = Array.from(container.querySelectorAll('button'));
    const accessibleCloseButton = closeButtons.find(btn => {
      const label = btn.getAttribute('aria-label') || btn.textContent?.trim();
      return /fechar|close/i.test(label || '');
    });
    expect(accessibleCloseButton).toBeDefined();
  });
});
