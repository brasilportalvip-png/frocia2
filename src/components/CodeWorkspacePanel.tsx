import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Code2,
  Download,
  FileCode2,
  FolderGit2,
  GitPullRequest,
  Loader2,
  RotateCcw,
  Search,
  Sparkles,
  X
} from 'lucide-react';
import { apiClient } from '../services/apiClient';
import { readSitesFromIndexedDb, readSitesSync, writeSites } from '../services/siteLocalStore';
import { useAuth } from '../context/AuthContext';

/** Evento para abrir o Modo Engenharia de Código: window.dispatchEvent(new CustomEvent(OPEN_CODE_WORKSPACE_EVENT, { detail: { url } })) */
export const OPEN_CODE_WORKSPACE_EVENT = 'froc:open-code-workspace';

export function openCodeWorkspace(url: string): void {
  window.dispatchEvent(new CustomEvent(OPEN_CODE_WORKSPACE_EVENT, { detail: { url } }));
}

interface WorkspaceFile {
  path: string;
  size: number;
  editable: boolean;
}

interface Workspace {
  owner: string;
  repository: string;
  fullName: string;
  defaultBranch: string;
  ref: string;
  commitSha: string;
  subpath: string;
  focusFile: string | null;
  files: WorkspaceFile[];
  truncated: boolean;
  sourceUrl: string;
}

interface HistoryEntry {
  id: string;
  instruction: string;
  explanation: string;
  changedFiles: string[];
  deletedFiles: string[];
  reviewNotes: string[];
  at: number;
}

interface SavedWorkspaceState {
  id: string;
  owner: string;
  repository: string;
  commitSha: string;
  subpath: string;
  overrides: Record<string, string>;
  deletions: string[];
  history: HistoryEntry[];
  updatedAt: number;
}

interface EditResponse {
  result: {
    explanation: string;
    changedFiles: string[];
    deletedFiles: string[];
    overrides: Record<string, string>;
    deletions: string[];
    reviewNotes: string[];
    syntaxCheckedFiles: number;
    attempts: number;
  };
  consumedCredits: number;
}

interface PackageResponse {
  filename: string;
  zipBase64: string;
  branch: string;
  compareUrl: string;
  files: string[];
  deletions: string[];
  checks: string[];
}

const MAX_LISTED_FILES = 700;

function storageKey(userId: string): string {
  return `frocia_code_workspaces_v1_${userId || 'guest'}`;
}

function workspaceId(ws: { owner: string; repository: string; commitSha: string; subpath: string }): string {
  return `${ws.owner}/${ws.repository}@${ws.commitSha}:${ws.subpath}`.toLowerCase();
}

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

function downloadBase64Zip(base64: string, filename: string): void {
  const bytes = Uint8Array.from(atob(base64), (char) => char.charCodeAt(0));
  const url = URL.createObjectURL(new Blob([bytes as unknown as BlobPart], { type: 'application/zip' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

export const CodeWorkspacePanel: React.FC<{ onCreditsChanged?: () => void }> = ({ onCreditsChanged }) => {
  const { user, isAuthenticated } = useAuth();
  const userId = user?.id || 'guest';

  const [isOpen, setIsOpen] = useState(false);
  const [requestedUrl, setRequestedUrl] = useState('');
  const [workspace, setWorkspace] = useState<Workspace | null>(null);
  const [opening, setOpening] = useState(false);
  const [openError, setOpenError] = useState<string | null>(null);

  const [overrides, setOverrides] = useState<Record<string, string>>({});
  const [deletions, setDeletions] = useState<string[]>([]);
  const [history, setHistory] = useState<HistoryEntry[]>([]);

  const [selectedPath, setSelectedPath] = useState<string | null>(null);
  const [showOriginal, setShowOriginal] = useState(false);
  const [fileContents, setFileContents] = useState<Record<string, string>>({});
  const [fileError, setFileError] = useState<string | null>(null);
  const [loadingFile, setLoadingFile] = useState(false);

  const [search, setSearch] = useState('');
  const [instruction, setInstruction] = useState('');
  const [focusSelected, setFocusSelected] = useState(true);
  const [editing, setEditing] = useState(false);
  const [editError, setEditError] = useState<string | null>(null);
  const [editCredits, setEditCredits] = useState(50);

  const [packaging, setPackaging] = useState(false);
  const [packageInfo, setPackageInfo] = useState<PackageResponse | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [mobileTab, setMobileTab] = useState<'files' | 'code' | 'ai'>('files');

  const activeIdRef = useRef<string>('');

  const open = useCallback(async (url: string) => {
    setIsOpen(true);
    setRequestedUrl(url);
    setOpenError(null);
    setPackageInfo(null);
    setEditError(null);
    setNotice(null);
    if (!isAuthenticated) {
      setOpenError('Faça login para abrir e corrigir repositórios.');
      return;
    }
    setOpening(true);
    try {
      const res = await apiClient<{ workspace: Workspace; editCredits: number }>('/api/code-workspace/open', {
        method: 'POST',
        body: JSON.stringify({ url })
      });
      const ws = res.workspace;
      const id = workspaceId(ws);
      // Só passa a salvar depois de recuperar o que já existia (evita apagar alterações salvas).
      activeIdRef.current = '';
      setEditCredits(res.editCredits || 50);
      setWorkspace(ws);
      setFileContents({});
      setSearch('');
      setShowOriginal(false);
      // Retoma alterações deste mesmo commit, se houver.
      const key = storageKey(userId);
      const local = readSitesSync<SavedWorkspaceState>(key);
      const list = Array.isArray(local) ? local : await readSitesFromIndexedDb<SavedWorkspaceState>(key);
      const saved = list.find((item) => item.id === id);
      setOverrides(saved?.overrides || {});
      setDeletions(saved?.deletions || []);
      setHistory(saved?.history || []);
      activeIdRef.current = id;
      if (saved && Object.keys(saved.overrides || {}).length + (saved.deletions || []).length > 0) {
        setNotice('Recuperei as alterações que você já tinha feito neste repositório.');
      }
      const first = ws.focusFile
        || ws.files.find((file) => /(?:^|\/)readme\.md$/i.test(file.path))?.path
        || ws.files.find((file) => file.editable)?.path
        || null;
      setSelectedPath(first);
      setMobileTab(first && ws.focusFile ? 'code' : 'files');
    } catch (error) {
      setWorkspace(null);
      setOpenError(error instanceof Error ? error.message : 'Não foi possível abrir o repositório.');
    } finally {
      setOpening(false);
    }
  }, [isAuthenticated, userId]);

  useEffect(() => {
    const handler = (event: Event) => {
      const url = (event as CustomEvent<{ url?: string }>).detail?.url;
      if (typeof url === 'string' && url.trim()) void open(url.trim());
    };
    window.addEventListener(OPEN_CODE_WORKSPACE_EVENT, handler);
    return () => window.removeEventListener(OPEN_CODE_WORKSPACE_EVENT, handler);
  }, [open]);

  // Salva as alterações neste navegador (localStorage ou IndexedDB quando ficar grande).
  useEffect(() => {
    if (!workspace) return;
    const id = workspaceId(workspace);
    if (id !== activeIdRef.current) return;
    const key = storageKey(userId);
    const timer = setTimeout(() => {
      void (async () => {
        const local = readSitesSync<SavedWorkspaceState>(key);
        const list = Array.isArray(local) ? local : await readSitesFromIndexedDb<SavedWorkspaceState>(key);
        const others = list.filter((item) => item.id !== id).slice(0, 9);
        const hasChanges = Object.keys(overrides).length + deletions.length + history.length > 0;
        const next = hasChanges
          ? [{ id, owner: workspace.owner, repository: workspace.repository, commitSha: workspace.commitSha, subpath: workspace.subpath, overrides, deletions, history, updatedAt: Date.now() }, ...others]
          : others;
        const result = await writeSites(key, next);
        if (result === 'failed') setNotice('Não consegui guardar as alterações neste navegador. Baixe o pacote de correção antes de fechar.');
      })();
    }, 400);
    return () => clearTimeout(timer);
  }, [workspace, overrides, deletions, history, userId]);

  const treePaths = useMemo(() => new Set((workspace?.files || []).map((file) => file.path)), [workspace]);

  const allFiles = useMemo(() => {
    type ListedFile = WorkspaceFile & { status: 'new' | 'modified' | 'deleted' | null };
    if (!workspace) return [] as ListedFile[];
    const list: ListedFile[] = workspace.files.map((file): ListedFile => ({
      ...file,
      status: deletions.includes(file.path) ? 'deleted' as const : overrides[file.path] !== undefined ? 'modified' as const : null,
    }));
    for (const path of Object.keys(overrides)) {
      if (!treePaths.has(path)) list.push({ path, size: overrides[path].length, editable: true, status: 'new' });
    }
    return list.sort((a, b) => a.path.localeCompare(b.path));
  }, [workspace, overrides, deletions, treePaths]);

  const filteredFiles = useMemo(() => {
    const query = search.trim().toLowerCase();
    const list = query ? allFiles.filter((file) => file.path.toLowerCase().includes(query)) : allFiles;
    // Alterados primeiro, para não se perderem numa lista grande.
    return [...list.filter((file) => file.status), ...list.filter((file) => !file.status)];
  }, [allFiles, search]);

  const changeCount = Object.keys(overrides).length + deletions.length;

  // Carrega o conteúdo original do arquivo selecionado (com cache).
  useEffect(() => {
    if (!workspace || !selectedPath) return;
    setFileError(null);
    if (fileContents[selectedPath] !== undefined || !treePaths.has(selectedPath)) return;
    const meta = workspace.files.find((file) => file.path === selectedPath);
    if (meta && !meta.editable) {
      setFileError(meta.size > 400_000 ? 'Arquivo grande demais para abrir aqui (limite de 400 KB).' : 'Este tipo de arquivo não é exibido como texto (imagem, binário ou protegido).');
      return;
    }
    let cancelled = false;
    setLoadingFile(true);
    apiClient<{ content: string }>('/api/code-workspace/file', {
      method: 'POST',
      body: JSON.stringify({ owner: workspace.owner, repository: workspace.repository, commitSha: workspace.commitSha, path: selectedPath })
    })
      .then((res) => { if (!cancelled) setFileContents((current) => ({ ...current, [selectedPath]: res.content })); })
      .catch((error) => { if (!cancelled) setFileError(error instanceof Error ? error.message : 'Não foi possível abrir o arquivo.'); })
      .finally(() => { if (!cancelled) setLoadingFile(false); });
    return () => { cancelled = true; };
  }, [workspace, selectedPath, fileContents, treePaths]);

  const selectedStatus = selectedPath
    ? deletions.includes(selectedPath) ? 'deleted' : overrides[selectedPath] !== undefined ? (treePaths.has(selectedPath) ? 'modified' : 'new') : null
    : null;
  const displayedContent = selectedPath
    ? (selectedStatus === 'modified' || selectedStatus === 'new') && !showOriginal
      ? overrides[selectedPath]
      : fileContents[selectedPath]
    : undefined;

  const undoFile = (path: string) => {
    setOverrides((current) => {
      const next = { ...current };
      delete next[path];
      return next;
    });
    setDeletions((current) => current.filter((item) => item !== path));
    setShowOriginal(false);
  };

  const discardAll = () => {
    setOverrides({});
    setDeletions([]);
    setHistory([]);
    setPackageInfo(null);
    setNotice('Alterações descartadas. O repositório voltou ao original.');
  };

  const runEdit = async () => {
    if (!workspace || editing) return;
    const text = instruction.trim();
    if (text.length < 3) {
      setEditError('Descreva o que deve ser corrigido.');
      return;
    }
    setEditing(true);
    setEditError(null);
    setPackageInfo(null);
    try {
      const res = await apiClient<EditResponse>('/api/code-workspace/edit', {
        method: 'POST',
        body: JSON.stringify({
          owner: workspace.owner,
          repository: workspace.repository,
          commitSha: workspace.commitSha,
          subpath: workspace.subpath,
          instruction: text,
          overrides,
          deletions,
          ...(focusSelected && selectedPath ? { focusFiles: [selectedPath] } : {}),
          idempotencyKey: `code-${crypto.randomUUID()}`
        })
      });
      setOverrides(res.result.overrides);
      setDeletions(res.result.deletions);
      setHistory((current) => [...current, {
        id: `h-${Date.now()}`,
        instruction: text,
        explanation: res.result.explanation,
        changedFiles: res.result.changedFiles,
        deletedFiles: res.result.deletedFiles,
        reviewNotes: res.result.reviewNotes,
        at: Date.now()
      }]);
      setInstruction('');
      const firstChanged = res.result.changedFiles[0];
      if (firstChanged) {
        setSelectedPath(firstChanged);
        setShowOriginal(false);
      }
      onCreditsChanged?.();
    } catch (error) {
      setEditError(`${error instanceof Error ? error.message : 'Não foi possível corrigir agora.'} Nada foi alterado e nenhum crédito foi cobrado.`);
    } finally {
      setEditing(false);
    }
  };

  const buildPackage = async () => {
    if (!workspace || packaging || changeCount === 0) return;
    setPackaging(true);
    setEditError(null);
    try {
      const res = await apiClient<PackageResponse>('/api/code-workspace/package', {
        method: 'POST',
        body: JSON.stringify({
          owner: workspace.owner,
          repository: workspace.repository,
          commitSha: workspace.commitSha,
          baseBranch: workspace.ref && !/^[a-f0-9]{40}$/i.test(workspace.ref) ? workspace.ref : workspace.defaultBranch,
          subpath: workspace.subpath,
          overrides,
          deletions,
          notes: history.map((entry) => entry.explanation)
        })
      });
      downloadBase64Zip(res.zipBase64, res.filename);
      setPackageInfo(res);
    } catch (error) {
      setEditError(error instanceof Error ? error.message : 'Não foi possível montar o pacote.');
    } finally {
      setPackaging(false);
    }
  };

  const close = () => {
    setIsOpen(false);
    setPackageInfo(null);
  };

  if (!isOpen) return null;

  const statusBadge = (status: 'new' | 'modified' | 'deleted' | null) => {
    if (status === 'modified') return <span className="rounded bg-amber-400/20 px-1.5 text-[10px] font-bold text-amber-200" title="Alterado">M</span>;
    if (status === 'new') return <span className="rounded bg-emerald-400/20 px-1.5 text-[10px] font-bold text-emerald-200" title="Novo">N</span>;
    if (status === 'deleted') return <span className="rounded bg-red-400/20 px-1.5 text-[10px] font-bold text-red-200" title="Removido">D</span>;
    return null;
  };

  return (
    <div className="fixed inset-0 z-[70] flex flex-col bg-slate-950 text-white" role="dialog" aria-modal="true" aria-label="Modo Engenharia de Código">
      <header className="flex shrink-0 flex-wrap items-center gap-2 border-b border-white/10 bg-slate-900 px-3 py-2">
        <FolderGit2 className="h-5 w-5 shrink-0 text-purple-300" aria-hidden="true" />
        <div className="min-w-0 flex-1">
          <p className="truncate text-sm font-bold">{workspace ? workspace.fullName : 'Modo Engenharia de Código'}</p>
          {workspace && (
            <p className="truncate text-[11px] text-white/60">
              {workspace.ref} @ {workspace.commitSha.slice(0, 7)}{workspace.subpath ? ` · pasta ${workspace.subpath}` : ''} · {workspace.files.length} arquivos{workspace.truncated ? ' (lista parcial)' : ''}
            </p>
          )}
        </div>
        {workspace && (
          <>
            {changeCount > 0 && (
              <button type="button" onClick={discardAll} className="min-h-9 rounded-lg border border-white/15 px-3 py-1.5 text-xs font-bold text-white/80 hover:bg-white/10" title="Volta todos os arquivos ao original">
                Descartar tudo
              </button>
            )}
            <button
              type="button"
              onClick={() => void buildPackage()}
              disabled={changeCount === 0 || packaging || editing}
              className="flex min-h-9 items-center gap-1.5 rounded-lg bg-purple-600 px-3 py-1.5 text-xs font-bold hover:bg-purple-500 disabled:cursor-not-allowed disabled:opacity-40"
              title="Baixa um ZIP com os arquivos corrigidos e o APLICAR_E_ABRIR_PR.cmd"
            >
              {packaging ? <Loader2 className="h-4 w-4 animate-spin" /> : <Download className="h-4 w-4" />}
              Baixar pacote de correção{changeCount > 0 ? ` (${changeCount})` : ''}
            </button>
          </>
        )}
        <button type="button" onClick={close} className="flex min-h-9 items-center rounded-lg bg-white/10 px-3 py-1.5 text-xs font-bold hover:bg-red-500/80" aria-label="Fechar o Modo Engenharia de Código">
          <X className="h-4 w-4" />
        </button>
      </header>

      {opening && (
        <div className="flex flex-1 flex-col items-center justify-center gap-3 text-sm text-white/70">
          <Loader2 className="h-8 w-8 animate-spin text-purple-300" />
          Abrindo {requestedUrl}...
        </div>
      )}

      {!opening && openError && (
        <div className="flex flex-1 flex-col items-center justify-center gap-4 p-6 text-center">
          <AlertTriangle className="h-10 w-10 text-amber-300" />
          <p className="max-w-lg text-sm text-white/80">{openError}</p>
          {isAuthenticated && requestedUrl && (
            <button type="button" onClick={() => void open(requestedUrl)} className="rounded-lg bg-purple-600 px-4 py-2 text-xs font-bold hover:bg-purple-500">
              Tentar de novo
            </button>
          )}
        </div>
      )}

      {!opening && !openError && workspace && (
        <>
          <nav className="flex shrink-0 border-b border-white/10 md:hidden" aria-label="Seções">
            {([['files', 'Arquivos'], ['code', 'Código'], ['ai', `IA${changeCount ? ` (${changeCount})` : ''}`]] as const).map(([tab, label]) => (
              <button key={tab} type="button" onClick={() => setMobileTab(tab)} className={`flex-1 py-2 text-xs font-bold ${mobileTab === tab ? 'border-b-2 border-purple-400 text-white' : 'text-white/60'}`}>
                {label}
              </button>
            ))}
          </nav>

          <div className="grid min-h-0 flex-1 md:grid-cols-[17rem_minmax(0,1fr)_21rem]">
            {/* Arquivos */}
            <aside className={`${mobileTab === 'files' ? 'flex' : 'hidden'} min-h-0 flex-col border-r border-white/10 md:flex`}>
              <label className="flex items-center gap-2 border-b border-white/10 px-3 py-2">
                <Search className="h-4 w-4 text-white/50" aria-hidden="true" />
                <input
                  value={search}
                  onChange={(event) => setSearch(event.target.value)}
                  placeholder="Buscar arquivo..."
                  className="w-full bg-transparent text-xs text-white placeholder:text-white/40 focus:outline-none"
                  aria-label="Buscar arquivo"
                />
              </label>
              <ul className="min-h-0 flex-1 overflow-y-auto py-1 text-xs">
                {filteredFiles.slice(0, MAX_LISTED_FILES).map((file) => (
                  <li key={file.path}>
                    <button
                      type="button"
                      onClick={() => { setSelectedPath(file.path); setShowOriginal(false); setMobileTab('code'); }}
                      className={`flex w-full items-center gap-2 px-3 py-1 text-left hover:bg-white/5 ${selectedPath === file.path ? 'bg-purple-500/20 text-white' : 'text-white/75'} ${file.status === 'deleted' ? 'line-through opacity-60' : ''}`}
                      title={file.path}
                    >
                      <FileCode2 className={`h-3.5 w-3.5 shrink-0 ${file.editable ? 'text-white/50' : 'text-white/20'}`} aria-hidden="true" />
                      <span className="min-w-0 flex-1 truncate">{workspace.subpath && file.path.startsWith(`${workspace.subpath}/`) ? file.path.slice(workspace.subpath.length + 1) : file.path}</span>
                      {statusBadge(file.status)}
                    </button>
                  </li>
                ))}
                {filteredFiles.length > MAX_LISTED_FILES && (
                  <li className="px-3 py-2 text-[11px] text-white/50">Mostrando {MAX_LISTED_FILES} de {filteredFiles.length}. Use a busca para achar o arquivo.</li>
                )}
                {filteredFiles.length === 0 && <li className="px-3 py-2 text-[11px] text-white/50">Nenhum arquivo encontrado.</li>}
              </ul>
            </aside>

            {/* Código */}
            <section className={`${mobileTab === 'code' ? 'flex' : 'hidden'} min-h-0 min-w-0 flex-col md:flex`}>
              {selectedPath ? (
                <>
                  <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-white/10 px-3 py-2">
                    <Code2 className="h-4 w-4 text-white/50" aria-hidden="true" />
                    <span className="min-w-0 flex-1 truncate font-mono text-xs">{selectedPath}</span>
                    {statusBadge(selectedStatus as 'new' | 'modified' | 'deleted' | null)}
                    {selectedStatus === 'modified' && (
                      <button type="button" onClick={() => setShowOriginal((value) => !value)} className="rounded-md border border-white/15 px-2 py-1 text-[11px] font-bold text-white/80 hover:bg-white/10">
                        {showOriginal ? 'Ver alterado' : 'Ver original'}
                      </button>
                    )}
                    {selectedStatus && (
                      <button type="button" onClick={() => undoFile(selectedPath)} className="flex items-center gap-1 rounded-md border border-white/15 px-2 py-1 text-[11px] font-bold text-white/80 hover:bg-white/10" title="Volta este arquivo ao original">
                        <RotateCcw className="h-3 w-3" /> Desfazer
                      </button>
                    )}
                    {workspace.files.find((file) => file.path === selectedPath) && (
                      <a
                        href={`https://github.com/${workspace.owner}/${workspace.repository}/blob/${workspace.commitSha}/${selectedPath.split('/').map(encodeURIComponent).join('/')}`}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="rounded-md border border-white/15 px-2 py-1 text-[11px] font-bold text-white/80 hover:bg-white/10"
                      >
                        GitHub
                      </a>
                    )}
                  </div>
                  <div className="min-h-0 flex-1 overflow-auto bg-black/40">
                    {selectedStatus === 'deleted' ? (
                      <p className="p-4 text-xs text-red-200">Este arquivo será removido pelo pacote de correção.</p>
                    ) : loadingFile && displayedContent === undefined ? (
                      <div className="flex items-center gap-2 p-4 text-xs text-white/60"><Loader2 className="h-4 w-4 animate-spin" /> Abrindo arquivo...</div>
                    ) : fileError && displayedContent === undefined ? (
                      <p className="p-4 text-xs text-amber-200">{fileError}</p>
                    ) : (
                      <pre className="min-w-max p-3 font-mono text-[12px] leading-5 text-white/90"><code>{displayedContent ?? ''}</code></pre>
                    )}
                  </div>
                </>
              ) : (
                <p className="p-6 text-sm text-white/60">Escolha um arquivo na lista.</p>
              )}
            </section>

            {/* IA */}
            <aside className={`${mobileTab === 'ai' ? 'flex' : 'hidden'} min-h-0 flex-col border-l border-white/10 md:flex`}>
              <div className="min-h-0 flex-1 space-y-3 overflow-y-auto p-3">
                {notice && <p className="rounded-lg border border-sky-400/30 bg-sky-500/10 p-2 text-[11px] text-sky-100">{notice}</p>}
                {packageInfo && (
                  <div className="space-y-2 rounded-xl border border-emerald-400/30 bg-emerald-500/10 p-3 text-[12px] text-emerald-50">
                    <p className="flex items-center gap-1.5 font-bold"><GitPullRequest className="h-4 w-4" /> Pacote baixado: {packageInfo.filename}</p>
                    <ol className="list-decimal space-y-1 pl-4">
                      <li>Extraia o ZIP inteiro.</li>
                      <li>Dê dois cliques em <b>APLICAR_E_ABRIR_PR.cmd</b>.</li>
                      <li>Ele cria a branch <code className="text-emerald-200">{packageInfo.branch}</code>, aplica {packageInfo.files.length + packageInfo.deletions.length} alteração(ões){packageInfo.checks.length ? `, roda ${packageInfo.checks.map((check) => `npm run ${check}`).join(', ')}` : ''} e envia a branch.</li>
                      <li>Na página do GitHub que abrir: <b>Create pull request</b> → aguarde os checks → <b>Merge pull request</b>.</li>
                    </ol>
                    <p className="text-emerald-100/80">A main só muda quando você clicar em Merge.</p>
                  </div>
                )}
                {history.length === 0 && !packageInfo && (
                  <div className="rounded-xl border border-white/10 bg-white/5 p-3 text-[12px] text-white/70">
                    <p className="mb-1 font-bold text-white">Como funciona</p>
                    <p>Descreva o bug ou a melhoria. A IA lê os arquivos relevantes, corrige, confere a sintaxe e passa por uma revisão antes de aceitar. Você vê cada arquivo alterado e depois baixa o pacote com o instalador que abre o Pull Request.</p>
                  </div>
                )}
                {history.map((entry) => (
                  <div key={entry.id} className="space-y-1.5 rounded-xl border border-white/10 bg-white/5 p-3 text-[12px]">
                    <p className="text-white/50">Você: {entry.instruction}</p>
                    <p className="text-white/90">{entry.explanation}</p>
                    <div className="flex flex-wrap gap-1">
                      {entry.changedFiles.map((path) => (
                        <button key={path} type="button" onClick={() => { setSelectedPath(path); setShowOriginal(false); setMobileTab('code'); }} className="rounded bg-amber-400/15 px-1.5 py-0.5 font-mono text-[10px] text-amber-100 hover:bg-amber-400/25">{path}</button>
                      ))}
                      {entry.deletedFiles.map((path) => (
                        <span key={path} className="rounded bg-red-400/15 px-1.5 py-0.5 font-mono text-[10px] text-red-100 line-through">{path}</span>
                      ))}
                    </div>
                    {entry.reviewNotes.length > 0 ? (
                      <p className="flex gap-1 text-amber-200"><AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" /> Revisão ainda aponta: {entry.reviewNotes.join('; ')}</p>
                    ) : (
                      <p className="flex items-center gap-1 text-emerald-300"><CheckCircle2 className="h-3.5 w-3.5" /> Sintaxe conferida e revisão aprovada.</p>
                    )}
                  </div>
                ))}
                {editError && <p role="alert" className="rounded-lg border border-red-400/30 bg-red-500/10 p-2 text-[12px] text-red-100">{editError}</p>}
              </div>
              <div className="shrink-0 space-y-2 border-t border-white/10 p-3">
                <textarea
                  value={instruction}
                  onChange={(event) => setInstruction(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
                      event.preventDefault();
                      void runEdit();
                    }
                  }}
                  rows={4}
                  maxLength={6000}
                  disabled={editing}
                  placeholder="Ex.: o login falha quando o e-mail tem letra maiúscula; corrija e adicione um teste."
                  className="w-full resize-none rounded-lg border border-white/15 bg-black/30 p-2 text-xs text-white placeholder:text-white/40 focus:border-purple-400 focus:outline-none"
                  aria-label="O que deve ser corrigido"
                />
                {selectedPath && (
                  <label className="flex items-center gap-2 text-[11px] text-white/70">
                    <input type="checkbox" checked={focusSelected} onChange={(event) => setFocusSelected(event.target.checked)} />
                    Priorizar o arquivo aberto ({selectedPath.split('/').pop()})
                  </label>
                )}
                <button
                  type="button"
                  onClick={() => void runEdit()}
                  disabled={editing || instruction.trim().length < 3}
                  className="flex w-full items-center justify-center gap-2 rounded-lg bg-gradient-to-r from-purple-600 to-fuchsia-600 px-3 py-2 text-xs font-extrabold hover:brightness-110 disabled:cursor-not-allowed disabled:opacity-40"
                >
                  {editing ? <Loader2 className="h-4 w-4 animate-spin" /> : <Sparkles className="h-4 w-4" />}
                  {editing ? 'Corrigindo, conferindo e revisando...' : `Corrigir com a IA · ${editCredits} créditos`}
                </button>
                <p className="text-[10px] text-white/45">Se a correção não passar nas checagens, nada é aplicado e os créditos voltam. {formatSize(Object.values(overrides as Record<string, string>).reduce((total: number, value: string) => total + value.length, 0))} alterados.</p>
              </div>
            </aside>
          </div>
        </>
      )}
    </div>
  );
};

export default CodeWorkspacePanel;
