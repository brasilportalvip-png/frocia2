/**
 * Mapa do código do próprio site para o chat do administrador.
 *
 * Analisa todos os arquivos da versão publicada e guarda:
 * - funções, classes, métodos, componentes, tipos (arquivo e linha de início/fim);
 * - quem importa quem (ligações entre arquivos);
 * - rotas da API com o caminho completo (base do app.use + caminho do router);
 * - chamadas das telas para a API (src/) e uso de coleções do Firestore.
 *
 * Depois, para cada pergunta, monta o contexto exato: funções inteiras com
 * número de linha, quem as usa, rotas e telas ligadas, e arquivos pedidos.
 * Tudo aqui é puro (sem rede), para ser testado de ponta a ponta.
 */
import ts from 'typescript';

export interface IndexedFile {
  path: string;
  content: string;
  lines: string[];
}

export type SymbolKind = 'function' | 'component' | 'class' | 'method' | 'const' | 'interface' | 'type' | 'enum';

export interface CodeSymbol {
  name: string;
  kind: SymbolKind;
  file: string;
  line: number;
  endLine: number;
  exported: boolean;
  container?: string;
}

export interface ImportEdge {
  from: string;
  to: string;
  names: string[];
}

export interface RouteDef {
  method: string;
  path: string;
  fullPath: string;
  file: string;
  line: number;
  /** Última linha da declaração da rota (handler inline incluído). */
  endLine: number;
  router: string;
}

export interface ApiCall {
  file: string;
  line: number;
  path: string;
}

export interface CollectionUse {
  collection: string;
  file: string;
  line: number;
}

export interface CodeIndex {
  commitSha: string;
  builtAt: string;
  files: Map<string, IndexedFile>;
  symbols: CodeSymbol[];
  imports: ImportEdge[];
  routes: RouteDef[];
  apiCalls: ApiCall[];
  collections: CollectionUse[];
}

const CODE_FILE = /\.(?:tsx?|jsx?|mjs|cjs|mts|cts)$/i;
const TEXT_FILE = /\.(?:tsx?|jsx?|mjs|cjs|mts|cts|json|md|rules|ya?ml|css|html?|cmd|bat|sh|txt|toml|sql|example)$|(?:^|\/)(?:Dockerfile|Makefile|\.gitignore|\.nvmrc|\.node-version)$/i;
const ROUTER_RECEIVER = /(?:^app$|Router$|router$)/;
const HTTP_METHOD = /^(?:get|post|put|patch|delete|all)$/;

export function isIndexableText(path: string): boolean {
  return TEXT_FILE.test(path);
}

/** Todas as ocorrências de uma regex global como string[] (evita o tipo never[] de `|| []`). */
function matchList(text: string, pattern: RegExp): string[] {
  const found: RegExpMatchArray | null = text.match(pattern);
  const out: string[] = [];
  if (found) for (const item of found) out.push(item);
  return out;
}

function lineOf(source: ts.SourceFile, position: number): number {
  return source.getLineAndCharacterOfPosition(position).line + 1;
}

function isExported(node: ts.Node): boolean {
  const modifiers = ts.canHaveModifiers(node) ? ts.getModifiers(node) : undefined;
  return Boolean(modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword));
}

function scriptKind(path: string): ts.ScriptKind {
  if (/\.tsx$/i.test(path)) return ts.ScriptKind.TSX;
  if (/\.jsx$/i.test(path)) return ts.ScriptKind.JSX;
  if (/\.(?:ts|mts|cts)$/i.test(path)) return ts.ScriptKind.TS;
  return ts.ScriptKind.JS;
}

/** Resolve um import relativo ('./x.js', '../y') para um arquivo do índice. */
export function resolveImport(fromFile: string, specifier: string, known: Set<string>): string | null {
  if (!specifier.startsWith('.')) return null;
  const baseDir = fromFile.includes('/') ? fromFile.slice(0, fromFile.lastIndexOf('/')) : '';
  const parts = (baseDir ? `${baseDir}/${specifier}` : specifier).split('/');
  const stack: string[] = [];
  for (const part of parts) {
    if (!part || part === '.') continue;
    if (part === '..') stack.pop();
    else stack.push(part);
  }
  const joined = stack.join('/');
  const withoutJs = joined.replace(/\.(?:js|mjs|cjs|jsx)$/i, '');
  const candidates = [
    joined,
    `${withoutJs}.ts`, `${withoutJs}.tsx`, `${withoutJs}.js`, `${withoutJs}.mjs`, `${withoutJs}.jsx`,
    `${joined}/index.ts`, `${joined}/index.tsx`, `${joined}/index.js`,
  ];
  return candidates.find((candidate) => known.has(candidate)) || null;
}

/** Converte `/api/x/${id}/y` (template) em `/api/x/:param/y`. */
function templatePath(node: ts.TemplateExpression | ts.NoSubstitutionTemplateLiteral): string {
  if (ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
  let out = node.head.text;
  for (const span of node.templateSpans) out += `:param${span.literal.text}`;
  return out;
}

export function buildCodeIndex(input: Array<{ path: string; content: string }>, commitSha: string): CodeIndex {
  const files = new Map<string, IndexedFile>();
  for (const file of input) {
    if (!isIndexableText(file.path)) continue;
    files.set(file.path, { path: file.path, content: file.content, lines: file.content.split(/\r?\n/) });
  }
  const known = new Set(files.keys());
  const symbols: CodeSymbol[] = [];
  const imports: ImportEdge[] = [];
  const rawRoutes: Array<Omit<RouteDef, 'fullPath'>> = [];
  const apiCalls: ApiCall[] = [];
  const collections: CollectionUse[] = [];
  const mounts = new Map<string, string[]>();

  for (const file of files.values()) {
    if (!CODE_FILE.test(file.path)) continue;
    let source: ts.SourceFile;
    try {
      source = ts.createSourceFile(file.path, file.content, ts.ScriptTarget.Latest, true, scriptKind(file.path));
    } catch {
      continue;
    }
    const isTsx = /\.[jt]sx$/i.test(file.path);
    const add = (name: string, kind: SymbolKind, node: ts.Node, exported: boolean, container?: string) => {
      if (!name) return;
      symbols.push({
        name, kind, file: file.path, exported, container,
        line: lineOf(source, node.getStart(source)),
        endLine: lineOf(source, node.getEnd()),
      });
    };

    const visit = (node: ts.Node, depth: number) => {
      if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
        const target = resolveImport(file.path, node.moduleSpecifier.text, known);
        if (target) {
          const names: string[] = [];
          const clause = node.importClause;
          if (clause?.name) names.push(clause.name.text);
          if (clause?.namedBindings && ts.isNamedImports(clause.namedBindings)) {
            for (const element of clause.namedBindings.elements) names.push((element.propertyName || element.name).text);
          }
          imports.push({ from: file.path, to: target, names });
        }
      } else if (ts.isFunctionDeclaration(node) && node.name) {
        const name = node.name.text;
        add(name, isTsx && /^[A-Z]/.test(name) ? 'component' : 'function', node, isExported(node));
      } else if (ts.isClassDeclaration(node) && node.name) {
        const className = node.name.text;
        add(className, 'class', node, isExported(node));
        for (const member of node.members) {
          if ((ts.isMethodDeclaration(member) || ts.isGetAccessorDeclaration(member)) && member.name && (ts.isIdentifier(member.name) || ts.isPrivateIdentifier(member.name))) {
            add(member.name.text, 'method', member, isExported(node), className);
          } else if (ts.isPropertyDeclaration(member) && member.name && ts.isIdentifier(member.name) && member.initializer &&
            (ts.isArrowFunction(member.initializer) || ts.isFunctionExpression(member.initializer))) {
            add(member.name.text, 'method', member, isExported(node), className);
          }
        }
      } else if (ts.isVariableStatement(node) && depth <= 1) {
        const exported = isExported(node);
        for (const declaration of node.declarationList.declarations) {
          if (!ts.isIdentifier(declaration.name)) continue;
          const name = declaration.name.text;
          const init = declaration.initializer;
          const isFunction = Boolean(init && (ts.isArrowFunction(init) || ts.isFunctionExpression(init) ||
            (ts.isCallExpression(init) && init.arguments.some((arg) => ts.isArrowFunction(arg) || ts.isFunctionExpression(arg)))));
          if (isFunction) add(name, isTsx && /^[A-Z]/.test(name) ? 'component' : 'function', node, exported);
          else if (exported) add(name, 'const', node, exported);
        }
      } else if (ts.isInterfaceDeclaration(node) && isExported(node)) {
        add(node.name.text, 'interface', node, true);
      } else if (ts.isTypeAliasDeclaration(node) && isExported(node)) {
        add(node.name.text, 'type', node, true);
      } else if (ts.isEnumDeclaration(node)) {
        add(node.name.text, 'enum', node, isExported(node));
      }

      if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
        const method = node.expression.name.text;
        const receiver = node.expression.expression.getText(source);
        const first = node.arguments[0];
        // Rotas: xRouter.get('/caminho', ...) e app.post('/api/...', ...)
        if (HTTP_METHOD.test(method) && ROUTER_RECEIVER.test(receiver) && first) {
          const paths = ts.isStringLiteralLike(first)
            ? [first.text]
            : ts.isArrayLiteralExpression(first) ? first.elements.filter(ts.isStringLiteralLike).map((element) => element.text) : [];
          for (const path of paths) {
            rawRoutes.push({ method: method.toUpperCase(), path, file: file.path, line: lineOf(source, node.getStart(source)), endLine: lineOf(source, node.getEnd()), router: receiver });
          }
        }
        // Montagem: app.use('/api/base', ..., xRouter)
        if (method === 'use' && receiver === 'app' && first && ts.isStringLiteralLike(first)) {
          const last = node.arguments[node.arguments.length - 1];
          if (last && ts.isIdentifier(last) && /Router$/.test(last.text)) {
            mounts.set(last.text, [...(mounts.get(last.text) || []), first.text]);
          }
        }
        // Firestore: .collection('nome')
        if (method === 'collection' && first && ts.isStringLiteralLike(first) && /^[A-Za-z0-9_-]{2,80}$/.test(first.text)) {
          collections.push({ collection: first.text, file: file.path, line: lineOf(source, node.getStart(source)) });
        }
      }
      // Chamadas das telas para a API
      if (file.path.startsWith('src/')) {
        let apiPath: string | null = null;
        if (ts.isStringLiteral(node) && node.text.startsWith('/api/')) apiPath = node.text;
        else if ((ts.isTemplateExpression(node) || ts.isNoSubstitutionTemplateLiteral(node)) && (ts.isNoSubstitutionTemplateLiteral(node) ? node.text : node.head.text).startsWith('/api/')) {
          apiPath = templatePath(node);
        }
        if (apiPath) {
          const clean = apiPath.split('?')[0].replace(/\/+$/, '') || apiPath;
          apiCalls.push({ file: file.path, line: lineOf(source, node.getStart(source)), path: clean });
        }
      }
      ts.forEachChild(node, (child) => visit(child, ts.isSourceFile(node) ? 1 : depth + 1));
    };
    visit(source, 0);
  }

  const routes: RouteDef[] = [];
  for (const route of rawRoutes) {
    if (route.router === 'app') {
      routes.push({ ...route, fullPath: route.path });
      continue;
    }
    const bases = mounts.get(route.router);
    if (!bases?.length) {
      routes.push({ ...route, fullPath: route.path });
      continue;
    }
    for (const base of bases) {
      const joined = `${base.replace(/\/+$/, '')}${route.path === '/' ? '' : route.path}` || '/';
      routes.push({ ...route, fullPath: joined });
    }
  }

  return { commitSha, builtAt: new Date().toISOString(), files, symbols, imports, routes, apiCalls, collections };
}

// ---------------------------------------------------------------------------
// Busca e montagem do contexto
// ---------------------------------------------------------------------------

/** Palavras do português ligadas aos nomes usados no código (o código está em inglês). */
const SYNONYMS: Record<string, string[]> = {
  custo: ['cost', 'credit'], custos: ['cost'], preco: ['price', 'pricing'], credito: ['credit', 'wallet'], creditos: ['credit', 'wallet'],
  saldo: ['balance', 'wallet'], carteira: ['wallet'], reserva: ['reservation', 'reserve'], estorno: ['refund', 'reversal', 'chargeback'],
  pagamento: ['payment', 'checkout', 'mercadopago'], pagamentos: ['payment'], cartao: ['card'], pix: ['pix'], webhook: ['webhook'],
  usuario: ['user', 'auth'], usuarios: ['user'], login: ['auth', 'login'], entrar: ['auth', 'login'], senha: ['password'], perfil: ['profile'],
  conversa: ['conversation'], conversas: ['conversation'], mensagem: ['message'], mensagens: ['message'], historico: ['history', 'conversation'],
  memoria: ['memory'], memorias: ['memory'], projeto: ['project'], projetos: ['project'], imagem: ['image', 'media'], video: ['video', 'media'],
  voz: ['voice', 'speech'], fala: ['speech', 'voice'], pesquisa: ['research', 'search'], busca: ['search'], anexo: ['attachment'], anexos: ['attachment'],
  arquivo: ['file'], importar: ['import'], importacao: ['import'], publicar: ['deploy', 'publish'], publicacao: ['deploy', 'publish'],
  regra: ['rules'], regras: ['rules'], banco: ['firestore', 'adminDb'], seguranca: ['security'], auditoria: ['audit'], incidente: ['incident'],
  autoevolucao: ['selfEvolution', 'evolution'], manutencao: ['maintenance'], criador: ['forja', 'siteBuilder'], fabrica: ['factory'],
  tela: ['component', 'page', 'modal', 'panel'], painel: ['panel', 'dashboard'], botao: ['button', 'onClick'], menu: ['sidebar', 'menu'],
  rota: ['route'], rotas: ['route'], erro: ['error'], erros: ['error'], limite: ['limit', 'rateLimiter'],
  administrador: ['admin'], admin: ['admin'], interruptor: ['featureFlag', 'flag'], chave: ['key', 'token'], variavel: ['env'],
  conhecimento: ['knowledge', 'rag'], modelo: ['model'], modelos: ['model'], agente: ['agent'], agentes: ['agent'], comite: ['committee'],
  github: ['github'], vercel: ['vercel'], zip: ['zip'], codigo: ['code'], correcao: ['fix', 'edit'], editar: ['edit'], edicao: ['edit'],
};

const STOPWORDS = new Set(['para', 'como', 'onde', 'quem', 'qual', 'quais', 'esta', 'esse', 'essa', 'isso', 'aqui', 'site', 'froc',
  'sobre', 'mostre', 'mostra', 'abra', 'abre', 'veja', 'ver', 'tudo', 'todos', 'todas', 'funcao', 'funciona', 'arquivo', 'linha',
  'linhas', 'codigo', 'pelo', 'pela', 'com', 'sem', 'que', 'uma', 'uns', 'umas', 'dos', 'das', 'nos', 'nas', 'meu', 'minha',
  'the', 'and', 'from', 'with', 'this', 'that', 'what', 'where', 'favor', 'faz', 'fazer', 'feito', 'esta', 'estao', 'quero', 'preciso']);

function normalizeText(text: string): string {
  return text.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
}

export interface QueryTerms {
  identifiers: string[];
  words: string[];
  paths: string[];
  apiPaths: string[];
  lineRequest: { start: number; end: number } | null;
}

export function extractQueryTerms(prompt: string): QueryTerms {
  const text = String(prompt || '');
  const identifiers = Array.from(new Set(matchList(text, /[A-Za-z_$][A-Za-z0-9_$]{2,}/g).filter((token) => /[a-z][A-Z]|[A-Z][a-z]+[A-Z]|_|^[A-Z][a-z]+[A-Z]/.test(token) || token.length >= 8)));
  const normalized = normalizeText(text);
  const baseWords = matchList(normalized, /[a-z0-9_]{4,}/g).filter((word) => !STOPWORDS.has(word));
  const words = Array.from(new Set(baseWords.flatMap((word) => [word, ...(SYNONYMS[word] || []).map((synonym) => synonym.toLowerCase())])));
  const paths = Array.from(new Set(matchList(text, /[\w@.-]+(?:\/[\w@.[\]-]+)*\.(?:tsx?|jsx?|mjs|cjs|json|md|rules|ya?ml|css|html?|cmd|sh|txt|toml|sql)\b/g)));
  const apiPaths = Array.from(new Set(matchList(text, /\/api\/[\w/:.-]*/g).map((path) => path.replace(/[.,;:!?)]+$/, '').replace(/\/+$/, ''))));
  const lineMatch = normalized.match(/linhas?\s+(\d{1,6})(?:\s*(?:a|ate|-|e)\s*(\d{1,6}))?/);
  const lineRequest = lineMatch
    ? { start: Number(lineMatch[1]), end: Number(lineMatch[2] || lineMatch[1]) }
    : null;
  return { identifiers, words, paths, apiPaths, lineRequest };
}

function routeRegex(fullPath: string): RegExp {
  const pattern = fullPath.split('/').map((segment) => (segment.startsWith(':') || segment === '*' ? '[^/]+' : segment.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))).join('/');
  return new RegExp(`^${pattern}$`);
}

/** Uma chamada /api/x/:param casa com a rota /api/x/:id. */
export function routeMatchesCall(route: RouteDef, callPath: string): boolean {
  const normalizedCall = callPath.replace(/:param/g, 'X');
  return routeRegex(route.fullPath).test(normalizedCall) || route.fullPath === callPath;
}

function numbered(file: IndexedFile, start: number, end: number): string {
  const from = Math.max(1, start);
  const to = Math.min(file.lines.length, end);
  const out: string[] = [];
  for (let line = from; line <= to; line += 1) out.push(`${String(line).padStart(5)}| ${file.lines[line - 1]}`);
  return out.join('\n');
}

/** Arquivo pedido pelo nome completo ou só pelo nome (quando ele é único). */
export function findFile(index: CodeIndex, reference: string): IndexedFile | null {
  const clean = reference.replace(/^\.?\/+/, '');
  if (index.files.has(clean)) return index.files.get(clean)!;
  const matches = [...index.files.keys()].filter((path) => path === clean || path.endsWith(`/${clean}`));
  return matches.length === 1 ? index.files.get(matches[0])! : null;
}

export function referencesTo(index: CodeIndex, symbol: CodeSymbol, limit = 20): Array<{ file: string; line: number; text: string }> {
  const importers = new Set(index.imports.filter((edge) => edge.to === symbol.file && (edge.names.length === 0 || edge.names.includes(symbol.container || symbol.name))).map((edge) => edge.from));
  importers.add(symbol.file);
  const pattern = new RegExp(`\\b${symbol.name.replace(/[$]/g, '\\$')}\\b`);
  const out: Array<{ file: string; line: number; text: string }> = [];
  for (const path of importers) {
    const file = index.files.get(path);
    if (!file) continue;
    file.lines.forEach((text, i) => {
      const line = i + 1;
      if (out.length >= limit) return;
      if (path === symbol.file && line >= symbol.line && line <= symbol.endLine) return;
      if (/^\s*import\b/.test(text)) return;
      if (pattern.test(text)) out.push({ file: path, line, text: text.trim().slice(0, 160) });
    });
  }
  return out;
}

/** Rota cujo handler (escrito dentro da própria declaração) contém a linha. */
export function enclosingRoute(index: CodeIndex, file: string, line: number): RouteDef | null {
  let best: RouteDef | null = null;
  for (const route of index.routes) {
    if (route.file !== file || route.line > line || route.endLine < line) continue;
    if (!best || route.line > best.line) best = route;
  }
  return best;
}

/** Menor função/método que contém a linha. */
export function enclosingSymbol(index: CodeIndex, file: string, line: number): CodeSymbol | null {
  let best: CodeSymbol | null = null;
  for (const symbol of index.symbols) {
    if (symbol.file !== file || symbol.line > line || symbol.endLine < line) continue;
    if (!['function', 'method', 'component'].includes(symbol.kind)) continue;
    if (!best || symbol.endLine - symbol.line < best.endLine - best.line) best = symbol;
  }
  return best;
}

export interface CodeContextOptions {
  budgetChars?: number;
  maxSymbols?: number;
  maxSymbolLines?: number;
}

export interface CodeContextResult {
  text: string;
  matchedSymbols: string[];
  openedFiles: string[];
  matchedRoutes: string[];
}

const OVERVIEW_REQUEST = /\b(?:estrutura|arquitetura|visao geral|como (?:o site|a froc|tudo) funciona|mapa do (?:site|projeto|codigo)|lista de arquivos|todos os arquivos|quais arquivos|quantos arquivos|quantas rotas|todas as rotas)\b/;
const FILE_LIST_REQUEST = /\b(?:lista de arquivos|todos os arquivos|quais arquivos|liste os arquivos)\b/;
const ROUTE_LIST_REQUEST = /\b(?:todas as rotas|liste as rotas|lista de rotas|quantas rotas|quais rotas)\b/;

/** Monta o contexto exato para uma pergunta. Nada é inventado: tudo vem do índice. */
export function buildCodeContext(index: CodeIndex, prompt: string, options: CodeContextOptions = {}): CodeContextResult {
  const budget = options.budgetChars ?? 70_000;
  const maxSymbols = options.maxSymbols ?? 8;
  const maxSymbolLines = options.maxSymbolLines ?? 220;
  const terms = extractQueryTerms(prompt);
  const normalizedPrompt = normalizeText(prompt);
  const sections: string[] = [];
  let used = 0;
  const push = (text: string): boolean => {
    if (used + text.length > budget) return false;
    sections.push(text);
    used += text.length;
    return true;
  };

  const codeFiles = [...index.files.values()].filter((file) => CODE_FILE.test(file.path));
  push(`[CÓDIGO DO SITE — commit ${index.commitSha.slice(0, 12)} — ${index.files.size} arquivos de texto, ${index.symbols.length} funções/classes/tipos, ${index.routes.length} rotas da API]`);

  // 1) Arquivos pedidos pelo nome (inteiros, ou o trecho das linhas pedidas)
  const openedFiles: string[] = [];
  for (const reference of terms.paths) {
    const file = findFile(index, reference);
    if (!file || openedFiles.includes(file.path)) continue;
    let text: string;
    if (terms.lineRequest) {
      const start = Math.max(1, terms.lineRequest.start - 25);
      const end = Math.min(file.lines.length, Math.max(terms.lineRequest.end, terms.lineRequest.start) + 25);
      text = `\n### ARQUIVO ${file.path} (linhas ${start}-${end} de ${file.lines.length})\n${numbered(file, start, end)}`;
    } else {
      const fullText = numbered(file, 1, file.lines.length);
      const room = Math.max(4_000, Math.floor((budget - used) * 0.6));
      text = fullText.length <= room
        ? `\n### ARQUIVO ${file.path} (completo, ${file.lines.length} linhas)\n${fullText}`
        : `\n### ARQUIVO ${file.path} (${file.lines.length} linhas; mostrando o início — peça "linhas X a Y" para ver outra parte)\n${fullText.slice(0, room)}`;
    }
    if (push(text)) openedFiles.push(file.path);
  }

  // 2) Rotas citadas (/api/...) e as telas que as chamam
  const matchedRoutes: string[] = [];
  for (const apiPath of terms.apiPaths) {
    const routes = index.routes.filter((route) => routeMatchesCall(route, apiPath) || route.fullPath.startsWith(apiPath));
    for (const route of routes.slice(0, 6)) {
      const callers = index.apiCalls.filter((call) => routeMatchesCall(route, call.path)).slice(0, 10);
      const file = index.files.get(route.file);
      const snippet = file ? numbered(file, route.line, Math.min(file.lines.length, route.line + 40)) : '';
      const text = `\n### ROTA ${route.method} ${route.fullPath} — ${route.file}:${route.line}\nChamada pelas telas: ${callers.length ? callers.map((call) => `${call.file}:${call.line}`).join(', ') : 'nenhuma tela chama esta rota diretamente'}\n${snippet}`;
      if (push(text)) matchedRoutes.push(`${route.method} ${route.fullPath}`);
    }
  }

  // 4) Coleções do Firestore citadas
  const knownCollections = Array.from(new Set(index.collections.map((use) => use.collection)));
  const citedCollections = knownCollections.filter((name) => normalizedPrompt.includes(name.toLowerCase()));
  for (const collection of citedCollections.slice(0, 4)) {
    const uses = index.collections.filter((use) => use.collection === collection).slice(0, 25);
    const lines = uses.map((use) => {
      const route = enclosingRoute(index, use.file, use.line);
      const owner = enclosingSymbol(index, use.file, use.line);
      const where = route ? `rota ${route.method} ${route.fullPath}` : owner ? `${owner.container ? `${owner.container}.` : ''}${owner.name}()` : '';
      return `- ${use.file}:${use.line}${where ? ` — dentro de ${where}` : ''}`;
    });
    push(`\n### COLEÇÃO ${collection} — ${uses.length} uso(s)\n${lines.join('\n')}`);
  }

  // 5) Visão geral, lista de rotas ou de arquivos quando pedida
  if (OVERVIEW_REQUEST.test(normalizedPrompt)) {
    const byFolder = new Map<string, number>();
    for (const path of index.files.keys()) {
      const folder = path.includes('/') ? path.split('/').slice(0, path.startsWith('server/') || path.startsWith('src/') ? 2 : 1).join('/') : '(raiz)';
      byFolder.set(folder, (byFolder.get(folder) || 0) + 1);
    }
    push(`\n### VISÃO GERAL\nPastas: ${[...byFolder.entries()].sort().map(([folder, count]) => `${folder} (${count})`).join(', ')}\n` +
      `Funções/classes: ${index.symbols.filter((symbol) => ['function', 'class', 'method', 'component'].includes(symbol.kind)).length}; componentes de tela: ${index.symbols.filter((symbol) => symbol.kind === 'component').length}; rotas: ${index.routes.length}; chamadas das telas à API: ${index.apiCalls.length}; coleções do banco: ${knownCollections.length} (${knownCollections.sort().join(', ')}).`);
  }
  if (ROUTE_LIST_REQUEST.test(normalizedPrompt)) {
    push(`\n### TODAS AS ROTAS DA API\n${index.routes.map((route) => `${route.method} ${route.fullPath} — ${route.file}:${route.line}`).sort().join('\n')}`);
  }
  if (FILE_LIST_REQUEST.test(normalizedPrompt)) {
    push(`\n### TODOS OS ARQUIVOS\n${[...index.files.values()].map((file) => `${file.path} (${file.lines.length} linhas)`).join('\n')}`);
  }

  // 3) Funções/classes/componentes citados ou relacionados
  const identifierSet = new Set(terms.identifiers.map((identifier) => identifier.toLowerCase()));
  const promptTokens = new Set(matchList(prompt, /[A-Za-z_$][A-Za-z0-9_$]{2,}/g).map((token) => token.toLowerCase()));
  const scored = index.symbols.map((symbol) => {
    const lower = symbol.name.toLowerCase();
    let score = 0;
    if (identifierSet.has(lower) || (promptTokens.has(lower) && symbol.name.length >= 5)) score += 100;
    if (symbol.container && promptTokens.has(symbol.container.toLowerCase())) score += 30;
    for (const word of terms.words) {
      if (word.length >= 4 && lower.includes(word)) score += 12;
      if (word.length >= 4 && symbol.file.toLowerCase().includes(word)) score += 4;
    }
    if (openedFiles.includes(symbol.file)) score -= 50;
    if (symbol.kind === 'interface' || symbol.kind === 'type' || symbol.kind === 'const') score -= 6;
    if (/Router$/i.test(symbol.name) && !identifierSet.has(lower)) score -= 40;
    if (/^(?:tests?|e2e)\//.test(symbol.file) && !/\b(?:teste|testes|test|tests|e2e)\b/.test(normalizedPrompt) && !identifierSet.has(lower)) score -= 25;
    if (symbol.kind === 'class' && symbol.endLine - symbol.line > 300 && !identifierSet.has(lower)) score -= 15;
    return { symbol, score };
  }).filter((item) => item.score >= 20).sort((a, b) => b.score - a.score || a.symbol.file.localeCompare(b.symbol.file));

  const matchedSymbols: string[] = [];
  for (const { symbol } of scored.slice(0, maxSymbols)) {
    const file = index.files.get(symbol.file);
    if (!file) continue;
    const end = Math.min(symbol.endLine, symbol.line + maxSymbolLines - 1);
    const refs = referencesTo(index, symbol, 15);
    const label = symbol.container ? `${symbol.container}.${symbol.name}` : symbol.name;
    const header = `\n### ${symbol.kind.toUpperCase()} ${label} — ${symbol.file}:${symbol.line}-${symbol.endLine}${symbol.exported ? ' (exportado)' : ''}\n` +
      `Usado em: ${refs.length ? refs.map((ref) => `${ref.file}:${ref.line}`).join(', ') : 'nenhum uso encontrado fora da própria definição'}\n`;
    const members = symbol.kind === 'class'
      ? index.symbols.filter((member) => member.container === symbol.name && member.file === symbol.file)
      : [];
    const body = symbol.kind === 'class' && symbol.endLine - symbol.line > 60
      ? `Métodos (${members.length}): ${members.map((member) => `${member.name} (linha ${member.line})`).join(', ')}\n(peça um método pelo nome para ver o código dele)`
      : `${numbered(file, symbol.line, end)}${end < symbol.endLine ? `\n      … (continua até a linha ${symbol.endLine})` : ''}`;
    const text = header + body;
    if (!push(text)) break;
    matchedSymbols.push(`${label} (${symbol.file}:${symbol.line})`);
  }

  // 6) Outros arquivos onde as palavras da pergunta aparecem (quando nada específico foi achado)
  if (matchedSymbols.length + openedFiles.length + matchedRoutes.length < 3 && terms.words.length) {
    const contentHits = codeFiles.map((file) => {
      const lower = file.content.toLowerCase();
      let score = 0;
      const lines: number[] = [];
      for (const word of terms.words) {
        if (word.length < 4) continue;
        let position = lower.indexOf(word);
        let count = 0;
        while (position !== -1 && count < 20) {
          count += 1;
          if (lines.length < 3) lines.push(lower.slice(0, position).split('\n').length);
          position = lower.indexOf(word, position + word.length);
        }
        score += count + (file.path.toLowerCase().includes(word) ? 10 : 0);
      }
      return { file, score, lines };
    }).filter((hit) => hit.score > 0).sort((a, b) => b.score - a.score).slice(0, 8);
    for (const hit of contentHits) {
      const snippets = Array.from(new Set(hit.lines)).map((line) => numbered(hit.file, line, line)).join('\n');
      if (!push(`\n### TRECHOS EM ${hit.file}\n${snippets}`)) break;
    }
  }

  if (sections.length === 1) {
    push('\nNenhum arquivo, função ou rota do site corresponde a esta pergunta. Diga isso com clareza em vez de supor; peça o nome do arquivo, da tela ou da função se precisar.');
  }
  return { text: sections.join('\n'), matchedSymbols, openedFiles, matchedRoutes };
}

const CODE_QUESTION = /\b(?:codigo|arquivo|arquivos|funcao|funcoes|metodo|classe|componente|rota|rotas|endpoint|api|tela|telas|botao|botoes|menu|painel|modal|bug|bugs|quebrad\w*|stack|trace|typescript|firestore|colecao|colecoes|regras?|deploy|commit|branch|import\w*|variavel|variaveis|env|backend|frontend|servidor|webhook|middleware|teste|testes|ci|build|linha|linhas)\b/;

/** Referência explícita ao próprio site (evita misturar o código da Froc em pedidos de outros projetos). */
const SITE_ANCHOR = /\b(?:froc\w*|frocia2?|nosso site|meu site|este site|esse site|neste site|nesse site|deste site|desse site|da plataforma|nesta plataforma|no site|do site|o site|painel admin\w*|painel administrativo|no ar|em producao)\b/;

const HEALTH_WORDS = /\b(?:erro|erros|falha\w*|bug|bugs|quebr\w*|problema\w*|travad\w*|trava\w*|lent\w*|fora do ar|no ar|funcionando|funciona|caiu|caido|instavel|alerta\w*|incidente\w*|status|saude|monitor\w*)\b/;
const HEALTH_SCOPE = /\b(?:hoje|agora|ontem|ultim\w*|recente\w*|tem algum|teve algum|algum erro|algum problema|deu erro|esta tudo|ta tudo|tudo certo|tudo ok|tudo bem|chat|login|cadastro|pagamento\w*|pix|cartao|plataforma|sistema|servidor|api|deploy|producao)\b/;

/**
 * O administrador está perguntando se o site tem erro, se está no ar, se algo quebrou?
 * Ex.: "tem algum erro no site hoje", "está tudo funcionando?", "o login caiu?".
 * Código colado (```) é pergunta sobre aquele código, não sobre a saúde do site.
 */
export function looksLikeSiteHealthQuestion(prompt: string): boolean {
  if (/```/.test(prompt)) return false;
  const normalized = normalizeText(prompt);
  if (!HEALTH_WORDS.test(normalized)) return false;
  return SITE_ANCHOR.test(normalized) || HEALTH_SCOPE.test(normalized);
}

/** O administrador está perguntando sobre o código/funcionamento do próprio site? */
export function looksLikeSiteCodeQuestion(prompt: string, index?: CodeIndex | null): boolean {
  const normalized = normalizeText(prompt);
  if (/\/api\//.test(prompt)) return true;
  if (index) {
    const cited = matchList(prompt, /[\w@.-]+(?:\/[\w@.[\]-]+)*\.(?:tsx?|jsx?|mjs|cjs|json|md|rules|ya?ml|css|html?|cmd)\b/g);
    if (cited.some((reference) => findFile(index, reference))) return true;
  } else if (/\b(?:server|src|shared|api|tests?|scripts|worker)\/[\w./-]+\.(?:tsx?|jsx?|mjs)\b/.test(prompt)) {
    return true;
  }
  if (SITE_ANCHOR.test(normalized) && (CODE_QUESTION.test(normalized) ||
    /\b(?:como|onde|qual|quais|quem|por que|porque|quando|quanto\w*|mostre|explique|liste|verifique|calcula\w*|funciona\w*|acontece|grava\w*|salva\w*|cobra\w*)\b/.test(normalized))) return true;
  if (index) {
    // Nome de coleção do banco citado (ex.: credit_reservations)
    const collectionNames = new Set(index.collections.map((use) => use.collection.toLowerCase()).filter((name) => name.length >= 6));
    if (matchList(normalized, /[a-z0-9_-]{6,}/g).some((token) => collectionNames.has(token))) return true;
    const tokens = new Set(matchList(prompt, /[A-Za-z_$][A-Za-z0-9_$]{5,}/g));
    if (tokens.size && index.symbols.some((symbol) => tokens.has(symbol.name))) return true;
  }
  return false;
}
