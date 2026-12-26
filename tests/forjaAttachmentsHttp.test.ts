import express from 'express';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const sent = vi.hoisted(() => ({ calls: [] as any[] }));
vi.mock('../server/middlewares/requireAuth.js', () => ({
  requireAuth: (req: any, _res: any, next: any) => { req.user = { uid: 'u1', role: 'user' }; next(); },
}));
vi.mock('../server/lib/firebaseAdmin.js', () => ({
  adminDb: null,
  isFirebaseAdminConfigured: () => false,
  getMediaStorageBucket: async () => ({ name: 'balde', file: () => ({ save: async () => undefined }) }),
}));
vi.mock('@google/genai', () => ({
  GoogleGenAI: class {
    models = {
      generateContentStream: async (input: any) => {
        sent.calls.push(input);
        return (async function* () { yield { text: '<summary>Sem arquivos.</summary>' }; })();
      },
    };
  },
}));

const { forjaRouter } = await import('../server/routes/forjaRoutes.js');
const app = express().use(express.json({ limit: '4mb' })).use('/api/forja', forjaRouter);
const { createHash } = await import('node:crypto');
const attachment = (type: string, name: string, mimeType: string, bytes: Buffer) => ({
  type, name, mimeType, data: bytes.toString('base64'), sizeBytes: bytes.length,
  sha256: createHash('sha256').update(bytes).digest('hex'),
});
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');

describe('POST /api/forja/build/stream com anexos', () => {
  beforeEach(() => { sent.calls.length = 0; process.env.GEMINI_API_KEY = 'chave-de-teste'; });

  it('entrega o PDF e a logo ao arquiteto, com o pedido por último', async () => {
    const response = await request(app).post('/api/forja/build/stream').send({
      prompt: 'Crie o site da pizzaria',
      buildMode: 'quick',
      attachments: [
        attachment('document', 'cardapio.pdf', 'application/pdf', Buffer.from('%PDF-1.4\n%%EOF')),
        attachment('image', 'logo.png', 'image/png', png),
      ],
    });
    expect(response.text).toContain('Lendo 2 arquivo(s)');
    const parts = sent.calls[0].contents.at(-1).parts;
    expect(parts.map((part: any) => part.inlineData?.mimeType).filter(Boolean)).toEqual(['application/pdf', 'image/png']);
    expect(parts.map((part: any) => part.text || '').join('\n')).toContain('https://firebasestorage.googleapis.com/v0/b/balde/');
    expect(parts.at(-1).text).toContain('Crie o site da pizzaria');
  });

  it('recusa anexo adulterado antes de chamar a IA', async () => {
    const response = await request(app).post('/api/forja/build/stream').send({
      prompt: 'Crie', attachments: [{ ...attachment('image', 'logo.png', 'image/png', png), sha256: 'a'.repeat(64) }],
    });
    expect([response.status, response.body.error.code]).toEqual([400, 'invalid_ai_attachments']);
    expect(sent.calls).toHaveLength(0);
  });
});
