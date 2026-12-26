import express from 'express';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ blobs: new Map<string, Buffer>(), bucketFails: true }));
vi.mock('../server/lib/firebaseAdmin.js', () => ({
  adminDb: null,
  isFirebaseAdminConfigured: () => false,
  getMediaStorageBucket: async () => ({
    name: 'balde',
    file: () => ({ save: async () => { if (state.bucketFails) throw new Error('The billing account for the owning project is disabled'); } }),
  }),
}));
vi.mock('../server/lib/mediaBlobStore.js', () => ({
  BLOB_MAX_BYTES: 1,
  saveMediaBlob: vi.fn(),
  saveMediaBlobToFirestore: async (path: string, bytes: Buffer) => { state.blobs.set(path, bytes); },
  readMediaBlob: async (path: string) => (state.blobs.has(path) ? { bytes: state.blobs.get(path)!, contentType: '' } : null),
}));
vi.mock('../server/config/env.js', async (original) => {
  const actual = await original<any>();
  return { ...actual, env: { ...actual.env, APP_URL: 'https://frocia.exemplo/' } };
});

const { siteImageStore } = await import('../server/forja/siteImageStore.js');
const { forjaRouter } = await import('../server/routes/forjaRoutes.js');
const app = express().use('/api/forja', forjaRouter);

describe('Fotos dos sites criados', () => {
  beforeEach(() => { state.blobs.clear(); state.bucketFails = true; vi.spyOn(console, 'warn').mockImplementation(() => undefined); });

  it('usa o Firebase Storage quando ele aceita', async () => {
    state.bucketFails = false;
    expect(await siteImageStore().save('forja/u1/a.png', Buffer.from('foto'), 'image/png')).toContain('firebasestorage.googleapis.com');
    expect(state.blobs.size).toBe(0);
  });

  it('com o Storage recusando, a foto continua acessível em outro domínio', async () => {
    const url = await siteImageStore().save('forja/u1/a.png', Buffer.from('foto'), 'image/png');
    expect(url).toMatch(/^https:\/\/frocia\.exemplo\/api\/forja\/fotos\/[a-f0-9]{40}\.png$/);
    const response = await request(app).get(new URL(url).pathname);
    expect(response.status).toBe(200);
    expect(response.headers['content-type']).toContain('image/png');
    expect(response.headers['cross-origin-resource-policy']).toBe('cross-origin');
    expect(response.body.toString()).toBe('foto');
  });

  it('não entrega outros arquivos guardados', async () => {
    state.blobs.set('media/u1/images/img_1_a.jpg', Buffer.from('privado'));
    for (const id of ['..%2Fmedia%2Fu1%2Fimages%2Fimg_1_a.jpg', 'img_1_a.jpg', `${'a'.repeat(40)}.png`]) {
      expect((await request(app).get(`/api/forja/fotos/${id}`)).status).toBe(404);
    }
  });
});
