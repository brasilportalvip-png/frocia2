// @vitest-environment happy-dom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ModelSelectorModal } from '../src/components/ModelSelectorModal';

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

describe('A04: Modal de seleção de modelos acessibilidade', () => {
  it('A04: deve possuir role="dialog" com aria-modal="true" e botão de fechar com aria-label acessível', async () => {
    await act(async () => {
      root.render(
        <ModelSelectorModal
          isOpen={true}
          onClose={() => {}}
          selectedModel="gemini-2.5-flash"
          onSelectModel={() => {}}
        />
      );
    });

    const dialog = container.querySelector('[role="dialog"]');
    expect(dialog, 'Modal deve possuir role="dialog"').not.toBeNull();
    expect(dialog?.getAttribute('aria-modal')).toBe('true');

    const closeButton = container.querySelector('button');
    expect(
      closeButton?.getAttribute('aria-label'),
      'Botão de fechar deve possuir atributo aria-label para leitores de tela'
    ).toBeTruthy();
  });
});
