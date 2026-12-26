import { randomBytes } from 'node:crypto';
import { env } from '../config/env.js';
import { getMediaStorageBucket } from '../lib/firebaseAdmin.js';
import { readMediaBlob, saveMediaBlobToFirestore } from '../lib/mediaBlobStore.js';
import { firebaseImageStore, type ImageStore } from './imageForge.js';

const PUBLIC_ID = /^[a-f0-9]{40}\.(png|jpg|webp)$/;
const MIME: Record<string, string> = { png: 'image/png', jpg: 'image/jpeg', webp: 'image/webp' };

/** Endereço público da Froc.IA: o site da pessoa fica em outro domínio e precisa do link completo. */
function publicBaseUrl(): string {
  const production = process.env.VERCEL_PROJECT_PRODUCTION_URL?.trim();
  const base = env.APP_URL || (production ? `https://${production}` : '');
  if (!base) throw new Error('APP_URL não configurada.');
  return base.replace(/\/+$/, '');
}

const blobPath = (id: string) => `forja-public/${id}`;

/**
 * Fotos e logos dos sites criados. Usa o Firebase Storage; se ele recusar (ex.: projeto sem
 * faturamento), guarda no Firestore e entrega por um endereço da própria Froc.IA. Assim o site
 * nunca fica sem as fotos que a pessoa pagou ou enviou.
 */
export function siteImageStore(): ImageStore {
  let primary: Promise<ImageStore> | null = null;
  return {
    async save(objectPath, bytes, mime) {
      try {
        primary ??= getMediaStorageBucket().then((bucket) => firebaseImageStore(bucket));
        return await (await primary).save(objectPath, bytes, mime);
      } catch (error) {
        console.warn('[forja] Storage recusou a foto; usando a reserva:', error instanceof Error ? error.message : error);
      }
      const extension = Object.keys(MIME).find((key) => MIME[key] === mime);
      if (!extension) throw new Error(`Formato de imagem não aceito: ${mime}`);
      const base = publicBaseUrl();
      const id = `${randomBytes(20).toString('hex')}.${extension}`;
      await saveMediaBlobToFirestore(blobPath(id), bytes, mime);
      return `${base}/api/forja/fotos/${id}`;
    },
  };
}

/** Lê uma foto pública pelo identificador (impossível de adivinhar). */
export async function readPublicSiteImage(id: string): Promise<{ bytes: Buffer; mime: string } | null> {
  if (!PUBLIC_ID.test(id)) return null;
  const stored = await readMediaBlob(blobPath(id), 'firestore_chunks');
  return stored ? { bytes: stored.bytes, mime: MIME[id.split('.')[1]] } : null;
}
