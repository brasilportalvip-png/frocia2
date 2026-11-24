// @vitest-environment happy-dom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mockUpdateUserProfile = vi.fn();
vi.mock('../src/context/AuthContext', () => ({
  useAuth: () => ({
    updateUserProfile: mockUpdateUserProfile,
  }),
}));

import { AvatarUploadModal } from '../src/components/AvatarUploadModal';
import { UserProfile } from '../src/types';

describe('AvatarUploadModal - Caracterização / Trava', () => {
  let container: HTMLDivElement;
  let root: Root;

  const mockUser: UserProfile = {
    id: 'user-123',
    name: 'Carlos Silva',
    email: 'carlos@example.com',
    role: 'user',
    plan: 'Teste',
    creditsRemaining: 100,
    creditsMax: 100,
    isAuthenticated: true,
    avatarUrl: 'https://example.com/initial-avatar.jpg',
  };

  beforeEach(() => {
    (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    mockUpdateUserProfile.mockReset();
    vi.useFakeTimers();
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('TRAVA-A08: não renderiza conteúdo no DOM quando isOpen é false', async () => {
    await act(async () => {
      root.render(
        <AvatarUploadModal
          isOpen={false}
          onClose={vi.fn()}
          user={mockUser}
        />
      );
    });

    expect(container.innerHTML).toBe('');
  });

  it('TRAVA-A08: renderiza títulos, preview inicial com imagem e botão de remover quando há avatar', async () => {
    const handleClose = vi.fn();
    await act(async () => {
      root.render(
        <AvatarUploadModal
          isOpen={true}
          onClose={handleClose}
          user={mockUser}
        />
      );
    });

    const title = container.querySelector('h3');
    expect(title?.textContent).toBe('Alterar Foto de Perfil');

    const sub = container.querySelector('p');
    expect(sub?.textContent).toBe('Use uma imagem pública com endereço HTTPS');

    const previewImg = container.querySelector('img[alt="Avatar Preview"]') as HTMLImageElement;
    expect(previewImg).not.toBeNull();
    expect(previewImg.src).toBe(mockUser.avatarUrl);

    const input = container.querySelector('input[type="url"]') as HTMLInputElement;
    expect(input).not.toBeNull();
    expect(input.value).toBe(mockUser.avatarUrl);

    const removeBtn = container.querySelector('button[title="Remover foto atual"]');
    expect(removeBtn).not.toBeNull();

    const saveBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Salvar Foto')
    );
    expect(saveBtn).not.toBeNull();
  });

  it('TRAVA-A08: renderiza fallback com inicial do nome quando usuário não tem avatarUrl', async () => {
    const userWithoutAvatar: UserProfile = {
      ...mockUser,
      avatarUrl: undefined,
      name: 'Beatriz Lima',
    };

    await act(async () => {
      root.render(
        <AvatarUploadModal
          isOpen={true}
          onClose={vi.fn()}
          user={userWithoutAvatar}
        />
      );
    });

    const previewImg = container.querySelector('img[alt="Avatar Preview"]');
    expect(previewImg).toBeNull();

    // Fallback inicial do nome
    const fallbackDiv = container.querySelector('.bg-gradient-to-br');
    expect(fallbackDiv?.textContent?.trim()).toBe('B');

    // Botão de remover não deve ser renderizado quando não há previewUrl
    const removeBtn = container.querySelector('button[title="Remover foto atual"]');
    expect(removeBtn).toBeNull();
  });

  it('TRAVA-A08: digitação no input atualiza preview e botão Salvar Foto dispara updateUserProfile', async () => {
    mockUpdateUserProfile.mockResolvedValueOnce(undefined);
    const handleClose = vi.fn();

    await act(async () => {
      root.render(
        <AvatarUploadModal
          isOpen={true}
          onClose={handleClose}
          user={{ ...mockUser, avatarUrl: '' }}
        />
      );
    });

    const input = container.querySelector('input[type="url"]') as HTMLInputElement;

    // Altera valor do input usando setter de HTMLInputElement para React capturar onChange
    await act(async () => {
      const nativeInputValueSetter = Object.getOwnPropertyDescriptor(
        window.HTMLInputElement.prototype,
        'value'
      )?.set;
      nativeInputValueSetter?.call(input, 'https://images.unsplash.com/new-avatar.jpg');
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.dispatchEvent(new Event('change', { bubbles: true }));
    });

    const saveBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Salvar Foto')
    ) as HTMLButtonElement;

    await act(async () => {
      saveBtn.click();
    });

    expect(mockUpdateUserProfile).toHaveBeenCalledWith(
      'Carlos Silva',
      'https://images.unsplash.com/new-avatar.jpg'
    );

    // Mensagem de sucesso visível
    expect(container.textContent).toContain('Foto de perfil atualizada com sucesso!');

    // Fecha após timer de 1000ms
    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(handleClose).toHaveBeenCalledTimes(1);
  });

  it('TRAVA-A08: exibe mensagem de erro quando updateUserProfile falha', async () => {
    mockUpdateUserProfile.mockRejectedValueOnce(new Error('Falha no upload do avatar'));

    await act(async () => {
      root.render(
        <AvatarUploadModal
          isOpen={true}
          onClose={vi.fn()}
          user={mockUser}
        />
      );
    });

    const saveBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('Salvar Foto')
    ) as HTMLButtonElement;

    await act(async () => {
      saveBtn.click();
    });

    expect(container.textContent).toContain('Falha no upload do avatar');
  });

  it('TRAVA-A08: clicar em remover foto chama updateUserProfile com string vazia e exibe mensagem', async () => {
    mockUpdateUserProfile.mockResolvedValueOnce(undefined);
    const handleClose = vi.fn();

    await act(async () => {
      root.render(
        <AvatarUploadModal
          isOpen={true}
          onClose={handleClose}
          user={mockUser}
        />
      );
    });

    const removeBtn = container.querySelector('button[title="Remover foto atual"]') as HTMLButtonElement;
    expect(removeBtn).not.toBeNull();

    await act(async () => {
      removeBtn.click();
    });

    expect(mockUpdateUserProfile).toHaveBeenCalledWith('Carlos Silva', '');
    expect(container.textContent).toContain('Foto de perfil removida.');

    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(handleClose).toHaveBeenCalledTimes(1);
  });
});
