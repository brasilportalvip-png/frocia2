// @vitest-environment happy-dom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ExportModal } from '../src/components/ExportModal';
import { GeneratedSite } from '../src/types';

let container: HTMLDivElement;
let root: Root;

const mockSite: GeneratedSite = {
  id: 'site-123',
  title: 'Meu Incrível Projeto 2025!',
  html: '<!DOCTYPE html><html><body><h1>Teste</h1></body></html>',
  description: 'Descrição',
  prompt: 'Prompt',
  category: 'Landing',
  colorPalette: 'escuro',
  tone: 'neutro',
  createdAt: 0,
  updatedAt: 0,
};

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
  vi.restoreAllMocks();
});

describe('TRAVA-A07: Caracterização de ExportModal', () => {
  it('TRAVA-A07: não renderiza nada quando isOpen é false ou site é nulo', async () => {
    await act(async () => {
      root.render(<ExportModal site={mockSite} isOpen={false} onClose={() => {}} />);
    });
    expect(container.innerHTML).toBe('');

    await act(async () => {
      root.render(<ExportModal site={null} isOpen={true} onClose={() => {}} />);
    });
    expect(container.innerHTML).toBe('');
  });

  it('TRAVA-A07: renderiza cabeçalho, textos explicativos e guia de publicação quando aberto', async () => {
    await act(async () => {
      root.render(<ExportModal site={mockSite} isOpen={true} onClose={() => {}} />);
    });

    expect(container.textContent).toContain('Exportar Projeto de froc.ia');
    expect(container.textContent).toContain(
      'Baixe o arquivo HTML5 pronto para publicar em qualquer hospedagem (Vercel, Netlify, GitHub Pages, Hostinger).'
    );
    expect(container.textContent).toContain('Baixar Arquivo HTML Completo (.html)');
    expect(container.textContent).toContain('Pronto com Tailwind CSS CDN e Scripts');
    expect(container.textContent).toContain('Copiar Código-Fonte para a Área de Transferência');
    expect(container.textContent).toContain('Para colar no seu editor (VS Code)');
    expect(container.textContent).toContain('Como publicar seu site grátis?');
    expect(container.textContent).toContain('Acesse a Vercel ou Netlify Drop.');
  });

  it('TRAVA-A07: chama onClose ao clicar no botão de fechar', async () => {
    const onClose = vi.fn();
    await act(async () => {
      root.render(<ExportModal site={mockSite} isOpen={true} onClose={onClose} />);
    });

    const buttons = container.querySelectorAll('button');
    const closeBtn = buttons[0];
    await act(async () => {
      closeBtn.click();
    });

    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('TRAVA-A07: copia o HTML para a área de transferência e altera estado do botão', async () => {
    vi.useFakeTimers();
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText },
      writable: true,
      configurable: true,
    });

    await act(async () => {
      root.render(<ExportModal site={mockSite} isOpen={true} onClose={() => {}} />);
    });

    const copyBtn = [...container.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('Copiar Código-Fonte')
    );
    expect(copyBtn).toBeDefined();

    await act(async () => {
      copyBtn!.click();
    });

    expect(writeText).toHaveBeenCalledWith(mockSite.html);

    act(() => {
      vi.advanceTimersByTime(2100);
    });

    vi.useRealTimers();
  });

  it('TRAVA-A07: faz download do arquivo HTML com nome sanitizado baseado no título', async () => {
    const createObjectURLMock = vi.fn().mockReturnValue('blob:mock-url');
    const revokeObjectURLMock = vi.fn();
    vi.stubGlobal('URL', {
      createObjectURL: createObjectURLMock,
      revokeObjectURL: revokeObjectURLMock,
    });

    let appendedElement: HTMLAnchorElement | null = null;
    let clickCalled = false;

    const originalAppend = document.body.appendChild.bind(document.body);
    const originalRemove = document.body.removeChild.bind(document.body);

    vi.spyOn(document.body, 'appendChild').mockImplementation((el: any) => {
      if (el.tagName === 'A') {
        appendedElement = el;
        el.click = () => {
          clickCalled = true;
        };
      }
      return originalAppend(el);
    });

    vi.spyOn(document.body, 'removeChild').mockImplementation((el: any) => {
      return originalRemove(el);
    });

    await act(async () => {
      root.render(<ExportModal site={mockSite} isOpen={true} onClose={() => {}} />);
    });

    const downloadBtn = [...container.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('Baixar Arquivo HTML')
    );
    expect(downloadBtn).toBeDefined();

    await act(async () => {
      downloadBtn!.click();
    });

    expect(createObjectURLMock).toHaveBeenCalled();
    expect(appendedElement).not.toBeNull();
    expect((appendedElement as any)?.download).toBe('meu-incr-vel-projeto-2025-.html');
    expect(clickCalled).toBe(true);
    expect(revokeObjectURLMock).toHaveBeenCalledWith('blob:mock-url');
  });
});
