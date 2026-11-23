import { afterEach, describe, expect, it, vi } from 'vitest';

const db = vi.hoisted(() => ({ reservations: [] as Array<{ id: string; data: Record<string, unknown> }> }));

vi.mock('../server/lib/firebaseAdmin.js', () => ({
  adminApp: undefined,
  adminAuth: undefined,
  getMediaStorageBucket: async () => { throw new Error('sem storage no teste'); },
  hasFullServiceAccountCredentials: () => true,
  isFirebaseAdminConfigured: () => true,
  adminDb: {
    collection: (name: string) => ({
      where: (field: string, _op: string, value: unknown) => ({
        where: (field2: string, _op2: string, value2: unknown) => ({
          limit: () => ({
            get: async () => ({
              docs: name !== 'credit_reservations' ? [] : db.reservations
                .filter((item) => item.data[field] === value && item.data[field2] === value2)
                .map((item) => ({ id: item.id, data: () => item.data })),
            }),
          }),
        }),
      }),
    }),
  },
}));

import { CreditWalletService, InsufficientCreditsError } from '../server/services/creditWalletService.js';
import { messageSizeProblem, MAX_MESSAGE_CONTENT_CHARS } from '../server/routes/conversationRoutes.js';
import { allowedTransitions } from '../server/security/securityEventService.js';
import { INCIDENT_TRANSITIONS } from '../src/services/securityIncidentTransitions.js';

afterEach(() => {
  vi.restoreAllMocks();
  db.reservations = [];
});

describe('créditos reservados presos voltam para o saldo', () => {
  it('devolve só as reservas vencidas (com folga) do próprio usuário', async () => {
    const now = Date.UTC(2026, 10, 23, 12, 0, 0);
    db.reservations = [
      { id: 'vencida', data: { userId: 'u1', status: 'reserved', expiresAt: new Date(now - 60 * 60_000) } },
      { id: 'vencida-agora', data: { userId: 'u1', status: 'reserved', expiresAt: new Date(now - 30_000) } },
      { id: 'valida', data: { userId: 'u1', status: 'reserved', expiresAt: new Date(now + 10 * 60_000) } },
      { id: 'de-outro', data: { userId: 'u2', status: 'reserved', expiresAt: new Date(now - 60 * 60_000) } },
      { id: 'ja-confirmada', data: { userId: 'u1', status: 'confirmed', expiresAt: new Date(now - 60 * 60_000) } },
    ];
    const expire = vi.spyOn(CreditWalletService, 'expireReservation').mockResolvedValue({ success: true, availableAfter: 10 } as any);
    const released = await CreditWalletService.releaseExpiredReservationsForUser('u1', { now, force: true });
    expect(released).toBe(1);
    expect(expire).toHaveBeenCalledTimes(1);
    expect(expire).toHaveBeenCalledWith({ userId: 'u1', reservationId: 'vencida', systemIdempotencyKey: 'auto-expire-vencida' });
  });

  it('não repete a consulta para o mesmo usuário dentro de 1 minuto', async () => {
    const now = Date.UTC(2026, 10, 23, 13, 0, 0);
    db.reservations = [{ id: 'r', data: { userId: 'u3', status: 'reserved', expiresAt: new Date(now - 60 * 60_000) } }];
    const expire = vi.spyOn(CreditWalletService, 'expireReservation').mockResolvedValue({ success: true, availableAfter: 1 } as any);
    await CreditWalletService.releaseExpiredReservationsForUser('u3', { now });
    await CreditWalletService.releaseExpiredReservationsForUser('u3', { now: now + 30_000 });
    expect(expire).toHaveBeenCalledTimes(1);
  });

  it('quando falta crédito, devolve reservas vencidas e tenta reservar mais uma vez', async () => {
    const once = vi.spyOn(CreditWalletService as any, 'reserveCreditsOnce')
      .mockRejectedValueOnce(new InsufficientCreditsError('Saldo insuficiente.'))
      .mockResolvedValueOnce({ success: true, reservationId: 'nova', availableAfter: 0, reservedAfter: 50 });
    vi.spyOn(CreditWalletService, 'releaseExpiredReservationsForUser').mockResolvedValue(2);
    const result = await CreditWalletService.reserveCredits({ userId: 'u4', amount: 50, operation: 'teste', idempotencyKey: 'idem-teste-1' });
    expect(result.reservationId).toBe('nova');
    expect(once).toHaveBeenCalledTimes(2);
  });

  it('sem reservas vencidas, o erro de saldo insuficiente continua o mesmo', async () => {
    vi.spyOn(CreditWalletService as any, 'reserveCreditsOnce').mockRejectedValue(new InsufficientCreditsError('Saldo insuficiente.'));
    vi.spyOn(CreditWalletService, 'releaseExpiredReservationsForUser').mockResolvedValue(0);
    await expect(CreditWalletService.reserveCredits({ userId: 'u5', amount: 50, operation: 'teste', idempotencyKey: 'idem-teste-2' }))
      .rejects.toThrow(InsufficientCreditsError);
  });
});

describe('mensagens grandes', () => {
  it('avisa o limite em vez de falhar no banco', () => {
    expect(messageSizeProblem({ content: 'oi', attachments: [], citations: [] })).toBeNull();
    expect(messageSizeProblem({ content: 'x'.repeat(MAX_MESSAGE_CONTENT_CHARS + 1), attachments: [], citations: [] })).toMatch(/máximo/);
    expect(messageSizeProblem({ content: 'oi', attachments: [{ data: 'y'.repeat(950_000) }], citations: [] })).toMatch(/900 KB/);
  });
});

describe('aba Auditoria do admin', () => {
  it('os botões da tela oferecem exatamente as transições aceitas pelo servidor', () => {
    expect(INCIDENT_TRANSITIONS).toEqual(allowedTransitions);
  });
});
