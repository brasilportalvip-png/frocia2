// @vitest-environment happy-dom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CostEstimationModal } from '../src/components/CostEstimationModal';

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

describe('A06: Modal de confirmação de custo sem semântica de diálogo e botão fechar sem aria-label', () => {
  it('A06: deve ter container com role="dialog" ou aria-modal="true" e botão fechar com aria-label acessível', async () => {
    await act(async () => {
      root.render(
        <CostEstimationModal
          isOpen={true}
          onClose={() => {}}
          onConfirm={() => {}}
          operationType="Geração Avançada"
          estimatedCredits={10}
          maxCreditLimit={20}
          userBalance={50}
          description="Operação de teste"
        />
      );
    });

    const dialog = container.querySelector('[role="dialog"]');
    expect(dialog, 'O modal de confirmação de custo deve possuir role="dialog"').not.toBeNull();

    const closeButton = container.querySelector('button[aria-label*="echar" i]');
    expect(closeButton, 'O botão de fechar deve possuir aria-label acessível indicando ação de fechar').not.toBeNull();
  });
});
