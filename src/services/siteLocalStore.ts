/**
 * Guarda a lista de projetos do navegador.
 *
 * O localStorage tem cerca de 5 MB. Projetos importados do GitHub (prévia + código alterado)
 * passam disso facilmente, e antes o erro só ia para o console: ao recarregar, a edição sumia.
 * Agora, quando o localStorage enche, a lista vai inteira para o IndexedDB (centenas de MB)
 * e no localStorage fica só um marcador apontando para lá.
 */

const DB_NAME = 'froc-ia-local';
const STORE = 'saved_sites';
const MARKER = '__frocIdb';

export type SiteWriteResult = 'local' | 'indexeddb' | 'failed';

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('IndexedDB indisponível'));
      return;
    }
    const request = indexedDB.open(DB_NAME, 1);
    request.onupgradeneeded = () => {
      if (!request.result.objectStoreNames.contains(STORE)) request.result.createObjectStore(STORE);
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error('Falha ao abrir IndexedDB'));
  });
}

async function idbPut(key: string, value: unknown): Promise<void> {
  const db = await openDb();
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE, 'readwrite');
      tx.objectStore(STORE).put(value, key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error || new Error('Falha ao gravar no IndexedDB'));
      tx.onabort = () => reject(tx.error || new Error('Gravação no IndexedDB cancelada'));
    });
  } finally {
    db.close();
  }
}

async function idbGet<T>(key: string): Promise<T | undefined> {
  const db = await openDb();
  try {
    return await new Promise<T | undefined>((resolve, reject) => {
      const tx = db.transaction(STORE, 'readonly');
      const request = tx.objectStore(STORE).get(key);
      request.onsuccess = () => resolve(request.result as T | undefined);
      request.onerror = () => reject(request.error || new Error('Falha ao ler o IndexedDB'));
    });
  } finally {
    db.close();
  }
}

function isMarker(value: unknown): boolean {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value) && (value as Record<string, unknown>)[MARKER] === 1);
}

/** Lê do localStorage. Devolve 'indexeddb' quando a lista está guardada no IndexedDB. */
export function readSitesSync<T>(key: string): T[] | 'indexeddb' | null {
  try {
    const stored = localStorage.getItem(key);
    if (!stored) return null;
    const parsed = JSON.parse(stored) as unknown;
    if (isMarker(parsed)) return 'indexeddb';
    return Array.isArray(parsed) ? (parsed as T[]) : null;
  } catch {
    return null;
  }
}

export async function readSitesFromIndexedDb<T>(key: string): Promise<T[]> {
  try {
    const value = await idbGet<T[]>(key);
    return Array.isArray(value) ? value : [];
  } catch {
    return [];
  }
}

/**
 * Grava a lista. Tenta o localStorage; se não couber, grava no IndexedDB.
 * Se a lista já está no IndexedDB, continua lá (evita perder dados por voltar a um lugar pequeno).
 */
let writeQueue: Promise<unknown> = Promise.resolve();

export function writeSites(key: string, sites: unknown[]): Promise<SiteWriteResult> {
  // Em fila: gravações seguidas terminam na mesma ordem em que foram pedidas.
  const next = writeQueue.then(() => writeSitesNow(key, sites), () => writeSitesNow(key, sites));
  writeQueue = next.catch(() => undefined);
  return next;
}

async function writeSitesNow(key: string, sites: unknown[]): Promise<SiteWriteResult> {
  const alreadyInIdb = readSitesSync(key) === 'indexeddb';
  if (!alreadyInIdb) {
    try {
      localStorage.setItem(key, JSON.stringify(sites));
      return 'local';
    } catch {
      /* cheio: segue para o IndexedDB */
    }
  }
  try {
    await idbPut(key, sites);
    try {
      localStorage.removeItem(key);
      localStorage.setItem(key, JSON.stringify({ [MARKER]: 1 }));
    } catch {
      /* o marcador é minúsculo; se nem ele couber, a leitura tenta o IndexedDB mesmo assim */
    }
    return 'indexeddb';
  } catch (error) {
    console.warn('Não foi possível salvar os projetos neste navegador:', error);
    return 'failed';
  }
}

/** Junta listas por id, mantendo a primeira ocorrência (a versão já em tela). */
export function mergeSitesById<T extends { id: string }>(current: T[], extra: T[]): T[] {
  const seen = new Set(current.map((site) => site.id));
  return [...current, ...extra.filter((site) => !seen.has(site.id))];
}
