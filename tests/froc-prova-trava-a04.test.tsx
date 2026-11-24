// @vitest-environment happy-dom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ModelSelectorModal, AI_MODELS } from '../src/components/ModelSelectorModal';

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => {
    root.unmount();
  });
  container.remove();
  vi.unstubAllGlobals();
});

describe('TRAVA-A04: ModelSelectorModal caracterizacao e integridade', () => {
  it('TRAVA-A04: AI_MODELS exporta os modelos esperados com propriedades corretas', () => {
    expect(AI_MODELS).toHaveLength(3);
    expect(AI_MODELS.map(m => m.id)).toEqual([
      'gemini-3.6-flash',
      'gemini-3.1-pro-preview',
      'froc-ia-ultra-omni',
    ]);

    const flash = AI_MODELS.find(m => m.id === 'gemini-3.6-flash')!;
    expect(flash.name).toBe('Gemini 3.6 Flash');
    expect(flash.provider).toBe('Google AI Studio');
    expect(flash.multiplier).toBe('1x Créditos');
    expect(flash.speed).toBe('Rápida');

    const pro = AI_MODELS.find(m => m.id === 'gemini-3.1-pro-preview')!;
    expect(pro.name).toBe('Gemini 3.1 Pro');
    expect(pro.multiplier).toBe('2x Créditos');
    expect(pro.speed).toBe('Balanceada');

    const omni = AI_MODELS.find(m => m.id === 'froc-ia-ultra-omni')!;
    expect(omni.name).toBe('Froc.IA Ultra Omni');
    expect(omni.multiplier).toBe('3x Créditos');
    expect(omni.speed).toBe('Profunda');
  });

  it('TRAVA-A04: nao renderiza nada quando isOpen for falso', async () => {
    await act(async () => {
      root.render(
        <ModelSelectorModal
          isOpen={false}
          onClose={vi.fn()}
          selectedModel="gemini-3.6-flash"
          onSelectModel={vi.fn()}
        />
      );
    });

    expect(container.innerHTML).toBe('');
  });

  it('TRAVA-A04: renderiza titulo, descricao e opcoes de modelo quando isOpen for verdadeiro', async () => {
    await act(async () => {
      root.render(
        <ModelSelectorModal
          isOpen={true}
          onClose={vi.fn()}
          selectedModel="gemini-3.6-flash"
          onSelectModel={vi.fn()}
        />
      );
    });

    expect(container.textContent).toContain('Seletor de Modelos de Inteligência Artificial');
    expect(container.textContent).toContain('Escolha o modelo de IA ideal para sua necessidade');
    expect(container.textContent).toContain('Gemini 3.6 Flash');
    expect(container.textContent).toContain('Gemini 3.1 Pro');
    expect(container.textContent).toContain('Froc.IA Ultra Omni');
    expect(container.textContent).toContain('Ativo');
  });

  it('TRAVA-A04: chama onSelectModel e onClose ao clicar em um modelo', async () => {
    const handleSelectModel = vi.fn();
    const handleClose = vi.fn();

    await act(async () => {
      root.render(
        <ModelSelectorModal
          isOpen={true}
          onClose={handleClose}
          selectedModel="gemini-3.6-flash"
          onSelectModel={handleSelectModel}
        />
      );
    });

    // Encontra o item do segundo modelo (Gemini 3.1 Pro)
    const proHeading = Array.from(container.querySelectorAll('h4')).find(h =>
      h.textContent?.includes('Gemini 3.1 Pro')
    );
    expect(proHeading).toBeDefined();

    const proCard = proHeading?.closest('.cursor-pointer') as HTMLDivElement;
    expect(proCard).not.toBeNull();

    await act(async () => {
      proCard.click();
    });

    expect(handleSelectModel).toHaveBeenCalledWith('gemini-3.1-pro-preview');
    expect(handleClose).toHaveBeenCalledTimes(1);
  });
});
