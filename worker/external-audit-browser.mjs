// Teste no navegador de verdade: serve o build do projeto auditado (dist/ ou build/)
// num servidor local do proprio executor e navega com o Chromium, anotando erros de
// tela e de console. Roda antes e depois das correcoes: erro NOVO desfaz a correcao.
import http from 'node:http';
import { promises as fs, constants as fsConstants } from 'node:fs';
import path from 'node:path';
import { browserProxyOptions } from './egress-env.mjs';

const BUILD_DIRS = ['dist', 'build', 'out'];
const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css',
  '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.webp': 'image/webp', '.ico': 'image/x-icon', '.woff': 'font/woff', '.woff2': 'font/woff2', '.txt': 'text/plain', '.webmanifest': 'application/manifest+json',
};

/** Pasta do build com index.html (site estatico/SPA). Sem ela, o teste no navegador nao se aplica. */
export async function findBuildDir(root) {
  for (const dir of BUILD_DIRS) {
    const index = path.join(root, dir, 'index.html');
    const stat = await fs.lstat(index).catch(() => null);
    if (stat?.isFile()) return path.join(root, dir);
  }
  return null;
}

/** Le um arquivo do build sem seguir link simbolico e sem sair da pasta. */
async function readInside(dir, rel) {
  const realDir = await fs.realpath(dir);
  const target = path.resolve(realDir, `.${path.posix.normalize(`/${rel}`)}`);
  if (target !== realDir && !target.startsWith(realDir + path.sep)) return null;
  // Pasta intermediaria que e link simbolico para fora do build: recusa.
  const parent = await fs.realpath(path.dirname(target)).catch(() => null);
  if (!parent || (parent !== realDir && !parent.startsWith(realDir + path.sep))) return null;
  let handle;
  try { handle = await fs.open(target, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW); }
  catch { return null; }
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > 20 * 1024 * 1024) return null;
    return await handle.readFile();
  } finally {
    await handle.close();
  }
}

export async function serveBuild(dir) {
  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url || '/', 'http://127.0.0.1');
      const rel = decodeURIComponent(url.pathname).replace(/\/+$/, '') || '/index.html';
      let body = await readInside(dir, rel === '/' ? '/index.html' : rel);
      let ext = path.extname(rel).toLowerCase();
      if (!body && !ext) { body = await readInside(dir, '/index.html'); ext = '.html'; } // rota de SPA
      if (!body) { res.writeHead(404).end('not found'); return; }
      res.writeHead(200, { 'content-type': TYPES[ext] || 'application/octet-stream', 'cache-control': 'no-store' }).end(body);
    } catch {
      res.writeHead(500).end('erro');
    }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return { origin: `http://127.0.0.1:${port}`, close: () => new Promise(resolve => server.close(() => resolve())) };
}

/** Normaliza uma mensagem de erro para comparar antes/depois (sem portas, numeros de linha e hashes). */
/**
 * Tira do erro o que muda a cada execucao sem ser erro novo: endereco/porta do servidor local
 * (cada conferencia sobe numa porta, inclusive em ws://), hash dos arquivos do build e linha:coluna.
 */
export function normalizeBrowserError(text) {
  return String(text)
    .replace(/\b(?:https?|wss?):\/\/(?:127\.0\.0\.1|localhost|0\.0\.0\.0|\[::1\]):\d+/g, '')
    .replace(/\b(?:127\.0\.0\.1|localhost):\d+/g, '')
    .replace(/([\w.-]+)-[A-Za-z0-9_]{6,12}(\.(?:m?js|css)\b)/g, '$1-#$2')
    .replace(/:\d+:\d+/g, '').replace(/[a-f0-9]{8,}/gi, '#')
    .replace(/\s+/g, ' ').trim().slice(0, 300);
}

/** Navega pela pagina inicial e por ate 8 links internos, anotando erros. */
export async function browserCheck({ chromium, root, maxPages = 8, timeoutMs = 20_000 }) {
  const dir = await findBuildDir(root);
  if (!dir || !chromium) return { applicable: false, pages: [], reason: dir ? 'navegador indisponível no executor' : 'o build não gerou uma pasta com index.html (dist/, build/ ou out/)' };
  const server = await serveBuild(dir);
  const browser = await chromium.launch({ headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'], ...browserProxyOptions() });
  const pages = [];
  try {
    const context = await browser.newContext({ serviceWorkers: 'block' });
    const queue = ['/']; const seen = new Set();
    while (queue.length && pages.length < maxPages) {
      const route = queue.shift();
      if (seen.has(route)) continue;
      seen.add(route);
      const page = await context.newPage();
      const errors = [];
      page.on('pageerror', error => errors.push(`erro na página: ${error.message}`));
      page.on('console', message => { if (message.type() === 'error') errors.push(`console: ${message.text()}`); });
      try {
        await page.goto(server.origin + route, { waitUntil: 'networkidle', timeout: timeoutMs });
      } catch (error) {
        errors.push(`não carregou: ${String(error?.message || error).split('\n')[0]}`);
      }
      const links = await page.$$eval('a[href]', anchors => anchors.map(a => a.getAttribute('href') || '')).catch(() => []);
      for (const href of links) {
        if (/^\/(?!\/)[^#?]*$/.test(href) && !seen.has(href) && queue.length < 20) queue.push(href);
      }
      const blank = await page.evaluate(() => (document.body?.innerText || '').trim().length === 0).catch(() => true);
      if (blank) errors.push('página em branco');
      pages.push({ path: route, errors: [...new Set(errors.map(normalizeBrowserError))].slice(0, 20) });
      await page.close();
    }
  } finally {
    await browser.close().catch(() => undefined);
    await server.close();
  }
  return { applicable: true, pages };
}

/** Erros que aparecem depois e nao existiam antes, por pagina. */
export function newBrowserErrors(before, after) {
  if (!before?.applicable || !after?.applicable) return [];
  const key = (path, e) => `${path}|${normalizeBrowserError(e)}`;
  const known = new Set(before.pages.flatMap(p => p.errors.map(e => key(p.path, e))));
  return after.pages.flatMap(p => p.errors.filter(e => !known.has(key(p.path, e))).map(e => ({ path: p.path, error: e })));
}
