import { createHash, randomBytes } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { unzipSync } from 'fflate';

const enc = (text: string) => new TextEncoder().encode(text);
const calls = vi.hoisted(() => ({ options: [] as unknown[] }));
// Conteúdo aleatório não comprime: força um ZIP maior que uma parte.
const bigAsset = randomBytes(7_000_000);

vi.mock('../server/services/githubSiteImportService.js', async () => {
  const actual = await vi.importActual<typeof import('../server/services/githubSiteImportService.js')>('../server/services/githubSiteImportService.js');
  return {
    ...actual,
    loadGithubRepo: vi.fn(async (_url: string, options: unknown) => {
      calls.options.push(options);
      return {
        files: {
          'repo-sha/index.html': enc('<html><body>Original</body></html>'),
          'repo-sha/assets/big.bin': bigAsset,
        },
        ctx: { owner: 'dono', repo: 'repo', branch: 'main' },
        repository: 'dono/repo',
        sourceUrl: 'https://github.com/dono/repo',
        branch: 'main',
        fullDownloadUrl: 'https://github.com/dono/repo/archive/refs/heads/main.zip',
        commitSha: 'a'.repeat(40),
      };
    }),
  };
});

import { EXPORT_PART_BYTES, exportEditedProjectPart } from '../server/services/projectAiEditService';

describe('download do projeto em partes', () => {
  it('divide em partes abaixo do limite da Vercel e as partes juntas formam o ZIP conferido', async () => {
    const url = 'https://github.com/dono/repo';
    const overrides = { 'index.html': '<html><body>EDITADO</body></html>' };
    const first = await exportEditedProjectPart(url, overrides, 0);
    expect(calls.options[0]).toEqual({ resolveSha: true });
    expect(first.totalParts).toBeGreaterThan(1);
    expect(first.partBytes.byteLength).toBeLessThanOrEqual(EXPORT_PART_BYTES);
    expect(Math.ceil(EXPORT_PART_BYTES / 3) * 4).toBeLessThan(4_500_000);

    const chunks: Uint8Array[] = [first.partBytes];
    for (let part = 1; part < first.totalParts; part++) {
      const next = await exportEditedProjectPart(url, overrides, part, first.commitSha);
      expect(next.sha256).toBe(first.sha256);
      chunks.push(next.partBytes);
    }
    const joined = Buffer.concat(chunks.map((chunk) => Buffer.from(chunk)));
    expect(joined.byteLength).toBe(first.totalBytes);
    expect(createHash('sha256').update(joined).digest('hex')).toBe(first.sha256);
    const files = unzipSync(new Uint8Array(joined));
    expect(new TextDecoder().decode(files['index.html'])).toContain('EDITADO');
  });

  it('o mesmo commit gera o mesmo ZIP mesmo sem cache (data fixa nos arquivos)', async () => {
    const a = await exportEditedProjectPart('https://github.com/dono/repo', {}, 0, 'b'.repeat(40));
    const b = await exportEditedProjectPart('https://github.com/dono/repo', { 'README.md': 'x' }, 0, 'b'.repeat(40));
    const c = await exportEditedProjectPart('https://github.com/dono/repo', {}, 0, 'c'.repeat(40));
    expect(a.sha256).not.toBe(b.sha256);
    expect(c.sha256).toBe(a.sha256);
  });

  it('recusa parte fora do intervalo', async () => {
    await expect(exportEditedProjectPart('https://github.com/dono/repo', {}, 99, 'a'.repeat(40)))
      .rejects.toMatchObject({ code: 'invalid_export_part' });
  });
});
