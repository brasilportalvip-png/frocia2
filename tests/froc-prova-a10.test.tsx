// @vitest-environment happy-dom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CodeViewer } from '../src/components/CodeViewer';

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

describe('A10: Textarea de edição de código sem rótulo ou aria-label associado', () => {
  it('A10: deve possuir accessible name (aria-label ou label associado) no textarea de edição', async () => {
    const fakeSite = {
      html: '<h1>Hello World</h1>',
      css: '',
      js: '',
      title: 'Test',
      id: 'site-1',
    } as any;

    await act(async () => {
      root.render(<CodeViewer site={fakeSite} onUpdateHtml={() => {}} />);
    });

    // Clica no botão "Editar Código" para exibir o textarea
    const editButton = Array.from(container.querySelectorAll('button')).find((btn) =>
      btn.textContent?.includes('Editar Código')
    );
    expect(editButton).toBeDefined();

    await act(async () => {
      editButton?.click();
    });

    const textarea = container.querySelector('textarea');
    expect(textarea).not.toBeNull();

    // O textarea precisa ter um accessible name (aria-label, aria-labelledby, ou label associado)
    const ariaLabel = textarea?.getAttribute('aria-label');
    const ariaLabelledby = textarea?.getAttribute('aria-labelledby');
    const id = textarea?.getAttribute('id');
    const hasLabelElement = id ? !!container.querySelector(`label[for="${id}"]`) : false;

    const accessibleName = ariaLabel || (ariaLabelledby && document.getElementById(ariaLabelledby)?.textContent) || hasLabelElement;

    expect(accessibleName, 'Textarea de edição deve ter um rótulo acessível associado (aria-label ou label)').toBeTruthy();
  });
});
