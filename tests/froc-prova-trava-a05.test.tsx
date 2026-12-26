// @vitest-environment happy-dom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AI_MODELS, ModelSelectorModal } from '../src/components/ModelSelectorModal';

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

describe('ModelSelectorModal - Trava de Caracterização', () => {
  it('TRAVA-A05: exporta lista AI_MODELS com modelos esperados e atributos corretos', () => {
    expect(AI_MODELS).toHaveLength(2);

    const flash = AI_MODELS.find((m) => m.id === 'gemini-3.6-flash');
    expect(flash).toBeDefined();
    expect(flash?.name).toBe('Gemini 3.6 Flash');
    expect(flash?.provider).toBe('Google');
    expect(flash?.badge).toBe('Fixo');
    expect(flash?.speed).toBe('Rápida');
    expect(flash?.recommendedFor).toBe('Quem prefere respostas sempre do mesmo modelo');

    const auto = AI_MODELS.find((m) => m.id === 'auto');
    expect(auto?.name).toBe('Automático');

    // Nenhuma opção sem modelo real no servidor.
    expect(AI_MODELS.map((m) => m.id)).not.toContain('froc-ia-ultra-omni');
  });

  it('TRAVA-A05: não renderiza conteúdo quando isOpen for falso', async () => {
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
    expect(container.querySelector('[role="dialog"]')).toBeNull();
  });

  it('TRAVA-A05: renderiza modal aberto com acessibilidade dialog, título e estrutura de texto', async () => {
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

    const dialog = container.querySelector('[role="dialog"]') as HTMLElement;
    expect(dialog).not.toBeNull();
    expect(dialog.getAttribute('aria-modal')).toBe('true');
    expect(dialog.getAttribute('aria-labelledby')).toBe('model-selector-title');

    const title = container.querySelector('#model-selector-title');
    expect(title?.textContent).toBe('Seletor de Modelos de Inteligência Artificial');

    const closeBtn = container.querySelector('button[aria-label="Fechar seletor de modelos"]');
    expect(closeBtn).not.toBeNull();
    expect(closeBtn?.textContent?.trim()).toBe('✕');

    const paragraph = container.querySelector('p');
    expect(paragraph?.textContent).toContain('Escolha o modelo de IA ideal para sua necessidade.');
  });

  it('TRAVA-A05: destaca visualmente o modelo selecionado com badge Ativo', async () => {
    await act(async () => {
      root.render(
        <ModelSelectorModal
          isOpen={true}
          onClose={vi.fn()}
          selectedModel="auto"
          onSelectModel={vi.fn()}
        />
      );
    });

    const activeBadges = Array.from(container.querySelectorAll('span')).filter(
      (el) => el.textContent?.includes('Ativo')
    );
    expect(activeBadges).toHaveLength(1);
    expect(activeBadges[0].textContent).toContain('Ativo');

    // Verifica que o modelo selecionado tem o badge Ativo junto ao título
    const proHeading = Array.from(container.querySelectorAll('h4')).find((h) =>
      h.textContent?.includes('Automático')
    );
    expect(proHeading).toBeDefined();
    expect(proHeading?.textContent).toContain('Ativo');

    const flashHeading = Array.from(container.querySelectorAll('h4')).find((h) =>
      h.textContent?.includes('Gemini 3.6 Flash')
    );
    expect(flashHeading).toBeDefined();
    expect(flashHeading?.textContent).not.toContain('Ativo');
  });

  it('TRAVA-A05: chama onClose e onSelectModel ao clicar no item do modelo', async () => {
    const handleClose = vi.fn();
    const handleSelect = vi.fn();

    await act(async () => {
      root.render(
        <ModelSelectorModal
          isOpen={true}
          onClose={handleClose}
          selectedModel="gemini-3.6-flash"
          onSelectModel={handleSelect}
        />
      );
    });

    const omniHeading = Array.from(container.querySelectorAll('h4')).find((h) =>
      h.textContent?.includes('Automático')
    );
    expect(omniHeading).toBeDefined();

    // Encontra o container clicável do card do modelo
    const modelCard = omniHeading?.closest('.cursor-pointer') as HTMLElement;
    expect(modelCard).not.toBeNull();

    await act(async () => {
      modelCard.click();
    });

    expect(handleSelect).toHaveBeenCalledWith('auto');
    expect(handleClose).toHaveBeenCalledTimes(1);
  });

  it('TRAVA-A05: fecha o modal ao pressionar tecla Escape', async () => {
    const handleClose = vi.fn();

    await act(async () => {
      root.render(
        <ModelSelectorModal
          isOpen={true}
          onClose={handleClose}
          selectedModel="gemini-3.6-flash"
          onSelectModel={vi.fn()}
        />
      );
    });

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    });

    expect(handleClose).toHaveBeenCalledTimes(1);
  });

  it('TRAVA-A05: fecha o modal ao clicar no botão fechar (✕)', async () => {
    const handleClose = vi.fn();

    await act(async () => {
      root.render(
        <ModelSelectorModal
          isOpen={true}
          onClose={handleClose}
          selectedModel="gemini-3.6-flash"
          onSelectModel={vi.fn()}
        />
      );
    });

    const closeBtn = container.querySelector(
      'button[aria-label="Fechar seletor de modelos"]'
    ) as HTMLButtonElement;
    expect(closeBtn).not.toBeNull();

    await act(async () => {
      closeBtn.click();
    });

    expect(handleClose).toHaveBeenCalledTimes(1);
  });
});
