import { readFileSync } from 'node:fs';
import express from 'express';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { apiErrorHandler, publicErrorMessage } from '../server/lib/asyncErrors.js';
import { adminDb } from '../server/lib/firebaseAdmin.js';
import { CreditWalletService } from '../server/services/creditWalletService.js';
import { readTextAttachments } from '../src/services/attachmentService';
import type { UploadedFile } from '../src/types';

describe('Falha em rota async nunca deixa a tela esperando', () => {
  const app = express();
  app.use(express.json({ limit: '1kb' }));
  app.get('/api/fail', async () => { throw new Error('8 RESOURCE_EXHAUSTED: Quota exceeded'); });
  app.get('/api/stream', async (_req, res) => {
    res.setHeader('Content-Type', 'text/event-stream');
    res.write('event: start\ndata: {}\n\n');
    throw new Error('caiu');
  });
  app.post('/api/echo', (req, res) => { res.json(req.body); });
  app.use('/api', apiErrorHandler);
  beforeEach(() => { vi.spyOn(console, 'error').mockImplementation(() => undefined); });

  it('responde JSON em português, sem o texto técnico', async () => {
    const response = await request(app).get('/api/fail').timeout(2000);
    expect(response.status).toBe(500);
    expect(response.body.error.code).toBe('internal_error');
    expect(JSON.stringify(response.body)).not.toContain('RESOURCE_EXHAUSTED');
  });

  it('encerra um streaming já aberto com um evento de erro', async () => {
    const response = await request(app).get('/api/stream').timeout(2000);
    expect(response.text).toContain('event: error');
  });

  it('explica envio grande demais e JSON inválido', async () => {
    const large = await request(app).post('/api/echo').send({ value: 'x'.repeat(2000) });
    expect([large.status, large.body.error.code]).toEqual([413, 'request_too_large']);
    const invalid = await request(app).post('/api/echo').set('Content-Type', 'application/json').send('{');
    expect([invalid.status, invalid.body.error.code]).toEqual([400, 'invalid_json']);
  });

  it('mantém mensagens escritas para a pessoa', () => {
    expect(publicErrorMessage(new Error('Saldo insuficiente de creditos.'), 'padrão')).toBe('Saldo insuficiente de creditos.');
    expect(publicErrorMessage(new TypeError("Cannot read properties of undefined (reading 'id')"), 'padrão')).toBe('padrão');
  });
});

describe('Compra depois de um estorno', () => {
  const store = new Map<string, any>();
  beforeEach(() => {
    store.clear();
    vi.spyOn(adminDb, 'collection').mockImplementation(((name: string) => ({
      doc: (id: string) => ({ path: `${name}/${id}` }),
    })) as any);
    vi.spyOn(adminDb, 'runTransaction').mockImplementation((async (run: any) => run({
      get: async (ref: any) => ({ exists: store.has(ref.path), data: () => store.get(ref.path) }),
      set: (ref: any, data: any) => store.set(ref.path, data),
      update: (ref: any, data: any) => store.set(ref.path, { ...store.get(ref.path), ...data }),
    })) as any);
  });
  const buy = async (creditDebt: number) => {
    store.set('users/u1', { creditsAvailable: 0, creditsPurchased: 350, creditDebt, walletRestricted: creditDebt > 0 });
    store.set('payments/p1', { userId: 'u1', credited: false });
    return CreditWalletService.creditPurchase({
      userId: 'u1', paymentDocumentId: 'p1', providerPaymentId: 'mp1',
      baseCredits: 350, bonusCredits: 0, amountBrl: 249.9, idempotencyKey: 'credit-p1',
    });
  };

  it('quita a dívida e desbloqueia a carteira', async () => {
    expect((await buy(250)).availableAfter).toBe(100);
    expect(store.get('users/u1')).toMatchObject({ creditsAvailable: 100, creditDebt: 0, walletRestricted: false });
  });

  it('continua bloqueada quando a compra não cobre a dívida', async () => {
    expect((await buy(500)).availableAfter).toBe(0);
    expect(store.get('users/u1')).toMatchObject({ creditDebt: 150, walletRestricted: true });
  });

  it('sem dívida, entrega todos os créditos', async () => {
    expect((await buy(0)).availableAfter).toBe(350);
  });
});

describe('Regras do site publicado', () => {
  it('a política de segurança permite o login com Google', () => {
    const csp = JSON.parse(readFileSync('vercel.json', 'utf8')).headers[0].headers
      .find((header: { key: string }) => header.key === 'Content-Security-Policy').value as string;
    const rule = (name: string) => csp.split(';').find((part) => part.trim().startsWith(name)) || '';
    expect(rule('script-src')).toContain('https://apis.google.com');
    expect(rule('frame-src')).toContain('https://*.firebaseapp.com');
  });

  it('anexos de texto chegam ao criador de sites; os demais são avisados', () => {
    const file = (name: string, mime: string, content: string) =>
      ({ name, mime, contentBase64: Buffer.from(content).toString('base64') }) as unknown as UploadedFile;
    const result = readTextAttachments([file('cardapio.txt', 'text/plain', 'Pão de queijo R$ 5'), file('logo.png', 'image/png', 'x')]);
    expect(result.text).toContain('Pão de queijo R$ 5');
    expect(result.unread).toEqual(['logo.png']);
  });
});
