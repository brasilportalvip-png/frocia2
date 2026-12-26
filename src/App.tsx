import { isMediaCreationRequest, pickImageAspectRatio } from '../shared/frocIntentRouter';
import { committeeNavigation } from './services/committeeNavigation';
import { ProfessionalBuildPanel, FactoryBuildRunner } from './components/ProfessionalBuildPanel';
import { ProjectConfigurationPanel } from './components/ProjectConfigurationPanel';
import React, {
  useState,
  useEffect,
  useRef,
  lazy,
  Suspense
} from 'react';
import { Header } from './components/Header';
import { Sidebar } from './components/Sidebar';
import { PreviewFrame } from './components/PreviewFrame';
import { SandboxedSiteFrame } from './components/SandboxedSiteFrame';
import { CodeViewer } from './components/CodeViewer';

import { Dashboard } from './components/Dashboard';
import { ChatCentral } from './components/ChatCentral';
import { ArtifactCanvasPanel } from './components/ArtifactCanvasPanel';
import { useAuth } from './context/AuthContext';
import { apiClient, ApiClientError } from './services/apiClient';
import { readSitesSync, readSitesFromIndexedDb, writeSites, mergeSitesById } from './services/siteLocalStore';
import { CodeWorkspacePanel } from './components/CodeWorkspacePanel';
import { streamApiEvents } from './services/sseClient';
import { toAIAttachmentPayloads } from './services/attachmentService';
import { isProjectEditRequest } from './services/projectEditIntent';
import { lazyWithRetry } from './utils/lazyWithRetry';
import { ErrorBoundary } from './components/ErrorBoundary';
import { SiteCommandToast } from './components/SiteCommandToast';
import { requestSiteConfirmation, setSiteCommandEnvironment, useSiteCommand } from './services/siteCommandBus';
import { resolveNamedItem } from '../shared/siteCommandCatalog';
import { clickTarget, findClickTarget, listVisibleActions, typeIntoField } from './services/siteDomActuator';

// Criador de sites (mesma tela e motor do Forja Studio): carrega só quando abre.
const ForjaStudio = lazyWithRetry(() => import('./forja/ForjaStudio'));
const ExportModal = lazyWithRetry(() => import('./components/ExportModal').then(m => ({ default: m.ExportModal })));
const PricingPage = lazyWithRetry(() => import('./components/PricingPage').then(m => ({ default: m.PricingPage })));
const IntegrationsPage = lazyWithRetry(() => import('./components/IntegrationsPage').then(m => ({ default: m.IntegrationsPage })));
const AdminPanel = lazyWithRetry(() => import('./components/AdminPanel').then(m => ({ default: m.AdminPanel })));
const AuthModal = lazyWithRetry(() => import('./components/AuthModal').then(m => ({ default: m.AuthModal })));
const CostEstimationModal = lazyWithRetry(() => import('./components/CostEstimationModal').then(m => ({ default: m.CostEstimationModal })));
const MediaGenerationModal = lazyWithRetry(() =>
  import('./components/MediaGenerationModal').then((module) => ({
    default: module.MediaGenerationModal,
  }))
);
import {
  GeneratedSite,
  ChatMessage,
  Conversation,
  ViewMode,
  DeviceView,
  SiteTemplate,
  AppNavigationMode,
  UserProfile,
  ChatMode,
  ArtifactData,
  UploadedFile
} from './types';
import { STARTER_TEMPLATES } from './data/templates';
import { X, Loader2, ShieldAlert } from 'lucide-react';

const LOCAL_STORAGE_KEY_PREFIX = 'frocia_saved_sites_v1';

function getPartitionedKey(prefix: string, uid: string): string {
  const safeUid = uid && uid.trim().length > 0 ? uid : 'guest';
  return `${prefix}_${safeUid}`;
}

const CHAT_MODE_TO_AI_MODE: Partial<
  Record<
    ChatMode,
    | 'fast'
    | 'smart'
    | 'deep'
    | 'code'
    | 'research'
    | 'site-builder'
    | 'image'
    | 'video'
  >
> = {
  'Rápido': 'fast',
  'Inteligente': 'smart',
  'Profundo': 'deep',
  'Programação': 'code',
  'Pesquisa': 'research',
  'Criador de projetos': 'site-builder',
  'Imagem': 'image',
  'Vídeo': 'video'
};

type ResearchJobStatus =
  | 'queued'
  | 'in_progress'
  | 'finalizing'
  | 'completed'
  | 'failed'
  | 'cancelled'
  | 'incomplete';

interface AIExecutionResult {
  text: string;
  modelUsed: string;
  executionId: string;
  consumedCredits: number;
  citations?: ChatMessage['citations'];
  fallbackUsed?: boolean;
}

interface ResearchJobView {
  jobId: string;
  status: ResearchJobStatus;
  progress: {
    percent: number;
    stage: string;
    searches: number;
    pagesOpened: number;
    inPageFinds: number;
  };
  limitations: string[];
  result?: AIExecutionResult;
  error?: { code: string; message: string };
}

const RESEARCH_POLL_INTERVAL_MS = 2_000;
const RESEARCH_MAX_WAIT_MS = 25 * 60 * 1_000;

function waitForNextResearchPoll(signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const finish = () => {
      signal.removeEventListener('abort', abort);
      resolve();
    };
    const timeout = window.setTimeout(finish, RESEARCH_POLL_INTERVAL_MS);
    const abort = () => {
      window.clearTimeout(timeout);
      signal.removeEventListener('abort', abort);
      reject(
        Object.assign(new Error('Pesquisa cancelada pelo usuário.'), {
          code: 'request_aborted'
        })
      );
    };
    if (signal.aborted) {
      abort();
      return;
    }
    signal.addEventListener('abort', abort, { once: true });
  });
}

function researchProgressText(job: ResearchJobView): string {
  const progress = job.progress;
  return [
    `Pesquisa profunda — ${progress.stage} (${progress.percent}%)`,
    `Buscas: ${progress.searches} · páginas abertas: ${progress.pagesOpened} · trechos localizados: ${progress.inPageFinds}`,
    'Você pode interromper a pesquisa a qualquer momento.',
  ].join('\n');
}

function upsertResearchProgress(
  messages: ChatMessage[],
  messageId: string,
  job: ResearchJobView
): ChatMessage[] {
  const next: ChatMessage = {
    id: messageId,
    sender: 'ai',
    text: researchProgressText(job),
    timestamp: Date.now()
  };
  return messages.some((message) => message.id === messageId)
    ? messages.map((message) =>
        message.id === messageId ? { ...message, text: next.text } : message
      )
    : [...messages, next];
}

export default function App() {
  const { user: authUser, loading, isAuthenticated, isAdmin, profileError, logout, refreshProfile } = useAuth();

  const [navMode, setNavMode] = useState<AppNavigationMode>(() => committeeNavigation(window.location.href).openAdmin ? 'admin' : 'studio');
  const [viewMode, setViewMode] = useState<ViewMode>('preview');
  // Celular/tablet em pé: um painel por vez (Chat | Prévia | Código).
  const [mobilePane, setMobilePane] = useState<'chat' | 'preview' | 'code'>('chat');
  const [deviceView, setDeviceView] = useState<DeviceView>('desktop');
  const [selectedModel, setSelectedModel] = useState<string>('auto');

  const [savedSites, setSavedSites] = useState<GeneratedSite[]>([]);
  const [professionalBuildId, setProfessionalBuildId] = useState<string | null>(null);
  const [factoryDispatchNotice, setFactoryDispatchNotice] = useState<string | null>(null);
  const [backgroundBuildStatus, setBackgroundBuildStatus] = useState<string | null>(null);
  const [isProjectConfigurationOpen, setIsProjectConfigurationOpen] = useState(false);
  const [activeSite, setActiveSite] = useState<GeneratedSite | null>(null);
  // Estúdio de criação aberto (pedido novo ou projeto salvo).
  const [forjaLaunch, setForjaLaunch] = useState<{ key: number; prompt?: string; projectId?: string; files?: UploadedFile[] } | null>(null);
  const [chatMessages, setChatMessages] = useState<ChatMessage[]>([]);

  const [isGenerating, setIsGenerating] = useState<boolean>(false);
  // O que a Froc está fazendo enquanto ainda não há texto (pesquisando, conferindo...).
  const [generationStatus, setGenerationStatus] = useState<string | null>(null);
  useEffect(() => {
    if (!isGenerating) setGenerationStatus(null);
  }, [isGenerating]);

const activeRequestControllerRef =
  useRef<AbortController | null>(null);
// A própria IA pode acionar imagem/vídeo/site no meio da conversa (ver FROC_ACTION).
const handleChatRequestRef =
  useRef<((text: string, mode: ChatMode, files?: UploadedFile[]) => Promise<void>) | null>(null);
const activeResearchJobIdRef =
  useRef<string | null>(null);

const [isRefining, setIsRefining] = useState<boolean>(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [isOffline, setIsOffline] = useState(typeof navigator !== 'undefined' && navigator.onLine === false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [projectsNotice, setProjectsNotice] = useState<string | null>(null);
  const [deletingSiteIds, setDeletingSiteIds] = useState<string[]>([]);

  const [selectedChatMode, setSelectedChatMode] = useState<ChatMode>('Inteligente');
  const [activeArtifact, setActiveArtifact] = useState<ArtifactData | null>(null);
  const [isArtifactOpen, setIsArtifactOpen] = useState<boolean>(false);

 const [isExportOpen, setIsExportOpen] = useState<boolean>(false);

const [mediaModal, setMediaModal] = useState<{
  isOpen: boolean;
  mode: 'image' | 'video';
  initialPrompt: string;
}>({
  isOpen: false,
  mode: 'image',
  initialPrompt: '',
});

const [isFullscreen, setIsFullscreen] = useState<boolean>(false);
const [isAuthOpen, setIsAuthOpen] = useState<boolean>(false);
  const [isMobileSidebarOpen, setIsMobileSidebarOpen] = useState<boolean>(false);
  const [conversations, setConversations] = useState<Conversation[]>([]);
  const [conversationsLoading, setConversationsLoading] = useState<boolean>(false);
  const [conversationsError, setConversationsError] = useState<string | null>(null);

  const [currentConversationId, setCurrentConversationId] =
  useState<string | null>(null);
  // React state is committed asynchronously. Event handlers that create a
  // conversation and immediately send a message must read the synchronous
  // ref, otherwise the first turn can be written to a second conversation.
  const currentConversationIdRef = useRef<string | null>(null);
  const updateCurrentConversationId = (conversationId: string | null) => {
    currentConversationIdRef.current = conversationId;
    setCurrentConversationId(conversationId);
  };

  // Garante uma conversa no servidor antes de gerar mídia, para a imagem/vídeo ficar gravada nela.
  const ensureConversationForMedia = async (prompt: string) => {
    if (currentConversationIdRef.current || !isAuthenticated) return;
    try {
      const created = await apiClient<{ conversation: Conversation }>('/api/conversations', {
        method: 'POST',
        body: JSON.stringify({ title: prompt.slice(0, 30) || 'Nova Conversa', mode: 'smart' })
      });
      if (created?.conversation?.id) {
        updateCurrentConversationId(created.conversation.id);
        setConversations((previous) => [created.conversation, ...previous]);
      }
    } catch (conversationError) {
      console.warn('A mídia será gerada sem gravar na conversa:', conversationError);
    }
  };

  useEffect(() => {
    let cancelled = false;
    void import('./services/mediaGenerationService').then(({ MediaGenerationService }) => {
      if (!cancelled) MediaGenerationService.setConversationProvider(() => currentConversationIdRef.current);
    });
    return () => {
      cancelled = true;
    };
  }, []);

const handleStopGeneration = () => {
  const controller =
    activeRequestControllerRef.current;

  if (
    controller &&
    !controller.signal.aborted
  ) {
    controller.abort();
  }

  const researchJobId = activeResearchJobIdRef.current;
  activeResearchJobIdRef.current = null;
  if (researchJobId) {
    if (authUser?.id) {
      try {
        localStorage.removeItem(
          getPartitionedKey('frocia_active_research', authUser.id)
        );
      } catch {
        // O cancelamento remoto continua sendo tentado.
      }
    }
    void apiClient(
      `/api/ai/research-jobs/${researchJobId}/cancel`,
      { method: 'POST' }
    ).catch(() => {
      // A pesquisa também será cancelada pelo timeout do provedor se a rede cair.
    });
  }

  activeRequestControllerRef.current = null;
  setIsGenerating(false);
};

const fetchConversations = async () => {
    if (!isAuthenticated) return;
    setConversationsLoading(true);
    setConversationsError(null);
    try {
      const res = await apiClient<{ conversations: Conversation[] }>('/api/conversations');
      setConversations(res.conversations || []);
    } catch (err: any) {
      console.warn('Erro ao buscar conversas:', err);
      setConversationsError('Não foi possível carregar o histórico de conversas.');
    } finally {
      setConversationsLoading(false);
    }
  };

  // Recarrega do servidor os arquivos de imagem/vídeo das mensagens restauradas.
  const hydrateStoredMedia = async (messages: ChatMessage[]) => {
    const pending = messages.filter((m) => m.media?.mediaId && !m.media.url).slice(-12);
    if (pending.length === 0) return;
    const { MediaGenerationService } = await import('./services/mediaGenerationService');
    await Promise.all(
      pending.map(async (message) => {
        const media = message.media!;
        try {
          const url =
            media.type === 'image'
              ? await MediaGenerationService.getStoredImageUrl(media.mediaId!)
              : await MediaGenerationService.getStoredVideoUrl(media.mediaId!);
          setChatMessages((current) =>
            current.map((item) => (item.id === message.id && item.media ? { ...item, media: { ...item.media, url } } : item))
          );
        } catch (mediaError) {
          console.warn('Arquivo de mídia indisponível:', mediaError);
          setChatMessages((current) =>
            current.map((item) => (item.id === message.id && item.media ? { ...item, media: { ...item.media, unavailable: true } } : item))
          );
        }
      })
    );
  };

  const loadMessagesForConversation = async (convId: string): Promise<boolean> => {
    try {
      const res = await apiClient<{
        messages: Array<{
          id: string;
          role: string;
          content: string;
          createdAt: string;
          citations?: ChatMessage['citations'];
          media?: { id: string; type: 'image' | 'video'; prompt: string; creditsSpent?: number } | null;
        }>;
      }>(`/api/conversations/${convId}/messages`);

      // A pessoa já abriu outra conversa: esta resposta atrasada não pode trocar a tela.
      if (currentConversationIdRef.current !== convId) return true;

      if (res.messages) {
        // Registros automáticos de imagem/vídeo servem de memória para a IA; na tela viram aviso discreto.
        const mapped: ChatMessage[] = res.messages.map((m) => ({
          id: m.id,
          sender: m.role === 'user' && !m.content.startsWith('[Registro automático]') ? 'user' : 'ai',
          text: m.content.startsWith('[Registro automático]')
            ? m.content.replace('[Registro automático] Pedi', '🗂️ Você pediu')
            : m.content,
          timestamp: new Date(m.createdAt).getTime(),
          citations: m.citations,
          ...(m.media
            ? {
                media: {
                  type: m.media.type,
                  prompt: m.media.prompt,
                  status: 'completed' as const,
                  creditsSpent: m.media.creditsSpent,
                  mediaId: m.media.id
                }
              }
            : {})
        }));
        setChatMessages(mapped);
        void hydrateStoredMedia(mapped);
        return true;
      }
      return false;
    } catch (err: any) {
      console.warn(`Erro ao carregar mensagens da conversa ${convId}:`, err);
      return currentConversationIdRef.current !== convId;
    }
  };

  // Auditoria de projetos pela conversa (administrador): o executor escreve o andamento
  // como mensagens do Froc IA; enquanto houver auditoria andando, a conversa se atualiza sozinha.
  const auditLiveVersionRef = useRef('');
  useEffect(() => {
    if (!isAdmin || !currentConversationId || isGenerating) return undefined;
    const convId = currentConversationId;
    let cancelled = false;
    let timer: number | undefined;
    const tick = async (first: boolean) => {
      try {
        const live = await apiClient<{ active: boolean; version: string }>(
          `/api/admin/external-audits/live?conversationId=${encodeURIComponent(convId)}`
        );
        if (cancelled || currentConversationIdRef.current !== convId) return;
        const changed = !first && live.version !== auditLiveVersionRef.current;
        auditLiveVersionRef.current = live.version;
        if (changed) await loadMessagesForConversation(convId);
        if (live.active && !cancelled) timer = window.setTimeout(() => void tick(false), 8000);
      } catch {
        // Falha passageira durante uma auditoria: tenta de novo; sem auditoria conhecida, não insiste.
        if (!cancelled && !first) timer = window.setTimeout(() => void tick(false), 20000);
      }
    };
    void tick(true);
    return () => {
      cancelled = true;
      if (timer) window.clearTimeout(timer);
    };
  }, [isAdmin, currentConversationId, isGenerating]);

  // Fallback user object for components expecting UserProfile
  const currentUser: UserProfile = authUser || {
    id: 'guest',
    name: 'Visitante',
    email: '',
    avatarUrl: '',
    role: 'user',
    plan: 'Teste',
    creditsRemaining: 0,
    creditsMax: 0,
    isAuthenticated: false,
  };

  // Projetos salvos neste navegador: localStorage ou, quando ele enche, IndexedDB.
  const savedSitesKeyRef = useRef<string>('');
  const loadSavedSitesFor = (key: string) => {
    savedSitesKeyRef.current = key;
    const localSites = readSitesSync<GeneratedSite>(key);
    if (Array.isArray(localSites)) {
      if (localSites.length > 0) setSavedSites(localSites);
      return;
    }
    void readSitesFromIndexedDb<GeneratedSite>(key).then((sites) => {
      // Ignora se a conta mudou enquanto a leitura acontecia.
      if (sites.length > 0 && savedSitesKeyRef.current === key) {
        setSavedSites((current) => mergeSitesById(current, sites));
      }
    });
  };

  // Zero in-memory state and load user-partitioned data whenever account switches
  useEffect(() => {
    const userUid = currentUser.id || 'guest';
    const activeConvKey = getPartitionedKey('frocia_active_conv', userUid);
    const savedSitesKey = getPartitionedKey(LOCAL_STORAGE_KEY_PREFIX, userUid);

    // Clean legacy unpartitioned global keys if present
    try {
      localStorage.removeItem('frocia_active_conversation_id');
      localStorage.removeItem('frocia_saved_sites_v1');
    } catch (storageError) {
      console.warn('Não foi possível remover chaves locais antigas:', storageError);
    }

    // Strictly zero in-memory state before loading new account data
    setChatMessages([]);
    setConversations([]);
    setSavedSites([]);
    setActiveSite(null);
    setErrorMsg(null);

    if (!isAuthenticated) {
      updateCurrentConversationId(null);
      // Load guest saved sites if present
      loadSavedSitesFor(savedSitesKey);
      return;
    }

    // Load partition key for active conversation
    const savedConvId = localStorage.getItem(activeConvKey);
    updateCurrentConversationId(savedConvId);

    fetchConversations();

    if (savedConvId) {
      loadMessagesForConversation(savedConvId).then((success) => {
        if (!success) {
          updateCurrentConversationId(null);
          try {
            localStorage.removeItem(activeConvKey);
          } catch (storageError) {
            console.warn('Não foi possível limpar a conversa ativa local:', storageError);
          }
          setChatMessages([]);
        }
      });
    }

    // Load partitioned saved sites
    loadSavedSitesFor(savedSitesKey);
  }, [currentUser.id, isAuthenticated]);

  // Retoma uma pesquisa longa após atualização da página ou queda da conexão.
  useEffect(() => {
    if (!isAuthenticated || !authUser?.id || activeResearchJobIdRef.current) {
      return;
    }
    const storageKey = getPartitionedKey(
      'frocia_active_research',
      authUser.id
    );
    const jobId = localStorage.getItem(storageKey);
    if (!jobId || !/^research_[A-Za-z0-9-]{20,80}$/.test(jobId)) return;

    const controller = new AbortController();
    let disposed = false;
    activeResearchJobIdRef.current = jobId;
    activeRequestControllerRef.current = controller;
    setIsGenerating(true);

    const resume = async () => {
      const progressMessageId = `research-progress-${jobId}`;
      try {
        while (!disposed) {
          const refreshed = await apiClient<{ job: ResearchJobView }>(
            `/api/ai/research-jobs/${jobId}`,
            { signal: controller.signal }
          );
          const job = refreshed.job;
          setChatMessages((current) =>
            upsertResearchProgress(current, progressMessageId, job)
          );
          if (['completed', 'failed', 'cancelled', 'incomplete'].includes(job.status)) {
            localStorage.removeItem(storageKey);
            setChatMessages((current) => {
              const withoutProgress = current.filter(
                (message) => message.id !== progressMessageId
              );
              if (job.status === 'completed' && job.result) {
                const resultId = `ai-research-${job.result.executionId}`;
                return withoutProgress.some((message) => message.id === resultId)
                  ? withoutProgress
                  : [
                      ...withoutProgress,
                      {
                        id: resultId,
                        sender: 'ai',
                        text: job.result.text,
                        timestamp: Date.now(),
                        citations: job.result.citations ?? []
                      }
                    ];
              }
              return [
                ...withoutProgress,
                {
                  id: `ai-research-ended-${jobId}`,
                  sender: 'ai',
                  text:
                    job.error?.message ||
                    job.limitations?.[0] ||
                    'A pesquisa foi encerrada sem resultado completo.',
                  timestamp: Date.now()
                }
              ];
            });
            await refreshProfile();
            break;
          }
          await waitForNextResearchPoll(controller.signal);
        }
      } catch (error) {
        if (!controller.signal.aborted) {
          console.warn('A pesquisa será retomada na próxima abertura.', error);
        }
      } finally {
        if (activeResearchJobIdRef.current === jobId) {
          activeResearchJobIdRef.current = null;
        }
        if (activeRequestControllerRef.current === controller) {
          activeRequestControllerRef.current = null;
          setIsGenerating(false);
        }
      }
    };

    void resume();
    return () => {
      disposed = true;
      controller.abort();
    };
  }, [isAuthenticated, authUser?.id]);

  const handleNewChat = async () => {
    if (!isAuthenticated) {
      setIsAuthOpen(true);
      return;
    }

    try {
      const res = await apiClient<{ conversation: Conversation }>('/api/conversations', {
        method: 'POST',
        body: JSON.stringify({
          title: 'Nova Conversa',
          mode: 'smart'
        })
      });

      if (res.conversation) {
        updateCurrentConversationId(res.conversation.id);
        try {
          const activeConvKey = getPartitionedKey('frocia_active_conv', currentUser.id);
          localStorage.setItem(activeConvKey, res.conversation.id);
        } catch (storageError) {
          console.warn('Não foi possível salvar a conversa ativa local:', storageError);
        }
        setConversations((prev) => [res.conversation, ...prev]);
        setChatMessages([]);
        setActiveSite(null);
        setErrorMsg(null);
      }
    } catch (err: any) {
      console.error('Erro ao criar conversa:', err);
      setErrorMsg('Não foi possível iniciar uma nova conversa.');
    }
  };

  const handleSelectConversation = async (convId: string) => {
    // A resposta em andamento pertence à conversa anterior.
    if (convId !== currentConversationIdRef.current && activeRequestControllerRef.current) handleStopGeneration();
    setErrorMsg(null);
    updateCurrentConversationId(convId);
    const activeConvKey = getPartitionedKey('frocia_active_conv', currentUser.id);
    try {
      localStorage.setItem(activeConvKey, convId);
    } catch (storageError) {
      console.warn('Não foi possível salvar a conversa selecionada localmente:', storageError);
    }

    const success = await loadMessagesForConversation(convId);
    if (!success) {
      updateCurrentConversationId(null);
      try {
        localStorage.removeItem(activeConvKey);
      } catch (storageError) {
        console.warn('Não foi possível limpar a conversa inválida localmente:', storageError);
      }
      setChatMessages([]);
      setErrorMsg('Não foi possível abrir essa conversa agora. Ela continua no histórico; tente novamente.');
    }
  };

  const handleDeleteConversation = async (convId: string): Promise<boolean> => {
    const activeConvKey = getPartitionedKey('frocia_active_conv', currentUser.id);
    try {
      await apiClient(`/api/conversations/${convId}`, { method: 'DELETE' });
      setConversations((prev) => prev.filter((c) => c.id !== convId));

      if (currentConversationIdRef.current === convId) {
        updateCurrentConversationId(null);
        try {
          localStorage.removeItem(activeConvKey);
        } catch (storageError) {
          console.warn('Não foi possível remover a conversa ativa local:', storageError);
        }
        setChatMessages([]);
      }
      return true;
    } catch (err: any) {
      console.error('Erro ao deletar conversa:', err);
      return false;
    }
  };

  // Cost Estimation Modal State
  const [costModal, setCostModal] = useState<{
    isOpen: boolean;
    opType: string;
    credits: number;
    desc: string;
    onConfirm: () => void;
  }>({
    isOpen: false,
    opType: '',
    credits: 0,
    desc: '',
    onConfirm: () => {}
  });

  useEffect(() => {
    const goOffline = () => setIsOffline(true);
    const goOnline = () => setIsOffline(false);
    window.addEventListener('offline', goOffline);
    window.addEventListener('online', goOnline);
    return () => {
      window.removeEventListener('offline', goOffline);
      window.removeEventListener('online', goOnline);
    };
  }, []);

  useEffect(() => {
    setMobilePane(activeSite ? 'preview' : 'chat');
    if (activeSite) setViewMode((mode) => (mode === 'split' ? 'preview' : mode));
  }, [activeSite?.id]);

  const persistSitesList = (sites: GeneratedSite[]) => {
    void writeSites(getPartitionedKey(LOCAL_STORAGE_KEY_PREFIX, currentUser.id), sites).then((result) => {
      if (result === 'failed') {
        setErrorMsg('Não consegui guardar seus projetos neste navegador (espaço cheio). Baixe os projetos importantes pelo botão "Baixar projeto" antes de fechar a página.');
      }
    });
  };

  const saveSitesToStorage = (sites: GeneratedSite[]) => {
    setSavedSites(sites);
    persistSitesList(sites);
  };

  // Atualiza um projeto salvo sem depender de cópias antigas do estado (o executor da
  // construção roda em segundo plano e chama isto várias vezes).
  const patchSite = (siteId: string, patch: Partial<GeneratedSite>) => {
    setActiveSite((current) => (current && current.id === siteId ? { ...current, ...patch } : current));
    setSavedSites((current) => {
      const next = current.map((site) => (site.id === siteId ? { ...site, ...patch } : site));
      persistSitesList(next);
      return next;
    });
  };
  const handleFactoryPreview = (siteId: string, html: string, digest: string) => {
    patchSite(siteId, { html, previewDigest: digest, updatedAt: Date.now() });
  };

  // Abre no editor um site estático importado do GitHub (evento vindo do importador).
  useEffect(() => {
    const onOpenImportedSite = (event: Event) => {
      const detail = (event as CustomEvent).detail as {
        html: string; title: string; repository: string; sourceUrl: string; fullDownloadUrl: string;
        sourceKind?: 'zip' | 'github';
        sourceDigest?: string;
        report: { complete: boolean; message: string; kind?: string; bundle?: { packages?: string[]; missingEnv?: string[]; notes?: string[] } };
      } | undefined;
      if (!detail?.html) return;
      const fromZip = detail.sourceKind === 'zip';
      const origin = fromZip ? `arquivo ZIP "${detail.repository}"` : detail.sourceUrl;
      const importedSite: GeneratedSite = {
        id: `local-${fromZip ? 'zip' : 'gh'}-${Date.now()}`,
        title: detail.title || detail.repository,
        description: `Importado de ${origin}`,
        prompt: fromZip ? `Site importado de ${origin}` : `Site importado do GitHub: ${detail.sourceUrl}`,
        category: fromZip ? 'Importado de ZIP' : 'Importado do GitHub',
        colorPalette: 'Original do projeto',
        tone: 'Original',
        html: detail.html,
        // ZIP não tem fonte remota para recompilar: alterações pelo chat editam a prévia montada.
        compiledFromSource: !fromZip && detail.report.kind === 'react_bundled',
        sourceUrl: fromZip ? undefined : detail.sourceUrl,
        contextDigest: [
          `Origem: ${origin}`,
          `Relatório da importação: ${detail.report.message}`,
          detail.report.bundle?.packages?.length ? `Pacotes usados: ${detail.report.bundle.packages.join(', ')}` : '',
          detail.report.bundle?.missingEnv?.length
            ? `VARIÁVEIS DE AMBIENTE NECESSÁRIAS (valores não informados): ${detail.report.bundle.missingEnv.join(', ')}`
            : '',
          detail.sourceDigest || ''
        ].filter(Boolean).join('\n\n').slice(0, 36000),
        createdAt: Date.now(),
        updatedAt: Date.now()
      };
      setActiveSite(importedSite);
      saveSitesToStorage([importedSite, ...savedSites.filter(s => s.id !== importedSite.id)]);
      setChatMessages([
        {
          id: `msg-${Date.now()}`,
          sender: 'ai',
          text: `Site "${importedSite.title}" aberto no editor.\n\n${detail.report.message}${
            detail.report.complete || fromZip ? '\n\nTudo foi trazido. O que você quer alterar?' : `\n\nO que ficou de fora está listado acima. Projeto completo para download: ${detail.fullDownloadUrl}`
          }${
            detail.report.bundle?.missingEnv?.length
              ? `\n\nEste projeto usa variáveis de ambiente: ${detail.report.bundle.missingEnv.join(', ')}. Na prévia elas ficam vazias (por segurança, chaves reais não vão para dentro da página). Me diga como quer configurá-las: eu explico onde colocar cada uma ao publicar.`
              : ''
          }\n\nPode conversar comigo sobre este projeto: eu e os especialistas já temos acesso ao código dele.`,
          timestamp: Date.now()
        }
      ]);
    };
    window.addEventListener('froc:open-imported-site', onOpenImportedSite);
    return () => window.removeEventListener('froc:open-imported-site', onOpenImportedSite);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [savedSites, currentUser?.id]);

  // Volta da instalação do GitHub App: comprova no servidor que a instalação é desta conta.
  useEffect(() => {
    if (!isAuthenticated) return;
    const params = new URLSearchParams(window.location.search);
    const installationId = Number(params.get('installation_id'));
    const code = params.get('code');
    if (!installationId || !code) return;
    const state = params.get('state') || undefined;
    const cleanUrl = () => {
      ['installation_id', 'code', 'state', 'setup_action'].forEach((key) => params.delete(key));
      const query = params.toString();
      window.history.replaceState(null, '', `${window.location.pathname}${query ? `?${query}` : ''}${window.location.hash}`);
    };
    cleanUrl();
    void apiClient<{ claim: { installationId: number; account: string | null } }>('/api/github/installations/claim', {
      method: 'POST',
      body: JSON.stringify({ installationId, code, ...(state ? { state } : {}) })
    })
      .then((result) => {
        setChatMessages((prev) => [...prev, {
          id: `ai-gh-${Date.now()}`,
          sender: 'ai',
          text: `GitHub conectado com segurança${result.claim.account ? ` (conta ${result.claim.account})` : ''}. A Froc.IA só grava em branches "froc/..." e a main só muda quando você aprovar o Pull Request.`,
          timestamp: Date.now()
        }]);
      })
      .catch((error) => {
        setErrorMsg(error instanceof Error ? error.message : 'Não foi possível confirmar a instalação do GitHub.');
      });
  }, [isAuthenticated]);

  const handleStartStudioWithPrompt = (prompt: string) => {
    setNavMode('studio');
    handleGenerateSite({
      prompt,
      category: 'Software / Tecnologia',
      colorPalette: 'Frosted Purple & Neon Pink',
      tone: 'Moderno',
      features: ['Design Responsivo', 'Seção Hero', 'Recursos', 'Contato']
    });
  };

  // Load user projects from backend API when authenticated
  useEffect(() => {
    if (!isAuthenticated) return;
    
    let cancelled = false;
    const fetchUserProjects = async () => {
      try {
        const res = await apiClient<{ projects: GeneratedSite[] }>('/api/projects');
        if (cancelled) return;
        const serverProjects = Array.isArray(res.projects) ? res.projects : [];
        // O servidor é a fonte da verdade dos projetos salvos. Só sobrevivem localmente os
        // projetos que existem apenas neste navegador (importados do GitHub e modelos).
        setSavedSites((current) => {
          const serverIds = new Set(serverProjects.map((p) => p.id));
          const localOnly = current.filter(
            (p) => (p.id.startsWith('local-') || p.id.startsWith('tmpl-')) && !serverIds.has(p.id)
          );
          const merged = [...serverProjects, ...localOnly];
          persistSitesList(merged);
          return merged;
        });
      } catch (e) {
        console.warn('Erro ao buscar projetos do servidor:', e);
        if (!cancelled) {
          setProjectsNotice('Não foi possível atualizar seus projetos do servidor. Mostrando a cópia salva neste aparelho.');
        }
      }
    };

    fetchUserProjects();
    return () => {
      cancelled = true;
    };
  }, [isAuthenticated, currentUser.id]);

  // Generate Site with froc.ia AI









 const handleGenerateSite = async (
  data: {
    prompt: string;
    category: string;
    colorPalette: string;
    tone: string;
    features: string[];
  },
  files: UploadedFile[] = []
) => {
  if (!isAuthenticated) {
    setIsAuthOpen(true);
    setErrorMsg(
      'É necessário fazer login para gerar projetos com a Froc.IA.'
    );
    return;
  }

  // Criação de site agora é no estúdio (motor Forja): escreve, compila, corrige e mostra
  // a prévia ao vivo. Os créditos são cobrados por construção e devolvidos se falhar.
  const extras = [
      data.category && data.category !== 'Software / Tecnologia' ? `Segmento: ${data.category}.` : '',
      data.tone ? `Tom: ${data.tone}.` : '',
      data.colorPalette ? `Cores: ${data.colorPalette}.` : '',
      data.features.length ? `Incluir: ${data.features.join(', ')}.` : '',
    ].filter(Boolean).join(' ');
  setForjaLaunch({ key: Date.now(), prompt: [data.prompt, extras].filter(Boolean).join('\n\n'), files });
};

  /**
   * Edições vão para o código-fonte (e entram no "Baixar projeto") quando o projeto veio do
   * GitHub e ainda não recebeu alterações feitas só na prévia por versões anteriores.
   */
  const editsViaSource = (site: GeneratedSite | null): boolean => {
    if (!site?.sourceUrl) return false;
    if (site.compiledFromSource || (site.sourceOverrides && Object.keys(site.sourceOverrides).length > 0)) return true;
    if (site.previewOnlyEdits) return false;
    return Math.abs((site.updatedAt || 0) - (site.createdAt || 0)) < 5000;
  };

  // Refine Site with froc.ia AI
  const handleDownloadImportedProject = async () => {
    const site = activeSite;
    if (!site?.sourceUrl) return;
    setErrorMsg(null);
    try {
      type ExportPart = {
        filename: string; part: number; totalParts: number; totalBytes: number; sha256: string;
        commitSha: string | null; partBase64: string; envVariables: string[]; fileCount: number;
      };
      const requestPart = (part: number, commitSha?: string) => apiClient<ExportPart>('/api/imports/github-site/export', {
        method: 'POST',
        body: JSON.stringify({
          url: site.sourceUrl,
          overrides: site.sourceOverrides || {},
          part,
          ...(commitSha ? { commitSha } : {})
        })
      });
      const decode = (base64: string) => Uint8Array.from(atob(base64), (char) => char.charCodeAt(0));
      // Projetos grandes vêm em partes (limite de resposta da Vercel); juntamos e conferimos o SHA-256.
      const first = await requestPart(0);
      const parts: Uint8Array[] = [decode(first.partBase64)];
      for (let part = 1; part < first.totalParts; part++) {
        const next = await requestPart(part, first.commitSha || undefined);
        if (next.sha256 !== first.sha256) throw new Error('O projeto mudou durante o download. Tente baixar de novo.');
        parts.push(decode(next.partBase64));
      }
      const assembled = new Uint8Array(new ArrayBuffer(first.totalBytes));
      let offset = 0;
      for (const chunk of parts) {
        assembled.set(chunk, offset);
        offset += chunk.length;
      }
      if (offset !== first.totalBytes) throw new Error('O download veio incompleto. Tente de novo.');
      const digest = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', assembled.buffer)))
        .map((value) => value.toString(16).padStart(2, '0')).join('');
      if (digest !== first.sha256) throw new Error('O arquivo baixado não confere. Tente de novo.');

      // Alterações feitas só na prévia (versões antigas do editor): vão junto como arquivo separado.
      let bytes: Uint8Array = assembled;
      let previewNote = '';
      // Inclui também projetos antigos editados antes desta versão (sem a marcação).
      if ((site.previewOnlyEdits || !editsViaSource(site)) && site.html) {
        const { unzipSync, zipSync, strToU8 } = await import('fflate');
        const entries = unzipSync(assembled);
        entries['froc-previa-editada.html'] = strToU8(site.html);
        bytes = zipSync(entries, { level: 6 });
        previewNote = '\n\nAtenção: parte das alterações deste projeto foi feita só na prévia. Ela está no arquivo froc-previa-editada.html dentro do ZIP; as próximas alterações já vão direto para o código.';
      }

      const blobUrl = URL.createObjectURL(new Blob([bytes as unknown as BlobPart], { type: 'application/zip' }));
      const link = document.createElement('a');
      link.href = blobUrl;
      link.download = first.filename;
      document.body.appendChild(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(blobUrl), 10_000);
      setChatMessages((prev) => [
        ...prev,
        {
          id: `ai-${Date.now()}`,
          sender: 'ai',
          text: `Baixei o projeto completo com as suas alterações (${first.fileCount} arquivos).${
            first.envVariables.length > 0
              ? `\n\nPara publicar (Vercel, Netlify ou outro), cadastre estas variáveis de ambiente com os seus valores: ${first.envVariables.join(', ')}. Elas estão listadas no arquivo .env.example do ZIP. Nunca me envie os valores no chat.`
              : '\n\nEste projeto não usa variáveis de ambiente: é só importar o ZIP no serviço de hospedagem.'
          }${previewNote}`,
          timestamp: Date.now()
        }
      ]);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Não foi possível baixar o projeto.');
    }
  };

  const handleEditImportedProject = async (instruction: string) => {
    const site = activeSite;
    if (!site?.sourceUrl) return;
    if (!isAuthenticated) {
      setIsAuthOpen(true);
      setErrorMsg('É necessário fazer login para alterar projetos com a Froc.IA.');
      return;
    }
    setIsRefining(true);
    setErrorMsg(null);
    setChatMessages((prev) => [...prev, { id: `usr-${Date.now()}`, sender: 'user', text: instruction, timestamp: Date.now() }]);
    try {
      const res = await apiClient<{
        site: {
          html: string | null;
          explanation: string;
          overrides: Record<string, string>;
          changedFiles: string[];
          reviewNotes?: string[];
          sourceDigest: string;
        };
      }>('/api/imports/github-site/edit', {
        method: 'POST',
        body: JSON.stringify({
          url: site.sourceUrl,
          instruction,
          overrides: site.sourceOverrides || {},
          idempotencyKey: `edit-${crypto.randomUUID()}`
        })
      });
      if (!res.site.html) throw new Error('A alteração não gerou uma prévia.');
      const digestHeader = (site.contextDigest || '').split('ARQUIVOS DO PROJETO:')[0];
      const updated: GeneratedSite = {
        ...site,
        html: res.site.html,
        sourceOverrides: res.site.overrides,
        contextDigest: `${digestHeader}${res.site.sourceDigest}`.slice(0, 36000),
        updatedAt: Date.now()
      };
      setActiveSite(updated);
      saveSitesToStorage(savedSites.map((s) => (s.id === updated.id ? updated : s)));
      await refreshProfile();
      setChatMessages((prev) => [
        ...prev,
        {
          id: `ai-${Date.now()}`,
          sender: 'ai',
          text: `${res.site.explanation}\n\nArquivos alterados: ${res.site.changedFiles.join(', ')}. A prévia já foi atualizada.${
            res.site.reviewNotes && res.site.reviewNotes.length > 0
              ? `\n\nA revisão de qualidade ainda aponta: ${res.site.reviewNotes.join('; ')}. Posso corrigir se você pedir.`
              : '\n\nRevisão de qualidade: aprovada.'
          }`,
          timestamp: Date.now(),
          isHtmlUpdate: true
        }
      ]);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Não foi possível alterar o projeto.');
      setChatMessages((prev) => [
        ...prev,
        {
          id: `ai-${Date.now()}`,
          sender: 'ai',
          text: `Não consegui aplicar essa alteração: ${err instanceof Error ? err.message : 'erro desconhecido'}. Nada foi alterado no projeto e nenhum crédito foi cobrado.`,
          timestamp: Date.now()
        }
      ]);
    } finally {
      setIsRefining(false);
    }
  };

  const handleRefineSite = async (instruction: string) => {
    if (!activeSite) return;

    if (!isAuthenticated) {
      setIsAuthOpen(true);
      setErrorMsg('É necessário fazer login para refinar projetos com a Froc.IA.');
      return;
    }

    if (activeSite.professionalBuildId) {
      setIsRefining(true);setErrorMsg(null);
      setChatMessages(prev=>[...prev,{id:`usr-${Date.now()}`,sender:'user',text:instruction,timestamp:Date.now()}]);
      try {
        const result=await apiClient<any>('/api/professional-factory/projects/'+encodeURIComponent(activeSite.id)+'/builds/'+encodeURIComponent(activeSite.professionalBuildId)+'/change',{method:'POST',body:JSON.stringify({instructions:instruction,idempotencyKey:crypto.randomUUID()})});
        const updated={...activeSite,professionalBuildId:result.build.id};setActiveSite(updated);saveSitesToStorage(savedSites.map(s=>s.id===updated.id?updated:s));setProfessionalBuildId(result.build.id);
        setChatMessages(prev=>[...prev,{id:`ai-${Date.now()}`,sender:'ai',timestamp:Date.now(),text:'Entendi. Estou aplicando a alteração no projeto: reescrevo só os arquivos afetados, reviso e testo de novo. Acompanhe no painel da construção; a prévia do editor atualiza quando o código novo ficar pronto.'}]);
      }
      catch(e:any){
        const message=e?.message||'Não foi possível solicitar a alteração.';
        setChatMessages(prev=>[...prev,{id:`ai-${Date.now()}`,sender:'ai',timestamp:Date.now(),text:/Aguarde|construção atual/i.test(message)?'A construção ainda está em andamento, então guardei seu pedido aqui no chat. Assim que ela terminar (ou se você cancelar no painel), peça de novo e eu aplico a alteração.':message}]);
      }
      finally{setIsRefining(false);}return;
    }

    setIsRefining(true);
    setErrorMsg(null);

    const userMsg: ChatMessage = {
      id: `usr-${Date.now()}`,
      sender: 'user',
      text: instruction,
      timestamp: Date.now()
    };
    setChatMessages(prev => [...prev, userMsg]);

    try {
      const result = await apiClient('/api/refine-site', {
        method: 'POST',
                body: JSON.stringify({
          currentHtml: activeSite.html,
          instructions: instruction,
          modelName: selectedModel
        })
      });

      const updatedSite: GeneratedSite = {
        ...activeSite,
        html: result.html || activeSite.html,
        // Projeto do GitHub alterado só na prévia: o download avisa e inclui a prévia editada.
        ...(activeSite.sourceUrl ? { previewOnlyEdits: true } : {}),
        updatedAt: Date.now()
      };

      if (activeSite.id && !activeSite.id.startsWith('local-')) {
        try {
          await apiClient(`/api/projects/${activeSite.id}`, {
            method: 'PUT',
            body: JSON.stringify({
              html: updatedSite.html,
              suggestedRefinements: result.suggestedRefinements || []
            })
          });
        } catch (syncErr) {
          console.warn('Erro ao sincronizar refinamento com servidor:', syncErr);
        }
      }

      setActiveSite(updatedSite);
      const updatedList = savedSites.map(s => s.id === updatedSite.id ? updatedSite : s);
      saveSitesToStorage(updatedList);

      await refreshProfile();

      const aiMsg: ChatMessage = {
        id: `ai-${Date.now()}`,
        sender: 'ai',
        text: result.explanation || 'Projeto atualizado com sucesso!',
        timestamp: Date.now(),
        isHtmlUpdate: true
      };
      setChatMessages(prev => [...prev, aiMsg]);
    } catch (err: any) {
      console.error(err);
      setErrorMsg(err.message || 'Erro ao refinar o projeto.');
    } finally {
      setIsRefining(false);
    }
  };




  






const buildActiveProjectContext = (site: GeneratedSite | null): string => {
  if (!site) return '';
  const strippedHtml = (site.html || '')
    .replace(/data:[a-z0-9.+-]+\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=]+/gi, 'data:[binário-omitido]')
    .replace(/<script[\s\S]*?<\/script>/gi, '<script>[omitido]</script>');
  return [
    `Título: ${site.title}`,
    site.type ? `Tipo: ${site.type}` : '',
    site.category ? `Categoria: ${site.category}` : '',
    site.description ? `Descrição: ${site.description}` : '',
    site.prompt ? `Pedido original: ${site.prompt.slice(0, 1500)}` : '',
    site.contextDigest ? `\n${site.contextDigest}` : '',
    site.contextDigest || (site.professionalBuildId && /Seu projeto está em construção/.test(site.html || ''))
      ? ''
      : `\nHTML da página (trecho):\n${strippedHtml.slice(0, 14000)}`
  ].filter(Boolean).join('\n').slice(0, 38000);
};

// Imagens e vídeos também entram no histórico do servidor, para a IA lembrar deles.
const logToConversation = async (content: string) => {
  try {
    let conversationId = currentConversationIdRef.current;
    if (!conversationId) {
      const created = await apiClient<{ conversation: Conversation }>('/api/conversations', {
        method: 'POST',
        body: JSON.stringify({ title: content.replace(/^\[[^\]]+\]\s*/, '').slice(0, 30) || 'Nova Conversa', mode: 'smart' }),
      });
      conversationId = created?.conversation?.id ?? null;
      if (!conversationId) return;
      updateCurrentConversationId(conversationId);
      setConversations((previous) => [created.conversation, ...previous]);
    }
    await apiClient(`/api/conversations/${conversationId}/messages`, {
      method: 'POST',
      body: JSON.stringify({ content: content.slice(0, 4000) }),
    });
  } catch (logError) {
    console.warn('Registro de mídia no histórico falhou:', logError);
  }
};

/** Marcador que a IA usa para acionar uma ação: [[FROC_ACTION:image|prompt]] */
const FROC_ACTION_PATTERN = /\[\[FROC_ACTION:(image|video|site)\|([\s\S]*?)\]\]/i;
const stripFrocActions = (value: string) =>
  value.replace(/\[\[FROC_ACTION:[\s\S]*?(?:\]\]|$)/gi, '').trim();

const handleGeneralChat = async (
  text: string,
  mode: ChatMode,
  files: UploadedFile[] = []
) => {
  const prompt = text.trim();

  if (!prompt) return;

  if (!isAuthenticated) {
    setIsAuthOpen(true);
    setErrorMsg(
      'É necessário fazer login para conversar com a Froc.IA.'
    );
    return;
  }

  if (profileError || !authUser) {
    setErrorMsg(
      'Operação bloqueada: Não foi possível carregar seu perfil e saldo do servidor. Tente novamente.'
    );
    return;
  }

  const apiMode =
    CHAT_MODE_TO_AI_MODE[mode];

  if (!apiMode) {
    setErrorMsg(
      `O modo ${mode} ainda não está homologado para produção.`
    );
    return;
  }

  activeRequestControllerRef.current?.abort();

  const requestController =
    new AbortController();

  activeRequestControllerRef.current =
    requestController;

  const userMessage: ChatMessage = {
    id: `user-${Date.now()}`,
    sender: 'user',
    text: prompt,
    timestamp: Date.now()
  };

  setChatMessages((current) => [
    ...current,
    userMessage
  ]);

  setIsGenerating(true);
  setErrorMsg(null);

  try {
    let activeConvId =
      currentConversationIdRef.current;

    if (!activeConvId) {
      const convRes = await apiClient<{
        conversation: Conversation;
      }>('/api/conversations', {
        method: 'POST',
        signal: requestController.signal,
        body: JSON.stringify({
          title:
            prompt.slice(0, 30) ||
            'Nova Conversa',
          mode: apiMode
        })
      });

      if (convRes?.conversation?.id) {
        activeConvId =
          convRes.conversation.id;

        updateCurrentConversationId(activeConvId);

        try {
          localStorage.setItem(
            `frocia_active_conv_${currentUser.id}`,
            activeConvId
          );
        } catch {
          // O histórico continuará salvo no servidor.
        }

        setConversations((previous) => [
          convRes.conversation,
          ...previous
        ]);
      } else {
        throw new Error(
          'Não foi possível registrar a conversa no servidor. Execução de IA interrompida.'
        );
      }
    }

    const knowledgeBaseIds =
      Array.from(
        new Set(
          files
            .filter(
              (file) =>
                file.source ===
                  'knowledge-base' &&
                typeof file.url ===
                  'string' &&
                file.url.length > 0
            )
            .map(
              (file) =>
                file.url as string
            )
        )
      );

    const directFiles = files.filter(
      (file) =>
        file.source !== 'knowledge-base'
    );

    const attachments =
      toAIAttachmentPayloads(
        directFiles
      );

    const stableExecutionKey =
      typeof crypto !== 'undefined' &&
      crypto.randomUUID
        ? crypto.randomUUID()
        : `exec-${Date.now()}-${Math.random()
            .toString(36)
            .substring(2)}`;

    const activeProjectContext = buildActiveProjectContext(activeSite);

     const requestBody = {
  prompt,
  mode: apiMode,
  conversationId: activeConvId,
  attachments,
  knowledgeBaseIds,
  idempotencyKey: stableExecutionKey,
  ...(selectedModel !== 'auto' ? { modelOverride: selectedModel } : {}),
  ...(activeProjectContext ? { activeProjectContext } : {}),
  // Projeto da fábrica: o servidor lê a construção real (etapa, arquivos, erros, variáveis).
  ...(activeSite?.professionalBuildId && activeSite.id && !activeSite.id.startsWith('local-')
    ? { activeBuild: { projectId: activeSite.id, buildId: activeSite.professionalBuildId } }
    : {})
};

    let result: AIExecutionResult;
    let streamedResponseMessageId: string | null = null;

    if (apiMode === 'research') {
      const started = await apiClient<
        | {
            strategy: 'background';
            job: ResearchJobView;
          }
        | {
            strategy: 'completed';
            provider: 'gemini';
            fallbackReason: string;
            result: AIExecutionResult;
          }
      >('/api/ai/research-jobs', {
        method: 'POST',
        signal: requestController.signal,
        body: JSON.stringify(requestBody)
      });

      if (started.strategy === 'completed') {
        result = started.result;
      } else {
        let job = started.job;
        const progressMessageId = `research-progress-${job.jobId}`;
        const startedAt = Date.now();
        activeResearchJobIdRef.current = job.jobId;
        localStorage.setItem(
          getPartitionedKey('frocia_active_research', currentUser.id),
          job.jobId
        );
        setChatMessages((current) =>
          upsertResearchProgress(current, progressMessageId, job)
        );

        while (!['completed', 'failed', 'cancelled', 'incomplete'].includes(job.status)) {
          if (Date.now() - startedAt > RESEARCH_MAX_WAIT_MS) {
            throw new Error(
              'A pesquisa continua no servidor, mas excedeu o tempo desta tela. Tente novamente em alguns minutos.'
            );
          }
          await waitForNextResearchPoll(requestController.signal);
          const refreshed = await apiClient<{ job: ResearchJobView }>(
            `/api/ai/research-jobs/${job.jobId}`,
            { signal: requestController.signal }
          );
          job = refreshed.job;
          setChatMessages((current) =>
            upsertResearchProgress(current, progressMessageId, job)
          );
        }

        activeResearchJobIdRef.current = null;
        localStorage.removeItem(
          getPartitionedKey('frocia_active_research', currentUser.id)
        );
        if (job.status !== 'completed' || !job.result) {
          const limitation = job.limitations?.[0];
          throw new Error(
            job.error?.message ||
              limitation ||
              (job.status === 'cancelled'
                ? 'Pesquisa cancelada pelo usuário.'
                : 'A pesquisa não reuniu evidência suficiente para uma resposta confiável.')
          );
        }
        result = job.result;
        setChatMessages((current) =>
          current.filter((message) => message.id !== progressMessageId)
        );
      }
    } else {
      const streamMessageId = `ai-stream-${Date.now()}`;
      streamedResponseMessageId = streamMessageId;
      let streamedText = '';
      let streamedCitations: ChatMessage['citations'] = [];
      let executionId = '';
      let consumedCredits = 0;
      let streamError: Error | null = null;
      let streamFinished = false;

      setChatMessages((current) => [
        ...current,
        {
          id: streamMessageId,
          sender: 'ai',
          text: '',
          timestamp: Date.now(),
        },
      ]);

      await streamApiEvents('/api/ai/chat', requestBody, {
        signal: requestController.signal,
        onEvent: ({ event, data }) => {
          const payload = data as any;
          if (event === 'start') executionId = payload?.executionId || '';
          if (event === 'status' && typeof payload?.text === 'string') setGenerationStatus(payload.text);
          if (event === 'github_research') setGenerationStatus('Lendo o repositório no GitHub…');
          if (event === 'site_audit') setGenerationStatus('Analisando o site…');
          if (event === 'social_search') setGenerationStatus('Pesquisando nas redes sociais…');
          if (event === 'verification' && payload?.status === 'started') setGenerationStatus('Conferindo a resposta antes de mostrar…');
          if (event === 'token' && typeof payload?.text === 'string') {
            setGenerationStatus(null);
            streamedText += payload.text;
            setChatMessages((current) =>
              current.map((message) =>
                message.id === streamMessageId
                  ? { ...message, text: stripFrocActions(streamedText) }
                  : message
              )
            );
          }
          if (event === 'citations' && Array.isArray(payload?.citations)) {
            streamedCitations = payload.citations;
            setChatMessages((current) =>
              current.map((message) =>
                message.id === streamMessageId
                  ? { ...message, citations: streamedCitations }
                  : message
              )
            );
          }
          if (event === 'completed') {
            streamFinished = true;
            consumedCredits = Number(payload?.consumedCredits || 0);
          }
          if (event === 'error' || event === 'cancelled') {
            streamError = new Error(
              payload?.message || 'A transmissão foi interrompida.'
            );
          }
        },
      });

      if (streamError) throw streamError;
      // Conexão cortada no meio: nunca mostra um texto incompleto como se fosse a resposta final.
      if (!streamFinished) {
        if (!streamedText.trim()) {
          throw new Error('A conexão caiu antes da resposta chegar. Tente enviar de novo.');
        }
        streamedText = `${streamedText.trimEnd()}\n\n_A conexão caiu e esta resposta pode estar incompleta. Peça "continue" para eu terminar._`;
      }

      result = {
        text: streamedText || 'A IA não retornou conteúdo.',
        modelUsed: '',
        executionId,
        consumedCredits,
        citations: streamedCitations,
      };
    }

    // A IA decidiu criar algo (imagem, vídeo ou site): executa de verdade.
    const actionMatch = FROC_ACTION_PATTERN.exec(result.text || '');
    const actionKind = actionMatch?.[1]?.toLowerCase();
    const actionPrompt = actionMatch?.[2]?.trim().slice(0, 2000) || '';
    const visibleText = stripFrocActions(result.text || '');
    const actionAnnouncement =
      actionKind === 'image' ? `Certo! Vou criar a imagem: ${actionPrompt}`
        : actionKind === 'video' ? `Certo! Vou criar o vídeo: ${actionPrompt}`
          : actionKind === 'site' ? `Certo! Vou criar o projeto: ${actionPrompt}`
            : '';
    const responseText =
      (actionMatch && actionPrompt ? (visibleText || actionAnnouncement) : visibleText) ||
      'A IA não retornou conteúdo.';
    if (actionMatch && actionPrompt) {
      const actionMode: ChatMode =
        actionKind === 'image' ? 'Imagem' : actionKind === 'video' ? 'Vídeo' : 'Criador de projetos';
      window.setTimeout(() => {
        void handleChatRequestRef.current?.(actionPrompt, actionMode, []);
      }, 400);
    }

    const aiMessage: ChatMessage = {
      id: `ai-${Date.now()}`,
      sender: 'ai',
      text: responseText,
      timestamp: Date.now(),
      citations: result.citations ?? []
    };

    setChatMessages((current) => {
      if (streamedResponseMessageId) {
        return current.map((message) =>
          message.id === streamedResponseMessageId
            ? { ...message, text: responseText, citations: result.citations ?? [] }
            : message
        );
      }
      return [...current, aiMessage];
    });

    await refreshProfile();
  } catch (error: any) {
    // Interrupção (pela voz, pelo botão ou por um novo pedido) não é erro:
    // some o balão vazio e nenhuma mensagem de falha aparece.
    const wasAborted =
      error?.code === 'request_aborted' ||
      error?.name === 'AbortError' ||
      requestController.signal.aborted ||
      /\babort/i.test(String(error?.message || ''));
    if (wasAborted) {
      setErrorMsg(null);
      setChatMessages((current) =>
        current.filter((message) => !(message.sender === 'ai' && message.id.startsWith('ai-stream-') && !message.text.trim()))
      );
      return;
    }

    const message =
      error instanceof Error
        ? error.message
        : 'Não foi possível concluir a solicitação.';

    setErrorMsg(message);

    setChatMessages((current) => [
      // O balão vazio da resposta que falhou não fica sobrando na conversa.
      ...current.filter((item) => !(item.sender === 'ai' && item.id.startsWith('ai-stream-') && !item.text.trim())),
      {
        id: `ai-error-${Date.now()}`,
        sender: 'ai',
        text:
          `Não foi possível concluir a solicitação: ${message}`,
        timestamp: Date.now()
      }
    ]);
  } finally {
    activeResearchJobIdRef.current = null;
    if (
      activeRequestControllerRef.current ===
      requestController
    ) {
      activeRequestControllerRef.current =
        null;

      setIsGenerating(false);
    }
  }
};












  /** Projeto novo começa em conversa nova: sem isto, as mensagens iam para a conversa anterior. */
  const leaveCurrentConversation = () => {
    if (activeRequestControllerRef.current) handleStopGeneration();
    updateCurrentConversationId(null);
    try {
      localStorage.removeItem(getPartitionedKey('frocia_active_conv', currentUser.id));
    } catch {
      // Sem armazenamento local a conversa já foi encerrada na memória.
    }
  };

  const handleSelectTemplate = (template: SiteTemplate) => {
    leaveCurrentConversation();




    const templateSite: GeneratedSite = {
      id: `tmpl-${template.id}-${Date.now()}`,
      title: template.title,
      description: template.description,
      prompt: template.prompt,
      category: template.category,
      colorPalette: template.colorPalette,
      tone: 'Profissional',
      html: template.sampleHtml,
      createdAt: Date.now(),
      updatedAt: Date.now()
    };

    setActiveSite(templateSite);
    const updated = [templateSite, ...savedSites.filter(s => s.id !== templateSite.id)];
    saveSitesToStorage(updated);

    setChatMessages([
      {
        id: `msg-${Date.now()}`,
        sender: 'ai',
        text: `Modelo "${template.title}" carregado! O que deseja personalizar?`,
        timestamp: Date.now()
      }
    ]);
  };

  const handleManualHtmlUpdate = (newHtml: string) => {
    if (!activeSite) return;
    if (activeSite.professionalBuildId) { setErrorMsg('Este projeto possui frontend e backend. Solicite a alteração no chat para revisar e testar o projeto completo.'); return; }
    const updatedSite = { ...activeSite, html: newHtml, updatedAt: Date.now() };
    setActiveSite(updatedSite);
    const updatedList = savedSites.map(s => s.id === updatedSite.id ? updatedSite : s);
    saveSitesToStorage(updatedList);
  };

  const handleNewSite = () => {
    leaveCurrentConversation();
    setActiveSite(null);
    setProfessionalBuildId(null);
    setChatMessages([]);
    setErrorMsg(null);
  };

  const persistSitesLocally = (sites: GeneratedSite[]) => {
    persistSitesList(sites);
  };

  const handleDeleteSite = async (siteId: string): Promise<boolean> => {
    if (deletingSiteIds.includes(siteId)) return false;
    setErrorMsg(null);
    setDeleteError(null);

    const removed = savedSites.find((site) => site.id === siteId);
    if (!removed) return false;

    // Remoção imediata na tela; volta atrás se o servidor recusar.
    setDeletingSiteIds((ids) => [...ids, siteId]);
    const remaining = savedSites.filter((site) => site.id !== siteId);
    setSavedSites(remaining);
    persistSitesLocally(remaining);
    if (activeSite?.id === siteId) {
      setActiveSite(null);
      setProfessionalBuildId(null);
    }

    // Projetos que só existem neste navegador (importados, modelos, locais) não estão no
    // servidor: excluir é remover da lista local. O servidor só é chamado para projetos salvos.
    const isLocalOnly = siteId.startsWith('local-') || siteId.startsWith('tmpl-');
    try {
      if (!isLocalOnly) {
        try {
          await apiClient(`/api/projects/${encodeURIComponent(siteId)}`, { method: 'DELETE' });
        } catch (deleteError) {
          // 404 = o projeto já não existe no servidor; a lista local deve acompanhar.
          if (!(deleteError instanceof ApiClientError && deleteError.status === 404)) throw deleteError;
        }
      }
      return true;
    } catch (error) {
      setSavedSites((current) => {
        if (current.some((site) => site.id === removed.id)) return current;
        const restored = [removed, ...current];
        persistSitesLocally(restored);
        return restored;
      });
      setDeleteError(
        `Não foi possível excluir "${removed.title || 'o projeto'}": ${
          error instanceof Error ? error.message : 'erro desconhecido'
        }. Ele foi mantido na lista.`
      );
      return false;
    } finally {
      setDeletingSiteIds((ids) => ids.filter((id) => id !== siteId));
    }
  };

  // Remove da lista apenas projetos que existem só neste aparelho (nunca chama o servidor).
  const handleClearLocalProjects = () => {
    const remaining = savedSites.filter((site) => !(site.id.startsWith('local-') || site.id.startsWith('tmpl-')));
    setSavedSites(remaining);
    persistSitesLocally(remaining);
    if (activeSite && !remaining.some((site) => site.id === activeSite.id)) {
      setActiveSite(null);
      setProfessionalBuildId(null);
    }
    setDeleteError(null);
  };

  const handleToggleFavorite = (siteId: string) => {
    const updatedList = savedSites.map(s => {
      if (s.id === siteId) {
        return { ...s, isFavorite: !s.isFavorite };
      }
      return s;
    });
    saveSitesToStorage(updatedList);
    if (activeSite?.id === siteId) {
      setActiveSite({ ...activeSite, isFavorite: !activeSite.isFavorite });
    }
  };


  const openSavedSite = (site: GeneratedSite) => {
    setActiveSite(site);
    if (site.professionalBuildId) {
      setProfessionalBuildId(site.professionalBuildId);
      setIsMobileSidebarOpen(false);
      return;
    }
    setActiveArtifact({
      id: site.id,
      title: site.title,
      type: 'site',
      content: site.html,
      htmlPreview: site.html
    });
    setIsArtifactOpen(true);
    setIsMobileSidebarOpen(false);
  };

  /* ------------------------------------------------------------------ */
  /* Central de Comandos do Site: tudo que a voz pode fazer nesta tela.   */
  /* ------------------------------------------------------------------ */
  useEffect(() => {
    setSiteCommandEnvironment({ isAdmin: Boolean(isAdmin), isAuthenticated: Boolean(isAuthenticated) });
  }, [isAdmin, isAuthenticated]);

  const NAV_LABELS: Record<AppNavigationMode, string> = {
    landing: 'a página inicial',
    studio: 'o início',
    dashboard: 'o seu painel',
    pricing: 'a página de preços e créditos',
    integrations: 'as integrações',
    admin: 'o painel administrativo',
  };
  const navigateTo = (mode: AppNavigationMode) => {
    setNavMode(mode);
    setIsMobileSidebarOpen(false);
    return { ok: true, message: `Abri ${NAV_LABELS[mode]}.` };
  };
  useSiteCommand('nav.studio', () => navigateTo('studio'));
  useSiteCommand('nav.dashboard', () => navigateTo('dashboard'));
  useSiteCommand('nav.pricing', () => navigateTo('pricing'));
  useSiteCommand('nav.integrations', () => navigateTo('integrations'));
  useSiteCommand('nav.admin', (_params, context) => (context.isAdmin
    ? navigateTo('admin')
    : { ok: false, message: 'Essa área é exclusiva do administrador.' }));

  const needLogin = () => {
    setIsAuthOpen(true);
    return { ok: false, message: 'Para isso você precisa entrar na sua conta. Abri a janela de login.' };
  };
  const quote = (text: string | undefined) => `"${(text || 'sem título').trim()}"`;

  useSiteCommand('chat.new', async () => {
    if (!isAuthenticated) return needLogin();
    setNavMode('studio');
    await handleNewChat();
    return { ok: true, message: 'Nova conversa criada.' };
  });

  const findConversation = (name: string | undefined): { conversation?: Conversation; error?: string } => {
    const result = resolveNamedItem<Conversation>(conversations, name, (conversation) => conversation.title || '');
    if (result.status === 'current') {
      const current = conversations.find((conversation) => conversation.id === currentConversationIdRef.current);
      return current ? { conversation: current } : { error: 'Não há nenhuma conversa aberta agora.' };
    }
    if (result.status === 'found') return { conversation: result.item };
    if (result.status === 'ambiguous') {
      return { error: `Encontrei mais de uma: ${result.options.map((option) => quote(option.title)).join(', ')}. Diga o nome completo.` };
    }
    return { error: name ? `Não encontrei a conversa ${quote(name)}.` : 'Não encontrei essa conversa.' };
  };

  useSiteCommand('chat.open', async ({ name }) => {
    if (!isAuthenticated) return needLogin();
    const found = findConversation(name);
    if (!found.conversation) return { ok: false, message: found.error! };
    setNavMode('studio');
    if (found.conversation.id !== currentConversationIdRef.current) {
      await handleSelectConversation(found.conversation.id);
    }
    return { ok: true, message: `Abri a conversa ${quote(found.conversation.title)}.` };
  });

  useSiteCommand('chat.delete', async ({ name }, { dryRun }) => {
    if (!isAuthenticated) return needLogin();
    const found = findConversation(name);
    if (!found.conversation) return { ok: false, message: found.error! };
    if (dryRun) return { ok: true, message: `excluir a conversa ${quote(found.conversation.title)}` };
    const ok = await handleDeleteConversation(found.conversation.id);
    return ok
      ? { ok: true, message: `Conversa ${quote(found.conversation.title)} excluída.` }
      : { ok: false, message: 'O servidor não confirmou a exclusão. A conversa foi mantida.' };
  });

  useSiteCommand('chat.deleteAll', async (_params, { dryRun }) => {
    if (!isAuthenticated) return needLogin();
    if (!conversations.length) return { ok: false, message: 'Você não tem conversas salvas.' };
    if (dryRun) return { ok: true, message: `excluir todas as ${conversations.length} conversas` };
    let removed = 0;
    for (const conversation of [...conversations]) {
      if (await handleDeleteConversation(conversation.id)) removed += 1;
    }
    return removed === conversations.length
      ? { ok: true, message: `Excluí ${removed} conversas.` }
      : { ok: false, message: `Excluí ${removed} de ${conversations.length} conversas; as demais foram mantidas.` };
  });

  useSiteCommand('chat.list', () => {
    if (!isAuthenticated) return needLogin();
    if (!conversations.length) return { ok: true, message: 'Você ainda não tem conversas salvas.' };
    const top = conversations.slice(0, 5).map((conversation, index) => `${index + 1}. ${conversation.title || 'Sem título'}`);
    return {
      ok: true,
      message: `Você tem ${conversations.length} conversa${conversations.length === 1 ? '' : 's'}. As mais recentes: ${top.join('; ')}.`,
    };
  });

  useSiteCommand('chat.stop', () => {
    if (!isGenerating && !activeRequestControllerRef.current) return { ok: true, message: 'Não há nenhuma resposta em andamento.' };
    handleStopGeneration();
    return { ok: true, message: 'Parei a resposta.' };
  });

  const sitesByRecency = () => [...savedSites].sort((first, second) => second.updatedAt - first.updatedAt);
  const findSite = (name: string | undefined): { site?: GeneratedSite; error?: string } => {
    const result = resolveNamedItem<GeneratedSite>(sitesByRecency(), name, (site) => site.title || '');
    if (result.status === 'current') return activeSite ? { site: activeSite } : { error: 'Não há nenhum projeto aberto agora.' };
    if (result.status === 'found') return { site: result.item };
    if (result.status === 'ambiguous') {
      return { error: `Encontrei mais de um: ${result.options.map((option) => quote(option.title)).join(', ')}. Diga o nome completo.` };
    }
    return { error: name ? `Não encontrei o projeto ${quote(name)}.` : 'Não encontrei esse projeto.' };
  };

  useSiteCommand('site.new', () => {
    handleNewSite();
    setNavMode('studio');
    return { ok: true, message: 'Pronto para um projeto novo. Diga o que quer criar.' };
  });

  useSiteCommand('site.open', ({ name }) => {
    const found = findSite(name);
    if (!found.site) return { ok: false, message: found.error! };
    setNavMode('studio');
    openSavedSite(found.site);
    return { ok: true, message: `Abri o projeto ${quote(found.site.title)}.` };
  });

  useSiteCommand('site.delete', async ({ name }, { dryRun }) => {
    const found = findSite(name);
    if (!found.site) return { ok: false, message: found.error! };
    if (dryRun) return { ok: true, message: `excluir o projeto ${quote(found.site.title)}` };
    const ok = await handleDeleteSite(found.site.id);
    return ok
      ? { ok: true, message: `Projeto ${quote(found.site.title)} excluído.` }
      : { ok: false, message: `Não consegui excluir ${quote(found.site.title)}; ele foi mantido.` };
  });

  useSiteCommand('site.clearLocal', (_params, { dryRun }) => {
    const local = savedSites.filter((site) => site.id.startsWith('local-') || site.id.startsWith('tmpl-'));
    if (!local.length) return { ok: false, message: 'Não há projetos só deste aparelho para limpar.' };
    if (dryRun) return { ok: true, message: `remover ${local.length} projeto${local.length === 1 ? '' : 's'} que só existem neste aparelho` };
    handleClearLocalProjects();
    return { ok: true, message: `Removi ${local.length} projeto${local.length === 1 ? '' : 's'} locais da lista.` };
  });

  const requireActiveSite = () => (activeSite ? null : { ok: false, message: 'Abra ou crie um projeto primeiro.' });

  useSiteCommand('site.favorite', () => {
    const missing = requireActiveSite();
    if (missing) return missing;
    handleToggleFavorite(activeSite!.id);
    return { ok: true, message: activeSite!.isFavorite ? 'Removi dos favoritos.' : 'Marquei como favorito.' };
  });

  useSiteCommand('site.export', () => {
    const missing = requireActiveSite();
    if (missing) return missing;
    if (activeSite!.professionalBuildId) setProfessionalBuildId(activeSite!.professionalBuildId);
    else setIsExportOpen(true);
    return { ok: true, message: 'Abri a exportação do projeto.' };
  });

  useSiteCommand('site.configure', () => {
    const missing = requireActiveSite();
    if (missing) return missing;
    setIsProjectConfigurationOpen(true);
    return { ok: true, message: 'Abri as configurações do projeto.' };
  });

  useSiteCommand('site.build', () => {
    const missing = requireActiveSite();
    if (missing) return missing;
    if (!activeSite!.professionalBuildId) return { ok: false, message: 'Este projeto ainda não tem construção profissional.' };
    setProfessionalBuildId(activeSite!.professionalBuildId);
    return { ok: true, message: 'Abri o painel de construção profissional.' };
  });

  useSiteCommand('site.refresh', () => {
    const missing = requireActiveSite();
    if (missing) return missing;
    refreshFrame();
    return { ok: true, message: 'Atualizei a prévia.' };
  });

  useSiteCommand('view.mode', ({ value }) => {
    const mode: ViewMode = value === 'code' || value === 'split' ? value : 'preview';
    setNavMode('studio');
    setViewMode(mode);
    setMobilePane(mode === 'code' ? 'code' : mode === 'preview' ? 'preview' : 'chat');
    const label = mode === 'code' ? 'o código' : mode === 'split' ? 'a visão lado a lado' : 'a prévia';
    return activeSite
      ? { ok: true, message: `Mostrando ${label}.` }
      : { ok: true, message: `Deixei ${label} selecionada; ela aparece quando um projeto estiver aberto.` };
  });

  useSiteCommand('view.device', ({ value }) => {
    const device: DeviceView = value === 'mobile' || value === 'tablet' ? value : 'desktop';
    setDeviceView(device);
    return { ok: true, message: `Prévia como ${device === 'mobile' ? 'celular' : device === 'tablet' ? 'tablet' : 'computador'}.` };
  });

  useSiteCommand('view.fullscreen', ({ value }) => {
    if (value === 'off') {
      setIsFullscreen(false);
      return { ok: true, message: 'Saí da tela cheia.' };
    }
    const missing = requireActiveSite();
    if (missing) return missing;
    setIsFullscreen(true);
    return { ok: true, message: 'Abri a prévia em tela cheia.' };
  });

  useSiteCommand('ui.theme', ({ value }) => {
    const root = document.documentElement;
    const light = value === 'light' ? true : value === 'dark' ? false : !root.classList.contains('froc-light-mode');
    root.classList.toggle('froc-light-mode', light);
    return { ok: true, message: light ? 'Tema claro ativado.' : 'Tema escuro ativado.' };
  });

  useSiteCommand('auth.login', () => {
    if (isAuthenticated) return { ok: true, message: 'Você já está conectado.' };
    setIsAuthOpen(true);
    return { ok: true, message: 'Abri a janela de login.' };
  });

  useSiteCommand('auth.logout', async (_params, { dryRun }) => {
    if (!isAuthenticated) return { ok: false, message: 'Você não está conectado.' };
    if (dryRun) return { ok: true, message: 'sair da sua conta' };
    await logout();
    return { ok: true, message: 'Você saiu da conta.' };
  });

  useSiteCommand('ui.reload', () => {
    window.setTimeout(() => window.location.reload(), 900);
    return { ok: true, message: 'Recarregando o site.' };
  });

  useSiteCommand('ui.close', () => {
    let closed = false;
    const close = (open: boolean, action: () => void) => { if (open) { action(); closed = true; } };
    close(isFullscreen, () => setIsFullscreen(false));
    close(isExportOpen, () => setIsExportOpen(false));
    close(isAuthOpen, () => setIsAuthOpen(false));
    close(mediaModal.isOpen, () => setMediaModal((current) => ({ ...current, isOpen: false })));
    close(costModal.isOpen, () => setCostModal((current) => ({ ...current, isOpen: false })));
    close(isArtifactOpen, () => setIsArtifactOpen(false));
    close(isProjectConfigurationOpen, () => setIsProjectConfigurationOpen(false));
    close(Boolean(professionalBuildId), () => setProfessionalBuildId(null));
    close(isMobileSidebarOpen, () => setIsMobileSidebarOpen(false));
    return { ok: closed, message: closed ? 'Fechei.' : '' };
  });
  // Janela de custo (imagem, vídeo, construção): também confirma por voz.
  const costModalRef = useRef(costModal);
  costModalRef.current = costModal;
  useEffect(() => {
    if (!costModal.isOpen) return;
    const credits = costModal.credits;
    return requestSiteConfirmation({
      key: `cost-${costModal.opType}-${Date.now()}`,
      hasWindow: true,
      summary: `${costModal.opType.toLowerCase()} por ${credits} créditos`,
      spoken: `Isso usa ${credits} créditos para ${costModal.opType.toLowerCase()}. Diga confirmar ou cancelar.`,
      onConfirm: () => {
        const current = costModalRef.current;
        if (!current.isOpen) return;
        current.onConfirm();
        setCostModal((previous) => ({ ...previous, isOpen: false }));
      },
      onCancel: () => setCostModal((previous) => ({ ...previous, isOpen: false })),
      confirmedMessage: 'Confirmado. Já estou fazendo.',
    });
  }, [costModal.isOpen, costModal.opType, costModal.credits]);

  // Acesso universal: qualquer botão, aba, opção ou campo visível, em qualquer tela.
  useSiteCommand('ui.click', ({ name }) => {
    if (!name) return { ok: false, message: 'Diga o nome do botão que devo apertar.' };
    const found = findClickTarget(name);
    if (found.options) {
      return { ok: false, message: `Encontrei mais de uma opção: ${found.options.map((option) => `"${option.slice(0, 40)}"`).join(', ')}. Diga o nome completo.` };
    }
    if (!found.match) {
      return { ok: false, message: `Não encontrei "${name}" nesta tela. Diga "o que tem nesta tela" para ouvir as opções.` };
    }
    const match = found.match;
    const label = match.label.slice(0, 60);
    if (match.dangerous) {
      requestSiteConfirmation({
        key: `click-${Date.now()}`,
        summary: `apertar "${label}"`,
        onConfirm: () => clickTarget(match),
        confirmedMessage: `Apertei "${label}".`,
      });
      return { ok: true, message: '', silent: true };
    }
    clickTarget(match);
    return { ok: true, message: `Apertei "${label}".` };
  });

  useSiteCommand('ui.type', ({ name, value }) => {
    if (!name) return { ok: false, message: 'Diga o que devo digitar.' };
    return typeIntoField(name, value);
  });

  useSiteCommand('ui.screen', () => {
    const actions = listVisibleActions(12);
    if (!actions.length) return { ok: true, message: 'Não encontrei botões nesta tela.' };
    return {
      ok: true,
      message: `Nesta tela posso apertar: ${actions.map((action) => `"${action}"`).join(', ')}.`,
      spoken: `Nesta tela tem: ${actions.slice(0, 8).join(', ')}. É só dizer clique em e o nome.`,
    };
  });

  // Usado pelo "fechar" quando nenhuma janela estava aberta: volta para o início.
  useSiteCommand('ui.back', () => {
    if (navMode === 'studio') return { ok: false, message: '' };
    setNavMode('studio');
    return { ok: true, message: 'Voltei para o início.' };
  });

  const refreshFrame = () => {
    if (activeSite) {
      setActiveSite({ ...activeSite });
    }
  };

  if (loading) {
    return (
      <div className="froc-app-background h-dvh w-full flex flex-col items-center justify-center bg-[#050505] text-white space-y-4">
        <Loader2 className="w-10 h-10 animate-spin text-purple-500" />
        <p className="text-sm font-medium text-white/70">Carregando Froc.IA...</p>
      </div>
    );
  }

  // Toda mensagem do chat (texto ou voz) passa por aqui; também é chamada pela própria IA
  // quando ela decide criar uma imagem, um vídeo ou um site no meio da conversa.
  const handleChatRequest = async (text: string, mode: ChatMode, files: UploadedFile[] = []) => {
  // Pedido de voz feito em outra tela: a resposta aparece no chat.
  setNavMode('studio');
  if (mode === 'Criador de projetos' || (!isMediaCreationRequest(text) && /^\s*(?:por favor[, ]*)?(?:(?:eu\s+)?quero(?:\s+que\s+voc[eê])?\s+)?(?:crie|criar|construa|fa[çc]a|monte|desenvolva)\b[\s\S]{0,180}\b(?:site|aplicativo|webapp|loja virtual|landing page)\b/i.test(text))) {
    await handleGenerateSite(
      {
        prompt: text,
        category: 'Software / Tecnologia',
        // No chat o pedido manda: cores e recursos padrão mudariam o que a pessoa descreveu.
        colorPalette: '',
        tone: 'Profissional',
        features: [],
      },
      files
    );
    return;
  }

  // Projeto importado do GitHub: a IA altera o código-fonte e o servidor recompila.
  if (
    editsViaSource(activeSite) &&
    mode !== 'Imagem' &&
    mode !== 'Vídeo' &&
    mode !== 'Pesquisa' &&
    files.length === 0 &&
    isProjectEditRequest(text)
  ) {
    await handleEditImportedProject(text.trim());
    return;
  }

  // Projeto aberto no editor: pedido de alteração no chat altera o projeto.
  if (
    activeSite &&
    !editsViaSource(activeSite) &&
    mode !== 'Imagem' &&
    mode !== 'Vídeo' &&
    mode !== 'Pesquisa' &&
    files.length === 0 &&
    isProjectEditRequest(text)
  ) {
    await handleRefineSite(text.trim());
    return;
  }

  if (mode === 'Imagem') {
    const prompt = text.trim();
    if (!prompt) return;

    if (!isAuthenticated || !authUser) {
      setIsAuthOpen(true);
      return;
    }

    let started = false;

    setCostModal({
      isOpen: true,
      opType: 'Geração de imagem',
      credits: 18,
      desc: 'Criar imagem diretamente na conversa da Froc.IA.',
      onConfirm: () => {
        if (started) return;
        started = true;

        const requestId =
          `image-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
        const assistantId = `ai-${requestId}`;

        setChatMessages((current) => [
          ...current,
          {
            id: `user-${requestId}`,
            sender: 'user',
            text: prompt,
            timestamp: Date.now(),
          },
          {
            id: assistantId,
            sender: 'ai',
            text: 'Gerando sua imagem...',
            timestamp: Date.now(),
            media: {
              type: 'image',
              prompt,
              status: 'processing',
            },
          },
        ]);

        setIsGenerating(true);

        void (async () => {
          try {
            await ensureConversationForMedia(prompt);
            const { MediaGenerationService } =
              await import('./services/mediaGenerationService');

            const image = await MediaGenerationService.generateImage({
              prompt,
              aspectRatio: pickImageAspectRatio(prompt),
            });

            setChatMessages((current) =>
              current.map((message) =>
                message.id === assistantId
                  ? {
                      ...message,
                      text: 'Imagem criada com sucesso.',
                      media: {
                        type: 'image',
                        prompt,
                        status: 'completed',
                        url: image.url,
                        creditsSpent: image.creditsSpent,
                      },
                    }
                  : message
              )
            );
            void logToConversation(`[Registro automático] Pedi uma imagem: "${prompt}". Resultado: imagem criada e mostrada na conversa.`);
          } catch (error) {
            const detail =
              error instanceof Error
                ? error.message
                : 'Erro desconhecido.';

            setChatMessages((current) =>
              current.map((message) =>
                message.id === assistantId
                  ? {
                      ...message,
                      text: `Não foi possível gerar a imagem: ${detail}`,
                      media: {
                        type: 'image',
                        prompt,
                        status: 'failed',
                      },
                    }
                  : message
              )
            );
            void logToConversation(`[Registro automático] Pedi uma imagem: "${prompt}". Resultado: falhou (${detail}). Os créditos foram devolvidos.`);
          } finally {
            setIsGenerating(false);
            void refreshProfile();
          }
        })();
      },
    });

    return;
  }

  if (mode === 'Vídeo') {
    const prompt = text.trim();
    if (!prompt) return;

    if (!isAuthenticated || !authUser) {
      setIsAuthOpen(true);
      return;
    }

    let started = false;

    setCostModal({
      isOpen: true,
      opType: 'Geração de vídeo',
      credits: 30,
      desc: 'Criar vídeo de 4 segundos na qualidade Lite.',
      onConfirm: () => {
        if (started) return;
        started = true;

        const requestId =
          `video-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
        const assistantId = `ai-${requestId}`;

        setChatMessages((current) => [
          ...current,
          {
            id: `user-${requestId}`,
            sender: 'user',
            text: prompt,
            timestamp: Date.now(),
          },
          {
            id: assistantId,
            sender: 'ai',
            text: 'Gerando seu vídeo...',
            timestamp: Date.now(),
            media: {
              type: 'video',
              prompt,
              status: 'processing',
              progress: 0,
            },
          },
        ]);

        setIsGenerating(true);

        void (async () => {
          try {
            await ensureConversationForMedia(prompt);
            const { MediaGenerationService } =
              await import('./services/mediaGenerationService');

            const job = await MediaGenerationService.startVideo({
              prompt,
              aspectRatio: '16:9',
              durationSeconds: 4,
              quality: 'lite',
            });

            const completed = await MediaGenerationService.waitForVideo(
              job.jobId,
              {
                onProgress: (updated) => {
                  setChatMessages((current) =>
                    current.map((message) =>
                      message.id === assistantId
                        ? {
                            ...message,
                            media: {
                              type: 'video',
                              prompt,
                              status: 'processing',
                              progress: updated.progress,
                            },
                          }
                        : message
                    )
                  );
                },
              }
            );

            setChatMessages((current) =>
              current.map((message) =>
                message.id === assistantId
                  ? {
                      ...message,
                      text: 'Vídeo criado com sucesso.',
                      media: {
                        type: 'video',
                        prompt,
                        status: 'completed',
                        progress: 100,
                        url: completed.videoUrl ?? undefined,
                        creditsSpent: completed.creditsReserved,
                      },
                    }
                  : message
              )
            );
            void logToConversation(`[Registro automático] Pedi um vídeo: "${prompt}". Resultado: vídeo criado e mostrado na conversa.`);
          } catch (error) {
            const detail =
              error instanceof Error
                ? error.message
                : 'Erro desconhecido.';

            setChatMessages((current) =>
              current.map((message) =>
                message.id === assistantId
                  ? {
                      ...message,
                      text: `Não foi possível concluir o vídeo: ${detail}`,
                      media: {
                        type: 'video',
                        prompt,
                        status: 'failed',
                      },
                    }
                  : message
              )
            );
            void logToConversation(`[Registro automático] Pedi um vídeo: "${prompt}". Resultado: falhou (${detail}).`);
          } finally {
            setIsGenerating(false);
            void refreshProfile();
          }
        })();
      },
    });

    return;
  }

  await handleGeneralChat(
    text,
    mode,
    files
  );
  };
  handleChatRequestRef.current = handleChatRequest;

  return (
    <div id="froc-app-root" className="froc-app-background h-dvh w-full flex flex-col bg-[#050505] text-white font-sans overflow-hidden antialiased">
      <SiteCommandToast />
      <CodeWorkspacePanel onCreditsChanged={() => { void refreshProfile(); }} />



    {/* Header */}
      <Header
        navMode={navMode}
        setNavMode={setNavMode}
        viewMode={viewMode}
        setViewMode={setViewMode}
        deviceView={deviceView}
        setDeviceView={setDeviceView}
        onNewSite={handleNewSite}
        onExport={() => activeSite?.professionalBuildId ? setProfessionalBuildId(activeSite.professionalBuildId) : setIsExportOpen(true)}
        onOpenFullscreen={() => setIsFullscreen(true)}
        selectedModel={selectedModel}
        setSelectedModel={setSelectedModel}
        hasActiveSite={!!activeSite}
        siteTitle={activeSite?.title}
        user={currentUser}
        onOpenAuth={() => setIsAuthOpen(true)}
        onLogout={logout}
        onToggleMobileMenu={() => setIsMobileSidebarOpen(prev => !prev)}
      />

      {!professionalBuildId && activeSite?.id && activeSite.professionalBuildId && !activeSite.id.startsWith('local-') && !['ready','cancelled'].includes(backgroundBuildStatus || '') && (
        <FactoryBuildRunner
          key={'runner-'+activeSite.professionalBuildId}
          projectId={activeSite.id}
          buildId={activeSite.professionalBuildId}
          previewDigest={activeSite.previewDigest}
          onBuild={(build)=>setBackgroundBuildStatus(build?.status||null)}
          onPreview={(html,digest)=>handleFactoryPreview(activeSite.id,html,digest)}
        />
      )}
      {professionalBuildId && activeSite?.id && (
        <ProfessionalBuildPanel key={professionalBuildId} projectId={activeSite.id} buildId={professionalBuildId} previewDigest={activeSite.previewDigest} dispatchNotice={factoryDispatchNotice} onPreview={(html,digest)=>handleFactoryPreview(activeSite.id,html,digest)} onClose={()=>setProfessionalBuildId(null)} onRebuilt={(id)=>{patchSite(activeSite.id,{professionalBuildId:id});setProfessionalBuildId(id);}} onReady={(url,title)=>{patchSite(activeSite.id,{title,productionUrl:url});void refreshProfile();}}/>
      )}
      {isProjectConfigurationOpen && activeSite?.id && (
        <ProjectConfigurationPanel key={activeSite.id} projectId={activeSite.id} title={activeSite.title} onClose={() => setIsProjectConfigurationOpen(false)} />
      )}
      {profileError && (
        <div className="bg-amber-500/10 border-b border-amber-500/30 px-4 py-2.5 flex items-center justify-between text-xs text-amber-200 z-40">
          <div className="flex items-center gap-2">
            <span className="font-bold text-amber-400">⚠️ Indisponibilidade:</span>
            <span>{profileError}</span>
          </div>
          <button
            onClick={() => refreshProfile()}
            className="px-3 py-1 bg-amber-500/20 hover:bg-amber-500/30 text-amber-300 font-bold rounded-lg border border-amber-500/30 transition-all shrink-0"
          >
            Tentar Novamente
          </button>
        </div>
      )}

      {isOffline && (
        <div role="status" className="shrink-0 bg-amber-500 px-4 py-2 text-center text-xs font-bold text-black">
          Você está sem internet. Algumas ações só funcionam quando a conexão voltar.
        </div>
      )}

      {/* Main Container View Switcher */}
      <div className="flex-1 flex overflow-hidden relative">
        

        {navMode === 'dashboard' && (
          <Dashboard
            savedSites={savedSites}
            onSelectSite={(site) => {
              if (site.forja) {
                setForjaLaunch({ key: Date.now(), projectId: site.id });
                return;
              }
              setActiveSite(site);
              setNavMode('studio');
              if(site.professionalBuildId)setProfessionalBuildId(site.professionalBuildId);
            }}
            onNewSite={() => {
              handleNewSite();
              setNavMode('studio');
            }}
            onDeleteSite={handleDeleteSite}
            deletingSiteIds={deletingSiteIds}
            notice={deleteError || projectsNotice}
            onDismissNotice={() => { setDeleteError(null); setProjectsNotice(null); }}
            onClearLocalProjects={handleClearLocalProjects}
            onToggleFavorite={handleToggleFavorite}
            user={currentUser}
            isAuthenticated={isAuthenticated}
            onRequireAuth={() => setIsAuthOpen(true)}
            onNavigateToPricing={() => setNavMode('pricing')}
            onRefreshProfile={refreshProfile}
            onLogout={logout}
          />
        )}

        <ErrorBoundary>
        <Suspense fallback={<div className="flex-1 flex items-center justify-center p-8"><Loader2 className="w-6 h-6 animate-spin text-purple-400" /></div>}>
          {navMode === 'pricing' && (
            <PricingPage
              user={currentUser}
              isAuthenticated={isAuthenticated}
              onRequireAuth={() => setIsAuthOpen(true)}
              onRefreshProfile={refreshProfile}
            />
          )}

          {navMode === 'integrations' && (
            <IntegrationsPage />
          )}

          {navMode === 'admin' && (
            isAdmin ? (
              <AdminPanel
                onGrantCreditsToUser={() => {}}
              />
            ) : (
              <div className="flex-1 flex flex-col items-center justify-center p-8 text-center space-y-4">
                <div className="p-4 rounded-full bg-rose-500/20 border border-rose-500/30 text-rose-400">
                  <ShieldAlert className="w-12 h-12" />
                </div>
                <h2 className="text-xl font-bold text-white">Acesso Restrito</h2>
                <p className="text-sm text-white/60 max-w-md">
                  Você precisa ter privilégios de administrador autenticado para visualizar o painel executivo.
                </p>
                <button
                  onClick={() => setNavMode('studio')}
                  className="px-6 py-2.5 rounded-full bg-white/10 hover:bg-white/20 text-white font-semibold text-xs transition-colors"
                >
                  Voltar para o início
                </button>
              </div>
            )
          )}
        </Suspense>
        </ErrorBoundary>

        {/* No celular o menu lateral abre em qualquer tela; no computador, só no estúdio. */}
        <div className={navMode === 'studio' ? 'contents' : 'contents lg:hidden'}>
          <Sidebar
            onGenerateSite={(...args) => {
              setNavMode('studio');
              return handleGenerateSite(...args);
            }}
            onRefineSite={handleRefineSite}
            onSelectTemplate={(template) => {
              setNavMode('studio');
              handleSelectTemplate(template);
            }}
            onLoadSavedSite={(site) => {
              setNavMode('studio');
              openSavedSite(site);
            }}
            onNewChat={() => {
              setNavMode('studio');
              handleNewChat();
              setIsMobileSidebarOpen(false);
            }}
            isGenerating={isGenerating}
            isRefining={isRefining}
            savedSites={savedSites}
            activeSite={activeSite}
            chatMessages={chatMessages}
            conversations={conversations}
            currentConversationId={currentConversationId}
            onSelectConversation={(conversationId) => {
              setNavMode('studio');
              return handleSelectConversation(conversationId);
            }}
            onDeleteConversation={handleDeleteConversation}
            conversationsLoading={conversationsLoading}
            conversationsError={conversationsError}
            onRetryConversations={fetchConversations}
            errorMsg={errorMsg}
            isOpenMobile={isMobileSidebarOpen}
            onCloseMobile={() => setIsMobileSidebarOpen(false)}
            onOpenMobile={() => setIsMobileSidebarOpen(true)}
            onNavigate={(mode) => {
              setNavMode(mode);
              setIsMobileSidebarOpen(false);
            }}
            isAdmin={isAdmin}
          />
        </div>

        {/* O estúdio fica montado (oculto) nas outras telas para a escuta de voz
            continuar ativa e a IA poder comandar o site inteiro de qualquer página. */}
        {(
          <div
            aria-hidden={navMode !== 'studio'}
            className={`${navMode === 'studio' ? 'flex' : 'hidden'} flex-1 flex-col lg:flex-row w-full h-full overflow-hidden relative`}
          >
            {activeSite && (
              <div role="tablist" aria-label="Painéis do estúdio" className="lg:hidden flex shrink-0 border-b border-white/10 bg-slate-900">
                {([['chat', 'Chat'], ['preview', 'Prévia'], ['code', 'Código']] as const).map(([pane, label]) => (
                  <button
                    key={pane}
                    role="tab"
                    aria-selected={mobilePane === pane}
                    onClick={() => {
                      setMobilePane(pane);
                      if (pane === 'preview') setViewMode('preview');
                      if (pane === 'code') setViewMode('code');
                    }}
                    className={`flex-1 min-h-11 text-sm font-bold transition-colors ${
                      mobilePane === pane ? 'text-white border-b-2 border-purple-500 bg-white/5' : 'text-white/60 border-b-2 border-transparent'
                    }`}
                  >
                    {label}
                  </button>
                ))}
              </div>
            )}

            {/* Central Conversation Hub */}
            <div className={`${!activeSite || mobilePane === 'chat' ? 'flex' : 'hidden'} lg:flex min-h-0 min-w-0 flex-1`}>
            <ChatCentral
              messages={chatMessages}
             


             onSendMessage={handleChatRequest}




              onStopGeneration={handleStopGeneration}
              isGenerating={isGenerating}
              generationStatus={generationStatus}
              selectedMode={selectedChatMode}
              setSelectedMode={setSelectedChatMode}
              user={currentUser}
              onOpenArtifact={(artifact) => {
                setActiveArtifact(artifact);
                setIsArtifactOpen(true);
              }}
              onOpenCostModal={(opType, credits, desc, onConfirmAction) => {
                setCostModal({
                  isOpen: true,
                  opType,
                  credits,
                  desc,
                  onConfirm: onConfirmAction
                });
              }}
            />
            </div>

            {/* Right Workspace Canvas / Preview Frame / Artifact Workspace */}
            {activeSite && (
              <main className={`${mobilePane === 'chat' ? 'hidden' : 'flex'} lg:flex flex-col w-full flex-1 lg:flex-none min-h-0 lg:w-[45%] xl:w-1/2 lg:h-full border-l border-white/10 overflow-hidden bg-slate-950`}>
                <div className="flex h-10 shrink-0 items-center justify-between gap-3 border-b border-white/10 bg-slate-900 px-3">
                  <span className="truncate text-xs font-bold text-white/80" title={activeSite.title}>{activeSite.title}</span>
                  {activeSite.sourceUrl && (
                    <button
                      type="button"
                      onClick={() => void handleDownloadImportedProject()}
                      className="flex min-h-9 shrink-0 items-center gap-1.5 rounded-lg bg-purple-600 px-3 py-1.5 text-xs font-bold text-white transition hover:bg-purple-500"
                      title="Baixar o projeto completo com as alterações (pronto para publicar)"
                    >
                      <span>Baixar projeto</span>
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => {
                      setActiveSite(null);
                      setProfessionalBuildId(null);
                    }}
                    className="flex shrink-0 items-center gap-1.5 rounded-lg bg-white/10 px-3 py-1.5 text-xs font-bold text-white transition hover:bg-red-500/80"
                    title="Fechar o editor (o projeto continua salvo em Meus projetos)"
                    aria-label="Fechar o editor"
                  >
                    <X className="h-4 w-4" />
                    <span>Fechar</span>
                  </button>
                </div>
                <div className="flex min-h-0 flex-1 overflow-hidden">
                {viewMode === 'preview' && (
                  <PreviewFrame
                    site={activeSite}
                    deviceView={deviceView}
                    isGenerating={isGenerating}
                    onOpenFullscreen={() => setIsFullscreen(true)}
                    onRefresh={refreshFrame}
                  />
                )}

                {viewMode === 'code' && (
                  <CodeViewer
                    site={activeSite}
                    onUpdateHtml={handleManualHtmlUpdate}
                  />
                )}

                {viewMode === 'split' && (
                  <div className="flex-1 flex w-full h-full overflow-hidden">
                    <div className="w-1/2 border-r border-slate-800">
                      <PreviewFrame
                        site={activeSite}
                        deviceView={deviceView}
                        isGenerating={isGenerating}
                        onOpenFullscreen={() => setIsFullscreen(true)}
                        onRefresh={refreshFrame}
                      />
                    </div>
                    <div className="w-1/2">
                      <CodeViewer
                        site={activeSite}
                        onUpdateHtml={handleManualHtmlUpdate}
                      />
                    </div>
                  </div>
                )}
                </div>
              </main>
            )}

            {/* Artifact Workspace Overlay Canvas */}
            <ArtifactCanvasPanel
              isOpen={isArtifactOpen}
              onClose={() => setIsArtifactOpen(false)}
              artifact={activeArtifact}
              onUpdateArtifact={(updated) => {
                setActiveArtifact(updated);
                if (activeSite) {
                  handleManualHtmlUpdate(updated.content);
                }
              }}
              onRequestPartialEdit={(selectedText, instruction) => {
                handleRefineSite(`No trecho: "${selectedText}", altere: ${instruction}`);
              }}
            />
          </div>
        )}
      </div>

      <ErrorBoundary>
      <Suspense fallback={null}>
  {/* Image and Video Generation Modal */}
  {mediaModal.isOpen && (
    <MediaGenerationModal
      isOpen={mediaModal.isOpen}
      mode={mediaModal.mode}
      initialPrompt={mediaModal.initialPrompt}
      onClose={() =>
        setMediaModal((current) => ({
          ...current,
          isOpen: false,
        }))
      }
      onCreditsChanged={() => {
        void refreshProfile();
      }}
    />
  )}

  {/* Cost Confirmation Modal */}
  {costModal.isOpen && (
          <CostEstimationModal
            isOpen={costModal.isOpen}
            onClose={() => setCostModal({ ...costModal, isOpen: false })}
            onConfirm={() => {
              costModal.onConfirm();
              setCostModal({ ...costModal, isOpen: false });
            }}
            operationType={costModal.opType}
            estimatedCredits={costModal.credits}
            maxCreditLimit={costModal.credits + 5}
            userBalance={currentUser.creditsRemaining}
            description={costModal.desc}
          />
        )}

        {/* Export Modal */}
        {isExportOpen && (
          <ExportModal
            site={activeSite}
            isOpen={isExportOpen}
            onClose={() => setIsExportOpen(false)}
          />
        )}

        {/* Auth Modal */}
        {isAuthOpen && (
          <AuthModal
            isOpen={isAuthOpen}
            onClose={() => setIsAuthOpen(false)}
          />
        )}
      </Suspense>
      </ErrorBoundary>

      {/* Criador de sites (Froc.IA Studio) em tela cheia */}
      {forjaLaunch && (
        <Suspense fallback={<div className="fixed inset-0 z-[60] flex items-center justify-center bg-[#0B0F17]"><Loader2 className="w-6 h-6 animate-spin text-blue-500" /></div>}>
          <ForjaStudio
            key={forjaLaunch.key}
            initialPrompt={forjaLaunch.prompt}
            initialFiles={forjaLaunch.files}
            openProjectId={forjaLaunch.projectId}
            onClose={() => setForjaLaunch(null)}
            onProjectSaved={({ id, name, standaloneHtml, productionUrl }) => {
              setSavedSites((current) => {
                const now = Date.now();
                const existing = current.find((s) => s.id === id);
                const updated: GeneratedSite = existing
                  ? { ...existing, title: name, html: standaloneHtml || existing.html, forja: true, updatedAt: now, ...(productionUrl ? { productionUrl } : {}) }
                  : { id, title: name, description: '', prompt: '', category: 'Site', colorPalette: '', tone: 'Profissional', html: standaloneHtml, forja: true, createdAt: now, updatedAt: now };
                return [updated, ...current.filter((s) => s.id !== id)];
              });
            }}
          />
        </Suspense>
      )}

      {/* Fullscreen Preview Modal */}
      {isFullscreen && activeSite && (
        <div className="fixed inset-0 z-50 bg-slate-950 flex flex-col animate-in fade-in duration-200">
          <div className="h-12 bg-slate-900 border-b border-slate-800 px-4 flex items-center justify-between shrink-0">
            <div className="flex items-center gap-2">
              <span className="w-2.5 h-2.5 rounded-full bg-emerald-400 animate-pulse"></span>
              <span className="text-sm font-bold text-white">{activeSite.title}</span>
              <span className="text-xs text-slate-400 hidden sm:inline">(Modo Tela Cheia)</span>
            </div>
            <button
              onClick={() => setIsFullscreen(false)}
              className="p-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 flex items-center gap-1 text-xs font-bold transition-colors"
            >
              <X className="w-4 h-4" />
              <span>Sair da Tela Cheia</span>
            </button>
          </div>
          <SandboxedSiteFrame
            site={activeSite}
            title="Prévia segura em tela cheia"
            className="w-full flex-1 border-none bg-white"
          />
        </div>
      )}
    </div>
  );
}
