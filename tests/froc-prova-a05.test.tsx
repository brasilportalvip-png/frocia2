// @vitest-environment happy-dom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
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
  vi.unstubAllGlobals();
});

describe('A05: ModelSelectorModal acessibilidade dos itens selecionáveis', () => {
  it('A05: itens selecionáveis devem possuir role="button" ou serem botões interativos por teclado', async () => {
    const onSelectModel = vi.fn();
    const onClose = vi.fn();

    await act(async () => {
      root.render(
        <ModelSelectorModal
          isOpen={true}
          onClose={onClose}
          selectedModel="gemini-2.5-flash"
          onSelectModel={onSelectModel}
        />
      );
    });

    // Procura por botões ou elementos com role="button" que representam os modelos (ex: "Gemini 2.5 Pro")
    const modelOptions = container.querySelectorAll(
      'button:not([aria-label="Fechar seletor de modelos"]), [role="button"]:not([aria-label="Fechar seletor de modelos"]), [role="option"]'
    );

    // O defeito é que os itens de modelo são <div> simples sem role="button" e sem tabIndex
    expect(modelOptions.length).toBeGreaterThan(0);
  });
});
