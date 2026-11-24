// @vitest-environment happy-dom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AvatarUploadModal } from '../src/components/AvatarUploadModal';
import { UserProfile } from '../src/types';

vi.mock('../src/context/AuthContext', () => ({
  useAuth: () => ({
    updateUserProfile: vi.fn(),
  }),
}));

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

const mockUser: UserProfile = {
  id: 'user-1',
  name: 'Test User',
  email: 'test@example.com',
  avatarUrl: 'https://example.com/avatar.png',
  role: 'user',
  plan: 'Teste',
  creditsRemaining: 100,
  creditsMax: 100,
  isAuthenticated: true,
};

describe('A08: Modal de avatar sem role dialog e botão de fechar sem aria-label', () => {
  it('A08: o modal deve possuir role="dialog" e o botão de fechar deve ter aria-label acessível', async () => {
    await act(async () => {
      root.render(
        <AvatarUploadModal
          isOpen={true}
          onClose={vi.fn()}
          user={mockUser}
        />
      );
    });

    const dialog = container.querySelector('[role="dialog"]');
    expect(dialog).not.toBeNull();

    const closeBtn = container.querySelector('button[aria-label="Fechar"], button[aria-label*="fechar" i]');
    expect(closeBtn).not.toBeNull();
  });
});
