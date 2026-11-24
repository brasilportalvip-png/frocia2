// @vitest-environment happy-dom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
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
  vi.unstubAllGlobals();
});

describe('TRAVA-A06: Caracterização do CostEstimationModal', () => {
  it('TRAVA-A06: não renderiza conteúdo quando isOpen é falso', async () => {
    await act(async () => {
      root.render(
        <CostEstimationModal
          isOpen={false}
          onClose={vi.fn()}
          onConfirm={vi.fn()}
          operationType="Refatoração de Código"
          estimatedCredits={15}
          maxCreditLimit={30}
          userBalance={50}
          description="Operação complexa de IA com análise profunda"
        />
      );
    });

    expect(container.innerHTML).toBe('');
  });

  it('TRAVA-A06: exibe dados da operação, saldo suficiente e permite confirmar e cancelar', async () => {
    const handleClose = vi.fn();
    const handleConfirm = vi.fn();

    await act(async () => {
      root.render(
        <CostEstimationModal
          isOpen={true}
          onClose={handleClose}
          onConfirm={handleConfirm}
          operationType="Refatoração de Código"
          estimatedCredits={15}
          maxCreditLimit={30}
          userBalance={50}
          description="Operação complexa de IA com análise profunda"
        />
      );
    });

    expect(container.textContent).toContain('Confirmação de Transação de IA');
    expect(container.textContent).toContain('Estimativa Transacional Segura');
    expect(container.textContent).toContain('Refatoração de Código');
    expect(container.textContent).toContain('Operação complexa de IA com análise profunda');
    expect(container.textContent).toContain('15');
    expect(container.textContent).toContain('30');
    expect(container.textContent).toContain('50 Créditos');

    // Botão de autorizar deve estar habilitado
    const buttons = Array.from(container.querySelectorAll('button'));
    const confirmButton = buttons.find(b => b.textContent?.includes('Autorizar & Executar'));
    expect(confirmButton).toBeDefined();
    expect(confirmButton?.disabled).toBe(false);

    // Clicar em autorizar
    await act(async () => {
      confirmButton?.click();
    });
    expect(handleConfirm).toHaveBeenCalledTimes(1);

    // Clicar em cancelar
    const cancelButton = buttons.find(b => b.textContent?.includes('Cancelar'));
    expect(cancelButton).toBeDefined();
    await act(async () => {
      cancelButton?.click();
    });
    expect(handleClose).toHaveBeenCalledTimes(1);

    // Não deve exibir aviso de saldo insuficiente
    expect(container.textContent).not.toContain('Saldo insuficiente. Adicione mais créditos para prosseguir.');
  });

  it('TRAVA-A06: exibe aviso de saldo insuficiente e desabilita botão de autorização quando saldo < créditos', async () => {
    const handleConfirm = vi.fn();

    await act(async () => {
      root.render(
        <CostEstimationModal
          isOpen={true}
          onClose={vi.fn()}
          onConfirm={handleConfirm}
          operationType="Geração de Imagens HD"
          estimatedCredits={25}
          maxCreditLimit={50}
          userBalance={10}
          description="Geração de lote de imagens de alta resolução"
        />
      );
    });

    expect(container.textContent).toContain('Saldo insuficiente. Adicione mais créditos para prosseguir.');
    expect(container.textContent).toContain('10 Créditos');

    const buttons = Array.from(container.querySelectorAll('button'));
    const confirmButton = buttons.find(b => b.textContent?.includes('Autorizar & Executar'));
    expect(confirmButton).toBeDefined();
    expect(confirmButton?.disabled).toBe(true);

    await act(async () => {
      confirmButton?.click();
    });
    expect(handleConfirm).not.toHaveBeenCalled();
  });
});
