import React, { useEffect, useRef, useState } from 'react';
import {
  ArrowRight,
  Check,
  CheckCircle2,
  Github,
  Globe,
  Loader2,
  ScanSearch,
  ShieldCheck,
  X
} from 'lucide-react';
import { getIdToken } from '../lib/firebase';
import { createTextAttachment } from '../services/attachmentService';
import { UploadedFile } from '../types';
import { openCodeWorkspace } from './CodeWorkspacePanel';

interface UrlImporterModalProps {
  isOpen: boolean;
  onClose: () => void;
  onImport: (file: UploadedFile) => void;
  defaultType?: 'url' | 'github';
  initialUrl?: string;
}

interface ImportedContent {
  type: 'url' | 'github' | 'site-audit';
  sourceUrl: string;
  finalUrl: string;
  title: string;
  summary: string;
  content: string;
  mimeType: 'text/plain' | 'application/json';
  structure: string[];
  fetchedAt: string;
}

interface ImportResponse {
  imported: ImportedContent;
}

function safeFilenamePart(value: string): string {
  return value
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 100) || 'conteudo-importado';
}

function filenameForImport(imported: ImportedContent): string {
  if (imported.type === 'github') {
    return `github-${safeFilenamePart(imported.title)}.json`;
  }

  if (imported.type === 'site-audit') {
    try {
      return `auditoria-site-${safeFilenamePart(new URL(imported.finalUrl).hostname)}.json`;
    } catch {
      return `auditoria-site-${safeFilenamePart(imported.title)}.json`;
    }
  }

  try {
    const hostname = new URL(imported.finalUrl).hostname;
    return `pagina-${safeFilenamePart(hostname)}.txt`;
  } catch {
    return `pagina-${safeFilenamePart(imported.title)}.txt`;
  }
}

async function readErrorMessage(response: Response): Promise<string> {
  const payload = await response.json().catch(() => null) as
    | { error?: string | { message?: string } }
    | null;

  if (typeof payload?.error === 'string') return payload.error;
  if (payload?.error && typeof payload.error.message === 'string') {
    return payload.error.message;
  }
  return `Não foi possível importar o endereço (${response.status}).`;
}

export const UrlImporterModal: React.FC<UrlImporterModalProps> = ({
  isOpen,
  onClose,
  onImport,
  defaultType = 'url',
  initialUrl = ''
}) => {
  const [importType, setImportType] = useState<'url' | 'github' | 'site-audit'>(defaultType);
  const [urlInput, setUrlInput] = useState(initialUrl);
  const [isLoading, setIsLoading] = useState(false);
  const [isPreparingFile, setIsPreparingFile] = useState(false);
  const [isOpeningSite, setIsOpeningSite] = useState(false);
  const [auditPageLimit, setAuditPageLimit] = useState<10 | 20 | 40>(20);
  const [previewData, setPreviewData] = useState<ImportedContent | null>(null);
  const [importError, setImportError] = useState<string | null>(null);
  const requestControllerRef = useRef<AbortController | null>(null);

  const resetModal = () => {
    requestControllerRef.current?.abort();
    requestControllerRef.current = null;
    setImportType(defaultType);
    setUrlInput('');
    setIsLoading(false);
    setIsPreparingFile(false);
    setAuditPageLimit(20);
    setPreviewData(null);
    setImportError(null);
  };

  useEffect(() => {
    if (isOpen) {
      setImportType(defaultType);
    } else {
      resetModal();
    }

    return () => requestControllerRef.current?.abort();
  }, [isOpen, defaultType]);

  const handleClose = () => {
    resetModal();
    onClose();
  };

  useEffect(() => {
    if (!isOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') handleClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
    // handleClose só usa refs/setters estáveis; reanexar a cada abertura basta.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOpen]);

  const handleTypeChange = (type: 'url' | 'github' | 'site-audit') => {
    requestControllerRef.current?.abort();
    setImportType(type);
    setUrlInput('');
    setPreviewData(null);
    setImportError(null);
    setIsLoading(false);
  };

  const handleOpenAsSite = async () => {
    const normalizedUrl = urlInput.trim();
    if (!normalizedUrl || isLoading || isOpeningSite) return;
    setIsOpeningSite(true);
    setImportError(null);
    try {
      const token = await getIdToken();
      if (!token) throw new Error('Faça login para importar repositórios.');
      const response = await fetch('/api/imports/github-site', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ url: normalizedUrl })
      });
      if (!response.ok) throw new Error(await readErrorMessage(response));
      const payload = await response.json() as { site?: { html: string | null; title: string; repository: string; sourceUrl: string; fullDownloadUrl: string; report: { kind: string; complete: boolean; message: string } } };
      const site = payload.site;
      if (!site) throw new Error('O servidor não retornou o site.');
      if (!site.html) {
        throw new Error(`${site.report.message} Este repositório não é um site: use "Abrir código para corrigir" para trabalhar no código dele.`);
      }
      window.dispatchEvent(new CustomEvent('froc:open-imported-site', { detail: site }));
      handleClose();
    } catch (error) {
      setImportError(error instanceof Error ? error.message : 'Não foi possível abrir o site do GitHub.');
    } finally {
      setIsOpeningSite(false);
    }
  };

  const handleFetchUrl = async (event: React.FormEvent) => {
    event.preventDefault();
    const normalizedUrl = urlInput.trim();
    if (!normalizedUrl || isLoading) return;

    requestControllerRef.current?.abort();
    const controller = new AbortController();
    requestControllerRef.current = controller;
    setIsLoading(true);
    setPreviewData(null);
    setImportError(null);

    try {
      const token = await getIdToken();
      if (!token) {
        throw new Error('Faça login para importar páginas ou repositórios.');
      }

      const response = await fetch(
        importType === 'site-audit' ? '/api/site-audits' : '/api/imports/external',
        {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`
        },
        body: JSON.stringify(
          importType === 'site-audit'
            ? { url: normalizedUrl, maxPages: auditPageLimit }
            : { type: importType, url: normalizedUrl }
        ),
        signal: controller.signal
        }
      );

      if (!response.ok) {
        throw new Error(await readErrorMessage(response));
      }

      const payload = await response.json() as ImportResponse;
      if (!payload.imported?.content) {
        throw new Error('O servidor não retornou conteúdo para anexar.');
      }

      setPreviewData(payload.imported);
    } catch (error) {
      if (error instanceof DOMException && error.name === 'AbortError') return;
      setImportError(
        error instanceof Error
          ? error.message
          : 'Não foi possível analisar o endereço informado.'
      );
    } finally {
      if (requestControllerRef.current === controller) {
        requestControllerRef.current = null;
        setIsLoading(false);
      }
    }
  };

  const handleConfirmImport = async () => {
    if (!previewData || isPreparingFile) return;

    setIsPreparingFile(true);
    setImportError(null);

    try {
      const file = await createTextAttachment({
        name: filenameForImport(previewData),
        content: previewData.content,
        mimeType: previewData.mimeType,
        source: previewData.type === 'site-audit' ? 'url' : previewData.type,
        type: previewData.type === 'site-audit' ? 'code' : previewData.type
      });

      const importedFile: UploadedFile = {
        ...file,
        url: previewData.finalUrl,
        extractedSummary: previewData.summary,
        insights: {
          docType:
            previewData.type === 'github'
              ? 'Repositório público do GitHub'
              : previewData.type === 'site-audit'
                ? 'Auditoria verificável de site'
                : 'Página pública da web',
          keyTopics: previewData.structure.slice(0, 20)
        }
      };

      onImport(importedFile);
      handleClose();
    } catch (error) {
      setImportError(
        error instanceof Error
          ? error.message
          : 'Não foi possível preparar o conteúdo importado.'
      );
    } finally {
      setIsPreparingFile(false);
    }
  };

  if (!isOpen) return null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center overflow-y-auto bg-black/85 p-4 max-sm:backdrop-blur-none sm:backdrop-blur-xl"
      onClick={handleClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Importar projeto"
        onClick={(event) => event.stopPropagation()}
        className="relative max-h-[calc(100dvh-2rem)] w-full max-w-lg space-y-5 overflow-y-auto rounded-[32px] border border-amber-400/20 bg-zinc-950 p-6 text-white shadow-2xl shadow-amber-500/10">
        <div className="flex items-center justify-between border-b border-white/10 pb-4">
          <div className="flex items-center gap-2.5">
            <div className="flex h-10 w-10 items-center justify-center rounded-2xl bg-gradient-to-tr from-amber-500 to-yellow-200 text-black shadow-lg shadow-amber-500/20">
              {importType === 'github' ? (
                <Github className="h-5 w-5" />
              ) : importType === 'site-audit' ? (
                <ScanSearch className="h-5 w-5" />
              ) : (
                <Globe className="h-5 w-5" />
              )}
            </div>
            <div>
              <h3 className="text-base font-bold">
                {importType === 'github'
                  ? 'Importar repositório público'
                  : importType === 'site-audit'
                    ? 'Auditar site público'
                    : 'Importar página pública'}
              </h3>
              <p className="text-xs text-white/60">
                Conteúdo real validado pelo backend da Froc.IA
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={handleClose}
            disabled={isPreparingFile}
            aria-label="Fechar importador"
            className="rounded-full p-2 text-white/70 transition hover:bg-white/10 hover:text-white disabled:opacity-40"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        <div className="flex items-center gap-2 rounded-xl border border-white/10 bg-white/5 p-1 text-xs font-medium">
          <button
            type="button"
            onClick={() => handleTypeChange('url')}
            disabled={isLoading || isPreparingFile}
            className={`flex flex-1 items-center justify-center gap-1.5 rounded-lg py-2 transition-all ${
              importType === 'url'
                ? 'bg-amber-400 font-bold text-black'
                : 'text-white/60 hover:text-white'
            }`}
          >
            <Globe className="h-3.5 w-3.5" /> Página web
          </button>
          <button
            type="button"
            onClick={() => handleTypeChange('github')}
            disabled={isLoading || isPreparingFile}
            className={`flex flex-1 items-center justify-center gap-1.5 rounded-lg py-2 transition-all ${
              importType === 'github'
                ? 'bg-amber-400 font-bold text-black'
                : 'text-white/60 hover:text-white'
            }`}
          >
            <Github className="h-3.5 w-3.5" /> GitHub público
          </button>
          <button
            type="button"
            onClick={() => handleTypeChange('site-audit')}
            disabled={isLoading || isPreparingFile}
            className={`flex flex-1 items-center justify-center gap-1.5 rounded-lg py-2 transition-all ${
              importType === 'site-audit'
                ? 'bg-amber-400 font-bold text-black'
                : 'text-white/60 hover:text-white'
            }`}
          >
            <ScanSearch className="h-3.5 w-3.5" /> Site inteiro
          </button>
        </div>

        <form onSubmit={(event) => void handleFetchUrl(event)} className="space-y-3">
          <div>
            <label
              htmlFor="external-import-url"
              className="mb-1.5 block text-xs font-semibold text-white/80"
            >
              {importType === 'github'
                ? 'URL do repositório público'
                : importType === 'site-audit'
                  ? 'URL inicial do site público'
                  : 'URL da página pública'}
            </label>
            <div className="flex gap-2">
              <input
                id="external-import-url"
                type="url"
                value={urlInput}
                maxLength={2048}
                onChange={(event) => {
                  setUrlInput(event.target.value);
                  setPreviewData(null);
                  setImportError(null);
                }}
                placeholder={
                  importType === 'github'
                    ? 'https://github.com/usuario/repositorio'
                    : importType === 'site-audit'
                      ? 'https://exemplo.com/'
                      : 'https://exemplo.com/pagina'
                }
                required
                disabled={isLoading || isPreparingFile}
                className="min-w-0 flex-1 rounded-2xl border border-white/10 bg-white/5 px-4 py-3 text-xs text-white outline-none transition placeholder:text-white/30 focus:border-amber-400/50 disabled:opacity-50"
              />
              <button
                type="submit"
                disabled={isLoading || isPreparingFile || !urlInput.trim()}
                className="flex shrink-0 items-center gap-1.5 rounded-2xl bg-gradient-to-r from-amber-500 to-yellow-300 px-5 py-3 text-xs font-extrabold text-black shadow-lg shadow-amber-500/20 transition hover:brightness-110 disabled:cursor-not-allowed disabled:opacity-40"
              >
                {isLoading ? (
                  <Loader2 className="h-4 w-4 animate-spin" />
                ) : (
                  <ArrowRight className="h-4 w-4" />
                )}
                {isLoading ? 'Analisando...' : 'Analisar'}
              </button>
            </div>
          </div>
          {importType === 'site-audit' && (
            <div className="flex items-center justify-between gap-3 rounded-2xl border border-white/10 bg-white/5 px-4 py-3">
              <div>
                <label htmlFor="site-audit-page-limit" className="block text-xs font-semibold text-white/80">
                  Limite desta execução
                </label>
                <p className="mt-0.5 text-[10px] text-white/45">
                  Ao atingir o limite, o relatório será marcado como parcial.
                </p>
              </div>
              <select
                id="site-audit-page-limit"
                value={auditPageLimit}
                onChange={(event) => setAuditPageLimit(Number(event.target.value) as 10 | 20 | 40)}
                disabled={isLoading || isPreparingFile}
                className="rounded-xl border border-white/10 bg-zinc-900 px-3 py-2 text-xs font-bold text-white outline-none focus:border-amber-400/50"
              >
                <option value={10}>10 páginas</option>
                <option value={20}>20 páginas</option>
                <option value={40}>40 páginas</option>
              </select>
            </div>
          )}
        </form>

        {previewData && (
          <div className="space-y-3 rounded-2xl border border-emerald-400/20 bg-emerald-400/5 p-4">
            <div className="flex items-start gap-2 text-xs font-bold text-emerald-300">
              <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0" />
              <span>{previewData.title}</span>
            </div>
            <p className="text-xs leading-relaxed text-white/70">
              {previewData.summary.replace(/\s*Projeto completo:\s*\S+$/, '')}
            </p>
            {previewData.type === 'github' && previewData.summary.startsWith('IMPORTAÇÃO PARCIAL') && (
              <div className="rounded-xl border border-amber-400/40 bg-amber-400/10 p-3 text-xs leading-relaxed text-amber-100">
                <strong>Atenção:</strong> nem todos os arquivos foram lidos pela IA. Ela vai te avisar o que ficou de fora e não vai inventar essas partes.
                {(() => {
                  const zip = previewData.summary.match(/https:\/\/\S+\.zip/);
                  return zip ? (
                    <a href={zip[0]} target="_blank" rel="noopener noreferrer" className="mt-2 block font-bold underline">
                      Baixar o projeto completo (ZIP)
                    </a>
                  ) : null;
                })()}
              </div>
            )}

            {previewData.structure.length > 0 && (
              <div className="border-t border-white/10 pt-2">
                <span className="mb-1.5 block text-[10px] font-bold uppercase tracking-wider text-white/40">
                  Estrutura encontrada
                </span>
                <div className="max-h-28 space-y-1 overflow-y-auto">
                  {previewData.structure.slice(0, 12).map((item) => (
                    <div
                      key={item}
                      className="truncate rounded-lg bg-white/5 px-2.5 py-1 font-mono text-[10px] text-white/75"
                      title={item}
                    >
                      {item}
                    </div>
                  ))}
                </div>
              </div>
            )}

            <div className="flex items-start gap-2 border-t border-white/10 pt-3 text-[11px] text-white/55">
              <ShieldCheck className="mt-0.5 h-3.5 w-3.5 shrink-0 text-amber-300" />
              <span>
                Fonte verificada pelo backend. O conteúdo e o SHA-256 serão anexados somente após sua confirmação.
              </span>
            </div>
          </div>
        )}

        {importError && (
          <p role="alert" className="text-xs font-medium text-red-300">
            {importError}
          </p>
        )}

        <div className="flex flex-col-reverse gap-3 border-t border-white/10 pt-4 sm:flex-row sm:flex-wrap sm:items-center sm:justify-end [&>button]:justify-center">
          <button
            type="button"
            onClick={handleClose}
            disabled={isPreparingFile}
            className="rounded-xl border border-white/10 px-4 py-2.5 text-xs font-bold text-white/80 transition hover:bg-white/10 hover:text-white disabled:opacity-40"
          >
            Cancelar
          </button>
          {importType === 'github' && (
            <button
              type="button"
              onClick={() => {
                const target = urlInput.trim();
                if (!target) return;
                openCodeWorkspace(target);
                handleClose();
              }}
              disabled={!urlInput.trim() || isOpeningSite || isPreparingFile}
              className="flex items-center gap-1.5 rounded-xl border border-purple-400/50 px-4 py-2.5 text-xs font-extrabold text-purple-200 transition hover:bg-purple-400/10 disabled:cursor-not-allowed disabled:opacity-40"
              title="Abre qualquer repositório público (ou uma pasta/branch) como código: a IA corrige e você baixa o pacote que abre o Pull Request"
            >
              <Github className="h-4 w-4" />
              Abrir código para corrigir
            </button>
          )}
          {importType === 'github' && (
            <button
              type="button"
              onClick={() => void handleOpenAsSite()}
              disabled={!urlInput.trim() || isLoading || isOpeningSite || isPreparingFile}
              className="flex items-center gap-1.5 rounded-xl border border-amber-400/50 px-4 py-2.5 text-xs font-extrabold text-amber-200 transition hover:bg-amber-400/10 disabled:cursor-not-allowed disabled:opacity-40"
              title="Baixa o site inteiro (HTML, CSS, JS e imagens) e abre no editor"
            >
              {isOpeningSite ? <Loader2 className="h-4 w-4 animate-spin" /> : <Github className="h-4 w-4" />}
              {isOpeningSite ? 'Baixando site inteiro...' : 'Abrir site inteiro no editor'}
            </button>
          )}
          <button
            type="button"
            onClick={() => void handleConfirmImport()}
            disabled={!previewData || isLoading || isPreparingFile}
            className="flex items-center gap-1.5 rounded-xl bg-gradient-to-r from-amber-500 to-yellow-300 px-5 py-2.5 text-xs font-extrabold text-black shadow-lg shadow-amber-500/20 transition hover:brightness-110 disabled:cursor-not-allowed disabled:opacity-40"
          >
            {isPreparingFile ? (
              <Loader2 className="h-4 w-4 animate-spin" />
            ) : (
              <Check className="h-4 w-4" />
            )}
            {isPreparingFile ? 'Validando...' : 'Anexar ao projeto'}
          </button>
        </div>
      </div>
    </div>
  );
};
