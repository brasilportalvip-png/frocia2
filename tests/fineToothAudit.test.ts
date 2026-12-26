import { readFileSync } from 'node:fs';
import express from 'express';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { apiErrorHandler, publicErrorMessage } from '../server/lib/asyncErrors.js';
import { adminDb } from '../server/lib/firebaseAdmin.js';
import { CreditWalletService } from '../server/services/creditWalletService.js';
import { buildForjaAttachmentParts } from '../server/forja/attachments.js';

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
});

describe('O criador de sites lê o que a pessoa anexa', () => {
  const item = (name: string, mimeType: string, content: string) =>
    ({ type: 'document', name, mimeType, data: Buffer.from(content).toString('base64') }) as any;
  const files = [item('cardapio.pdf', 'application/pdf', '%PDF-1.4'), item('logo.png', 'image/png', 'png'), item('precos.txt', 'text/plain', 'Pão de queijo R$ 5')];

  it('envia PDF e imagem como mídia, texto como texto, e dá um link à logo', async () => {
    const save = vi.fn(async (_path: string, _bytes: Buffer, _mime: string) => 'https://imagens.exemplo/logo.png');
    const { parts, withoutLink } = await buildForjaAttachmentParts(files, { ownerId: 'u1', openStore: async () => ({ save }) });
    const media = parts.map((part: any) => part.inlineData?.mimeType).filter(Boolean);
    const text = parts.map((part: any) => part.text || '').join('\n');
    expect(media).toEqual(['application/pdf', 'image/png']);
    expect(text).toContain('Pão de queijo R$ 5');
    expect(text).toContain('logo.png: https://imagens.exemplo/logo.png');
    expect(save).toHaveBeenCalledTimes(1);
    expect(save.mock.calls[0][0]).toMatch(/^forja\/u1\/anexos\/[a-f0-9]{32}\.png$/);
    expect(withoutLink).toEqual([]);
  });

  it('continua lendo a imagem quando o armazenamento falha, e avisa', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { parts, withoutLink } = await buildForjaAttachmentParts(files, { ownerId: 'u1', openStore: async () => { throw new Error('sem bucket'); } });
    expect(parts.some((part: any) => part.inlineData?.mimeType === 'image/png')).toBe(true);
    expect(withoutLink).toEqual(['logo.png']);
  });
});
