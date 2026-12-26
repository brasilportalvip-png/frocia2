import { plainSupportedText } from '../services/citationText';
import React, {
  useEffect,
  useLayoutEffect,
  useRef,
  useState
} from 'react';
import { createPortal } from 'react-dom';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { getProgressiveSpeechOpening, normalizeTextForSpeech, splitTextForProgressiveSpeech } from '../services/voicePreferenceService';
import { classifyFrocVoiceTranscript, hasFrocWakePhrase, isAndroidChromeVoiceClient } from '../services/voiceCommandService';
import { executeSiteCommandText, onSiteCommandOutcome, useSiteCommand, type SiteCommandOutcome } from '../services/siteCommandBus';
import { decideBargeIn, isSilenceCommand, meaningfulWordCount } from '../services/voiceBargeIn';
import { isMediaCreationRequest, routeFrocRequest, splitFrocClauses } from '../../shared/frocIntentRouter';
import {
  createNeuralSpeechAudio,
  streamNeuralSpeechAudio
} from '../services/neuralSpeechService';
import {
  startFrocLiveTranscription,
  type FrocLiveSession
} from '../services/frocLiveTranscription';
import {
  ChevronDown,
  Code2,
  Eye,
  FileCode2,
  Globe,
  Image as ImageIcon,
  Layout,
  Paperclip,
  Plus,
  RefreshCw,
  Search,
  Send,
  Sparkles,
  Square,
  Video,
  X,
  Zap
} from 'lucide-react';
import {
  ArtifactData,
  ChatMessage,
  ChatMode,
  KnowledgeBase,
  ZipProjectAnalysis,
  UploadedFile,
  UserProfile
} from '../types';
import {
  AttachmentMenu,
  AttachmentOptionId
} from './AttachmentMenu';
import { MascotWidget } from './MascotWidget';
import { CameraScannerModal } from './CameraScannerModal';
import { CodeSnippetModal } from './CodeSnippetModal';
import { MessageZipButton } from './MessageZipButton';
import { isProjectCreationRequest } from '../services/projectCreationIntent';
import { extractGithubCodeRequest, extractGithubImportRequest } from '../services/githubImportIntent';
import { openCodeWorkspace } from './CodeWorkspacePanel';
import { isAuditConversationMessage } from '../../shared/externalAuditIntent';
import { UrlImporterModal } from './UrlImporterModal';
import { VoiceRecorderModal } from './VoiceRecorderModal';
import { ZipInspectorModal } from './ZipInspectorModal';
import { KnowledgeBaseModal } from './KnowledgeBaseModal';
import {
  AttachmentValidationError,
  MAX_DIRECT_ATTACHMENTS,
  MAX_DIRECT_PAYLOAD_BYTES,
  createDataUrlAttachment,
  createTextAttachment,
  prepareNativeFiles
} from '../services/attachmentService';

interface ChatCentralProps {
  messages: ChatMessage[];
  onSendMessage: (
    text: string,
    mode: ChatMode,
    files: UploadedFile[]
  ) => Promise<void>;
  onStopGeneration: () => void;
  isGenerating: boolean;
  /** O que a Froc está fazendo agora (pesquisando, conferindo...). */
  generationStatus?: string | null;
  selectedMode: ChatMode;
  setSelectedMode: (mode: ChatMode) => void;
  user: UserProfile;
  onOpenArtifact: (artifact: ArtifactData) => void;
  onOpenCostModal: (
    opType: string,
    credits: number,
    desc: string,
    onConfirmAction: () => void
  ) => void;
}

type VoicePhase = 'idle' | 'listening' | 'awake' | 'thinking' | 'speaking' | 'error';

const VOICE_PHASE_LABELS: Record<VoicePhase, string> = {
  idle: 'Voz desativada',
  listening: 'Ouvindo sua próxima pergunta',
  awake: 'Estou ouvindo seu pedido',
  thinking: 'Pensando na resposta',
  speaking: 'Conversando com você',
  error: 'Verifique o microfone',
};

interface ModeDefinition {
  name: ChatMode;
  description: string;
  icon: React.ComponentType<{ className?: string }>;
  laboratory?: boolean;
}

const CHAT_MODES: ModeDefinition[] = [
  {
    name: 'Rápido',
    description: 'Respostas diretas e rápidas',
    icon: Zap
  },
  {
    name: 'Inteligente',
    description: 'Equilíbrio entre velocidade e raciocínio',
    icon: Sparkles
  },
  {
    name: 'Profundo',
    description: 'Análises detalhadas e complexas',
    icon: Search
  },
  {
    name: 'Programação',
    description: 'Código, sistemas e desenvolvimento',
    icon: Code2
  },
  {
    name: 'Pesquisa',
    description: 'Pesquisa e organização de informações',
    icon: Globe
  },
  {
    name: 'Criador de projetos',
    description: 'Sites, aplicativos e sistemas completos',
    icon: Layout
  },
  {
    name: 'Imagem',
    description: 'Criação e edição visual',
    icon: ImageIcon,
    laboratory: true
  },
  {
    name: 'Vídeo',
    description: 'Criação e produção audiovisual',
    icon: Video,
    laboratory: true
  }
];

const SUGGESTIONS: Array<{
  label: string;
  prompt: string;
  mode: ChatMode;
  icon: React.ComponentType<{ className?: string }>;
}> = [
  {
    label: 'Criar um site',
    prompt:
      'Crie um site moderno, responsivo e profissional para minha empresa.',
    mode: 'Criador de projetos',
    icon: Layout
  },
  {
    label: 'Desenvolver um aplicativo',
    prompt:
      'Planeje e desenvolva a estrutura completa de um aplicativo moderno.',
    mode: 'Criador de projetos',
    icon: Code2
  },
  {
    label: 'Analisar código',
    prompt:
      'Analise meu código, encontre problemas e apresente as correções necessárias.',
    mode: 'Programação',
    icon: FileCode2
  },
  {
    label: 'Fazer uma pesquisa',
    prompt:
      'Pesquise este assunto e apresente uma análise organizada e fundamentada.',
    mode: 'Pesquisa',
    icon: Globe
  },
  {
    label: 'Criar uma imagem',
    prompt:
      'Crie uma imagem de ',
    mode: 'Imagem',
    icon: ImageIcon
  },
  {
    label: 'Criar um vídeo',
    prompt:
      'Crie um vídeo de ',
    mode: 'Vídeo',
    icon: Video
  }
];

export const ChatCentral: React.FC<
  ChatCentralProps
> = ({
  messages,
  onSendMessage,
  onStopGeneration,
  isGenerating,
  generationStatus,
  selectedMode,
  setSelectedMode,
  user,
  onOpenArtifact
}) => {
  const [inputText, setInputText] = useState('');
  const messageInputRef = useRef<HTMLTextAreaElement>(null);

  // A caixa cresce com o texto; a rolagem só aparece ao passar da altura máxima.
  useLayoutEffect(() => {
    const input = messageInputRef.current;
    if (!input) return;
    const fit = () => {
      input.style.height = 'auto';
      input.style.height = `${input.scrollHeight}px`;
    };
    fit();
    // Girar o celular ou redimensionar a janela muda a quebra de linha do texto.
    window.addEventListener('resize', fit);
    return () => window.removeEventListener('resize', fit);
  }, [inputText]);
  const [attachedFiles, setAttachedFiles] =
    useState<UploadedFile[]>([]);
  const [isAttachmentMenuOpen, setIsAttachmentMenuOpen] =
    useState(false);
  const [attachmentError, setAttachmentError] =
    useState<string | null>(null);
  const [isPreparingAttachment, setIsPreparingAttachment] =
    useState(false);
  const [isCameraOpen, setIsCameraOpen] = useState(false);
  const [isVoiceOpen, setIsVoiceOpen] = useState(false);
  const [isCodeOpen, setIsCodeOpen] = useState(false);
  const [urlImporterType, setUrlImporterType] = useState<
    'url' | 'github' | null
  >(null);
  const [urlImporterInitialUrl, setUrlImporterInitialUrl] = useState('');
  const [zipForInspection, setZipForInspection] =
    useState<UploadedFile | null>(null);
  const [isKnowledgeBaseOpen, setIsKnowledgeBaseOpen] =
    useState(false);
  const [isModeMenuOpen, setIsModeMenuOpen] =
    useState(false);
  const [copiedId, setCopiedId] =
    useState<string | null>(null);
  const [speakingMsgId, setSpeakingMsgId] =
    useState<string | null>(null);
  const speakingMsgIdRef = useRef<string | null>(null);
  const [voiceEnabled, setVoiceEnabled] = useState(false);
  const [voicePhase, setVoicePhase] = useState<VoicePhase>('idle');
  const [voiceCommandToSend, setVoiceCommandToSend] = useState<string | null>(null);
  const recognitionRef = useRef<any>(null);
  const voiceEnabledRef = useRef(false);
  const voiceArmedRef = useRef(false);
  const isGeneratingRef = useRef(isGenerating);
  const voiceAwaitingResponseRef = useRef(false);
  const lastSpokenMessageRef = useRef<string | null>(null);
  const responsePreviousAiIdRef = useRef<string | null>(null);
  const progressiveSpeechRef = useRef<{
    messageId: string;
    spokenText: string;
  } | null>(null);
  const queuedSpeechRef = useRef<{
    messageId: string;
    text: string;
  } | null>(null);
  // Prepara o próximo trecho neural enquanto a abertura ainda está tocando.
  // O modelo e a voz continuam sendo os configurados no servidor.
  const prefetchedSpeechRef = useRef<{
    messageId: string;
    text: string;
    chunks: string[];
    pending: Map<number, {
      promise: ReturnType<typeof createNeuralSpeechAudio>;
      controller: AbortController;
    }>;
  } | null>(null);
  const restartVoiceTimerRef = useRef<number | null>(null);
  const speechSessionRef = useRef(0);
  const mobileVoiceModeRef = useRef(false);
  const neuralAudioRef = useRef<HTMLAudioElement | null>(null);
  const neuralAudioUrlRef = useRef<string | null>(null);
  const neuralSpeechControllersRef = useRef<Set<AbortController>>(new Set());
  const liveSessionRef = useRef<FrocLiveSession | null>(null);
  const liveConnectingRef = useRef(false);
  const liveAttemptRef = useRef(0);
  // Interrupção em tempo real: o que a Froc está dizendo (para filtrar o próprio eco).
  const currentSpeechTextRef = useRef('');
  const lastSpeechEndedAtRef = useRef(0);
  // A transcrição chega em pedaços ("Ok Froc," + "obrigado."): junta antes de enviar.
  const pendingVoiceCommandRef = useRef<{ text: string; timer: number | null }>({ text: '', timer: null });
  const voiceCommandSentAtRef = useRef(0);
  const latestAiRef = useRef<{ id: string; text: string } | null>(null);
  const [ratedMessages, setRatedMessages] = useState<Record<string, 'up' | 'down'>>({});

  const handleRate = (messageId: string, rating: 'up' | 'down') => {
    setRatedMessages((prev) => ({
      ...prev,
      [messageId]: prev[messageId] === rating ? (undefined as any) : rating,
    }));
  };

  const messagesEndRef = useRef<HTMLDivElement>(null);
  const chatScrollRef = useRef<HTMLDivElement>(null);
  const modeMenuRef = useRef<HTMLDivElement>(null);

  const stopVoiceRecognition = () => {
    if (restartVoiceTimerRef.current) {
      window.clearTimeout(restartVoiceTimerRef.current);
      restartVoiceTimerRef.current = null;
    }
    const recognition = recognitionRef.current;
    recognitionRef.current = null;
    try { recognition?.stop(); } catch { /* sessão já encerrada */ }
  };

  const stopNeuralAudio = () => {
    for (const controller of neuralSpeechControllersRef.current) {
      controller.abort();
    }
    neuralSpeechControllersRef.current.clear();
    neuralAudioRef.current?.pause();
    neuralAudioRef.current = null;
    if (neuralAudioUrlRef.current) {
      URL.revokeObjectURL(neuralAudioUrlRef.current);
      neuralAudioUrlRef.current = null;
    }
  };

  const disposePrefetchedSpeech = () => {
    const prepared = prefetchedSpeechRef.current;
    prefetchedSpeechRef.current = null;
    if (!prepared) return;
    for (const { promise, controller } of prepared.pending.values()) {
      controller.abort();
      // Uma resposta já pronta possui um object URL que precisa ser liberado.
      void promise.then(({ audio, objectUrl }) => {
        audio.pause();
        URL.revokeObjectURL(objectUrl);
      }).catch(() => undefined);
    }
  };

  const prefetchQueuedSpeech = (messageId: string, text: string) => {
    disposePrefetchedSpeech();
    // Primeiro segmento relativamente curto para reduzir tempo de síntese.
    // Os demais são maiores e serão preparados durante a reprodução.
    const chunks = splitTextForProgressiveSpeech(text, 220, 420);
    const pending = new Map<number, {
      promise: ReturnType<typeof createNeuralSpeechAudio>;
      controller: AbortController;
    }>();
    for (let index = 0; index < Math.min(2, chunks.length); index += 1) {
      const controller = new AbortController();
      const promise = createNeuralSpeechAudio(chunks[index], controller.signal);
      // A primeira chamada pode falhar antes de ser consumida: evite unhandled rejection.
      void promise.catch(() => undefined);
      pending.set(index, { promise, controller });
    }
    prefetchedSpeechRef.current = { messageId, text, chunks, pending };
  };

  const disableVoiceConversation = () => {
    if (pendingVoiceCommandRef.current.timer !== null) window.clearTimeout(pendingVoiceCommandRef.current.timer);
    pendingVoiceCommandRef.current = { text: '', timer: null };
    disposePrefetchedSpeech();
    liveAttemptRef.current += 1;
    liveConnectingRef.current = false;
    liveSessionRef.current?.stop();
    liveSessionRef.current = null;

    speechSessionRef.current += 1;
    voiceEnabledRef.current = false;
    voiceArmedRef.current = false;
    voiceAwaitingResponseRef.current = false;
    responsePreviousAiIdRef.current = null;
    progressiveSpeechRef.current = null;
    queuedSpeechRef.current = null;
    setVoiceEnabled(false);
    setVoicePhase('idle');
    stopVoiceRecognition();
    stopNeuralAudio();
    if ('speechSynthesis' in window) window.speechSynthesis.cancel();
    speakingMsgIdRef.current = null;
    setSpeakingMsgId(null);
  };

  /** No celular com reconhecimento do navegador o microfone disputa o áudio; ali segue meio-duplex. */
  const canListenWhileBusy = () =>
    liveSessionRef.current !== null || liveConnectingRef.current || !mobileVoiceModeRef.current;

  const isFrocBusy = () =>
    speakingMsgIdRef.current !== null ||
    isGeneratingRef.current ||
    voiceAwaitingResponseRef.current ||
    queuedSpeechRef.current !== null;

  /** Para a fala e a resposta em andamento na hora em que a pessoa fala por cima. */
  const interruptFroc = () => {
    speechSessionRef.current += 1;
    disposePrefetchedSpeech();
    queuedSpeechRef.current = null;
    progressiveSpeechRef.current = null;
    stopNeuralAudio();
    if ('speechSynthesis' in window) window.speechSynthesis.cancel();
    speakingMsgIdRef.current = null;
    setSpeakingMsgId(null);
    currentSpeechTextRef.current = '';
    // A resposta interrompida não volta a ser lida depois.
    if (latestAiRef.current) lastSpokenMessageRef.current = latestAiRef.current.id;
    if (isGeneratingRef.current) {
      try { onStopGeneration(); } catch { /* a geração pode já ter terminado */ }
    }
    voiceAwaitingResponseRef.current = false;
    setVoicePhase('listening');
  };

  const speechReference = () =>
    [currentSpeechTextRef.current, queuedSpeechRef.current?.text || '', latestAiRef.current?.text.slice(0, 4000) || '']
      .join(' ');

  /**
   * Toda fala ouvida passa por aqui (Gemini Live ou reconhecimento do navegador).
   * Enquanto a Froc pensa/fala, decide se é eco, "para" ou um novo pedido.
   */
  const VOICE_COMMAND_SETTLE_MS = 900;

  const flushVoiceCommand = () => {
    const pending = pendingVoiceCommandRef.current;
    if (pending.timer !== null) window.clearTimeout(pending.timer);
    pending.timer = null;
    const command = pending.text.replace(/\s+/g, ' ').trim();
    pending.text = '';
    if (!command || !voiceEnabledRef.current) return;
    voiceAwaitingResponseRef.current = true;
    voiceCommandSentAtRef.current = Date.now();
    setVoicePhase('thinking');
    setInputText(command);
    setVoiceCommandToSend(command);
  };

  const scheduleVoiceFlush = () => {
    const pending = pendingVoiceCommandRef.current;
    if (pending.timer !== null) window.clearTimeout(pending.timer);
    pending.timer = window.setTimeout(flushVoiceCommand, VOICE_COMMAND_SETTLE_MS);
  };

  /**
   * Toda fala ouvida passa por aqui (Gemini Live ou reconhecimento do navegador).
   * Enquanto a Froc pensa/fala, decide se é eco, "para" ou um novo pedido.
   */
  const handleHeardSpeech = (text: string, isFinal: boolean): 'command' | 'other' => {
    if (!voiceEnabledRef.current) return 'other';
    const pending = pendingVoiceCommandRef.current;

    // Ainda montando a frase: qualquer fala nova só estende a espera.
    if (pending.text) {
      if (!isFinal) {
        setInputText(`${pending.text} ${text}`.trim());
        scheduleVoiceFlush();
        return 'other';
      }
      const intent = classifyFrocVoiceTranscript(text, true, true);
      if (intent.type === 'command') pending.text = `${pending.text} ${intent.command}`;
      setInputText(pending.text);
      scheduleVoiceFlush();
      return 'other';
    }

    // O fim da própria fala ainda pode chegar transcrito logo depois que ela terminou.
    if (!isFrocBusy() && Date.now() - lastSpeechEndedAtRef.current < 2500 &&
        decideBargeIn(text, isFinal, speechReference()) === 'ignore') {
      return 'other';
    }
    if (isFrocBusy()) {
      if (!canListenWhileBusy()) return 'other';
      const speaking = speakingMsgIdRef.current !== null || queuedSpeechRef.current !== null;
      const decision = decideBargeIn(text, isFinal, speechReference());
      if (decision === 'ignore') return 'other';
      if (!speaking) {
        // Pensando (ainda sem falar): protege o pedido que acabou de ser feito.
        if (Date.now() - voiceCommandSentAtRef.current < 4000) return 'other';
        if (decision !== 'stop-only' && (!isFinal || meaningfulWordCount(text) < 3)) return 'other';
      }
      interruptFroc();
      if (decision === 'stop-only') {
        setInputText('');
        return 'other';
      }
    }

    const intent = classifyFrocVoiceTranscript(text, isFinal, voiceArmedRef.current);
    if (intent.type === 'preview') {
      if (voiceArmedRef.current || hasFrocWakePhrase(text)) setInputText(intent.text);
      return 'other';
    }
    if (intent.type === 'wake') {
      voiceArmedRef.current = true;
      setVoicePhase('awake');
      setInputText('');
      return 'other';
    }
    if (intent.type === 'stop') {
      disableVoiceConversation();
      return 'other';
    }
    if (intent.type === 'command') {
      // "silêncio", "chega", "espera" com a Froc parada: não vira pergunta.
      if (isSilenceCommand(intent.command)) {
        setInputText('');
        return 'other';
      }
      pending.text = intent.command;
      setInputText(intent.command);
      scheduleVoiceFlush();
      return 'command';
    }
    return 'other';
  };

  const startVoiceRecognition = () => {
    if (
      !voiceEnabledRef.current ||
      recognitionRef.current ||
      liveConnectingRef.current ||
      liveSessionRef.current !== null ||
      (!canListenWhileBusy() && (
        isGeneratingRef.current ||
        voiceAwaitingResponseRef.current ||
        speakingMsgIdRef.current !== null ||
        ('speechSynthesis' in window && window.speechSynthesis.speaking)
      ))
    ) return;
    const Recognition = (window as any).SpeechRecognition || (window as any).webkitSpeechRecognition;
    if (!Recognition) {
      setAttachmentError('Reconhecimento de voz indisponível. Use Chrome ou Edge atualizado.');
      voiceEnabledRef.current = false;
      setVoiceEnabled(false);
      setVoicePhase('error');
      return;
    }
    const recognition = new Recognition();
    recognition.lang = 'pt-BR';
    recognition.continuous = !mobileVoiceModeRef.current;
    recognition.interimResults = true;
    recognition.onresult = (event: any) => {
      let transcript = '';
      let isFinal = false;
      for (let index = event.resultIndex; index < event.results.length; index += 1) {
        transcript += event.results[index][0].transcript;
        isFinal = isFinal || event.results[index].isFinal;
      }
      // No computador o microfone segue ligado para permitir interromper a Froc.
      const result = handleHeardSpeech(transcript, isFinal);
      if (result === 'command' && !canListenWhileBusy()) stopVoiceRecognition();
    };
    recognition.onerror = (event: any) => {
      recognitionRef.current = null;

      if (event?.error === 'no-speech' || event?.error === 'aborted') {
        return;
      }

      voiceEnabledRef.current = false;
      voiceArmedRef.current = false;
      setVoiceEnabled(false);
      setVoicePhase('error');

      setAttachmentError(
        event?.error === 'not-allowed' ||
        event?.error === 'service-not-allowed'
          ? 'Permissão de microfone negada. Libere o microfone no navegador.'
          : 'A escuta falhou. Ative a conversa por voz novamente.'
      );
    };

    recognition.onend = () => {
      if (recognitionRef.current === recognition) {
        recognitionRef.current = null;
      }

      if (
        voiceEnabledRef.current &&
        (canListenWhileBusy() || (
          !isGeneratingRef.current &&
          !voiceAwaitingResponseRef.current &&
          speakingMsgIdRef.current === null &&
          !window.speechSynthesis?.speaking
        ))
      ) {
        restartVoiceTimerRef.current = window.setTimeout(
          startVoiceRecognition,
          350
        );
      }
    };
    recognitionRef.current = recognition;
    try {
      recognition.start();
      setAttachmentError(null);
      setVoicePhase(voiceArmedRef.current ? 'awake' : 'listening');
    } catch {
      recognitionRef.current = null;
    }
  };

  const toggleVoiceListening = () => {
    if (voiceEnabledRef.current) {
      disableVoiceConversation();
      return;
    }

    voiceEnabledRef.current = true;
    mobileVoiceModeRef.current =
      isAndroidChromeVoiceClient(navigator.userAgent) ||
      window.matchMedia?.('(pointer: coarse)').matches === true;
    // O clique de ativação autoriza a primeira pergunta direta sem exigir "Ok, Froc".
    // A escuta continua armada após as respostas enquanto o usuário mantiver o microfone ligado.
    voiceArmedRef.current = true;
    setVoiceEnabled(true);
    setVoicePhase('awake');

    if ('speechSynthesis' in window) {
      const unlockUtterance = new SpeechSynthesisUtterance(' ');
      unlockUtterance.volume = 0;
      window.speechSynthesis.speak(unlockUtterance);
      window.speechSynthesis.cancel();
    }

    const attempt = ++liveAttemptRef.current;
    liveConnectingRef.current = true;

    void startFrocLiveTranscription({
      // A escuta Live nunca é pausada: a pessoa pode interromper a Froc a qualquer momento.
      onPartial: (text) => {
        if (attempt !== liveAttemptRef.current || !voiceEnabledRef.current) return;
        handleHeardSpeech(text, false);
      },

      onFinal: (text) => {
        if (attempt !== liveAttemptRef.current || !voiceEnabledRef.current) return;
        handleHeardSpeech(text, true);
      },

      onError: (message) => {
        if (
          attempt !== liveAttemptRef.current ||
          !voiceEnabledRef.current
        ) return;

        liveAttemptRef.current += 1;
        liveSessionRef.current?.stop();
        liveSessionRef.current = null;
        liveConnectingRef.current = false;

        startVoiceRecognition();
        setAttachmentError(
          `${message} Usando reconhecimento do navegador.`
        );
      },
    }).then((session) => {
      if (
        attempt !== liveAttemptRef.current ||
        !voiceEnabledRef.current
      ) {
        session.stop();
        return;
      }

      liveConnectingRef.current = false;
      liveSessionRef.current = session;
      // Se o navegador estava ouvindo como reserva, a escuta Live assume.
      stopVoiceRecognition();

      setAttachmentError(null);
    }).catch((error: unknown) => {
      if (
        attempt !== liveAttemptRef.current ||
        !voiceEnabledRef.current
      ) return;

      liveConnectingRef.current = false;

      startVoiceRecognition();
      const message = error instanceof Error
        ? error.message
        : 'Não foi possível conectar ao Gemini Live.';
      setAttachmentError(`${message} Usando reconhecimento do navegador.`);
    });
  };

  // Retorna à escuta somente quando toda a resposta neural terminou.
  const resumeVoiceListening = (delayMs = 300) => {
    if (
      !voiceEnabledRef.current ||
      isGeneratingRef.current ||
      voiceAwaitingResponseRef.current ||
      speakingMsgIdRef.current !== null ||
      queuedSpeechRef.current !== null
    ) return;

    setVoicePhase('listening');

    if (liveSessionRef.current) {
      liveSessionRef.current.resume();
    } else if (!liveConnectingRef.current) {
      if (restartVoiceTimerRef.current !== null) {
        window.clearTimeout(restartVoiceTimerRef.current);
      }
      restartVoiceTimerRef.current = window.setTimeout(() => {
        restartVoiceTimerRef.current = null;
        startVoiceRecognition();
      }, delayMs);
    }
  };

  useEffect(() => {
    isGeneratingRef.current = isGenerating;
    if (!voiceEnabledRef.current) return;

    if (isGenerating) {
      setVoicePhase('thinking');
      if (!canListenWhileBusy()) {
        stopVoiceRecognition();
        liveSessionRef.current?.pause();
      }
    } else {
      resumeVoiceListening();
    }
  }, [isGenerating]);

  useEffect(() => () => {
    voiceEnabledRef.current = false;
    liveAttemptRef.current += 1;
    liveConnectingRef.current = false;
    liveSessionRef.current?.stop();
    liveSessionRef.current = null;
    disposePrefetchedSpeech();
    stopVoiceRecognition();
    stopNeuralAudio();
    if ('speechSynthesis' in window) window.speechSynthesis.cancel();
  }, []);

  const currentMode =
    CHAT_MODES.find(
      (mode) => mode.name === selectedMode
    ) ?? CHAT_MODES[0];

  const CurrentModeIcon = currentMode.icon;

  useEffect(() => {
    const scroll = chatScrollRef.current;
    if (scroll) {
      scroll.scrollTo({
        // Sem mensagens, a tela inicial abre no topo.
        top: messages.length === 0 ? 0 : scroll.scrollHeight,
        behavior: 'smooth',
      });
    }
  }, [messages, isGenerating]);

  useEffect(() => {
    const handlePointerDown = (event: MouseEvent) => {
      if (
        modeMenuRef.current &&
        !modeMenuRef.current.contains(event.target as Node)
      ) {
        setIsModeMenuOpen(false);
      }
    };

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setIsModeMenuOpen(false);
        setIsAttachmentMenuOpen(false);
        setIsCameraOpen(false);
        setIsVoiceOpen(false);
        setIsCodeOpen(false);
        setUrlImporterType(null);
        setZipForInspection(null);
        setIsKnowledgeBaseOpen(false);
      }
    };

    document.addEventListener('mousedown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown);

    return () => {
      document.removeEventListener(
        'mousedown',
        handlePointerDown
      );
      document.removeEventListener(
        'keydown',
        handleKeyDown
      );

      if ('speechSynthesis' in window) {
        window.speechSynthesis.cancel();
      }
      stopNeuralAudio();
    };
  }, []);

  const handleCopy = async (
    messageId: string,
    text: string
  ) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedId(messageId);

      window.setTimeout(() => {
        setCopiedId(null);
      }, 2000);
    } catch {
      setCopiedId(null);
    }
  };

  const handleSpeak = (
    messageId: string,
    text: string
  ) => {
    if (speakingMsgIdRef.current === messageId) {
      speechSessionRef.current += 1;
      stopNeuralAudio();
      if ('speechSynthesis' in window) window.speechSynthesis.cancel();
      speakingMsgIdRef.current = null;
      setSpeakingMsgId(null);
      resumeVoiceListening(250);
      return;
    }

    // Microfone continua ligado (exceto celular sem Live) para permitir interromper.
    if (!canListenWhileBusy()) {
      stopVoiceRecognition();
      liveSessionRef.current?.pause();
    } else if (!liveSessionRef.current && !recognitionRef.current) {
      window.setTimeout(startVoiceRecognition, 0);
    }
    currentSpeechTextRef.current = text;
    const speechSession = ++speechSessionRef.current;
    stopNeuralAudio();
    if ('speechSynthesis' in window) window.speechSynthesis.cancel();

    const prepared = prefetchedSpeechRef.current;
    const usePrepared = prepared?.messageId === messageId && prepared.text === text;
    // Transfere as requisições antecipadas sem abortá-las.
    if (usePrepared) {
      prefetchedSpeechRef.current = null;
    } else {
      disposePrefetchedSpeech();
    }
    const chunks = usePrepared
      ? prepared!.chunks
      : splitTextForProgressiveSpeech(text);
    if (chunks.length === 0) {
      setAttachmentError('Esta resposta não possui texto disponível para leitura.');
      resumeVoiceListening();
      return;
    }

    const finishSpeaking = () => {
      if (speechSession !== speechSessionRef.current) return;
      stopNeuralAudio();
      speakingMsgIdRef.current = null;
      setSpeakingMsgId(null);
      const queuedSpeech = queuedSpeechRef.current;
      queuedSpeechRef.current = null;
      if (queuedSpeech?.text.trim()) {
        window.setTimeout(
          () => handleSpeak(queuedSpeech.messageId, queuedSpeech.text),
          0
        );
        return;
      }
      resumeVoiceListening();
    };

    const failSpeaking = () => {
      if (speechSession !== speechSessionRef.current) return;
      stopNeuralAudio();
      if ('speechSynthesis' in window) window.speechSynthesis.cancel();
      speakingMsgIdRef.current = null;
      setSpeakingMsgId(null);
      setAttachmentError('Não foi possível reproduzir a voz. Verifique se o áudio da aba está liberado.');
      resumeVoiceListening();
    };

    const pendingAudio = new Map<
      number,
      ReturnType<typeof createNeuralSpeechAudio>
    >();

    if (usePrepared) {
      for (const [index, { promise, controller }] of prepared!.pending) {
        pendingAudio.set(index, promise);
        neuralSpeechControllersRef.current.add(controller);
        void promise.finally(() => {
          neuralSpeechControllersRef.current.delete(controller);
        }).catch(() => undefined);
      }
    }

    const prepareChunk = (index: number) => {
      if (index >= chunks.length || pendingAudio.has(index)) return;
      const controller = new AbortController();
      neuralSpeechControllersRef.current.add(controller);
      const pending = createNeuralSpeechAudio(chunks[index], controller.signal)
        .finally(() => neuralSpeechControllersRef.current.delete(controller));
      pendingAudio.set(index, pending);
    };

    const playNeuralChunk = async (index: number): Promise<void> => {
      if (speechSession !== speechSessionRef.current) return;
      if (index >= chunks.length) {
        finishSpeaking();
        return;
      }

      prepareChunk(index);
      try {
        const { audio, objectUrl } = await pendingAudio.get(index)!;
        pendingAudio.delete(index);
        if (speechSession !== speechSessionRef.current) {
          URL.revokeObjectURL(objectUrl);
          return;
        }

        neuralAudioRef.current = audio;
        neuralAudioUrlRef.current = objectUrl;
        audio.onended = () => {
          if (neuralAudioRef.current === audio) neuralAudioRef.current = null;
          if (neuralAudioUrlRef.current === objectUrl) neuralAudioUrlRef.current = null;
          URL.revokeObjectURL(objectUrl);
          void playNeuralChunk(index + 1);
        };
        audio.onerror = () => {
          stopNeuralAudio();
          if (usePrepared && index === 0) {
            void startStreamingSpeech();
          } else {
            failSpeaking();
          }
        };
        await audio.play();
        setAttachmentError(null);
        // Generate the next portion while the user is hearing this one.
        prepareChunk(index + 1);
      } catch {
        if (speechSession === speechSessionRef.current) {
          stopNeuralAudio();
          if (usePrepared && index === 0) {
            void startStreamingSpeech();
          } else {
            failSpeaking();
          }
        }
      }
    };

    const startLegacyNeuralSpeech = () => {
      if (speechSession !== speechSessionRef.current) return;

      prepareChunk(0);
      void playNeuralChunk(0);
    };

    const startStreamingSpeech = async () => {
      const controller = new AbortController();

      neuralSpeechControllersRef.current.add(controller);

      try {
        await streamNeuralSpeechAudio(
          text,
          controller.signal
        );

        neuralSpeechControllersRef.current.delete(controller);

        if (speechSession !== speechSessionRef.current) {
          return;
        }

        setAttachmentError(null);
        finishSpeaking();
      } catch {
        neuralSpeechControllersRef.current.delete(controller);

        if (
          controller.signal.aborted ||
          speechSession !== speechSessionRef.current
        ) {
          return;
        }

        startLegacyNeuralSpeech();
      }
    };

    speakingMsgIdRef.current = messageId;
    setSpeakingMsgId(messageId);
    setVoicePhase('speaking');

    // Se o áudio foi sintetizado durante a abertura, reproduza-o de imediato.
    // Evita aguardar uma segunda chamada apenas depois do fim da primeira fala.
    if (usePrepared) {
      void playNeuralChunk(0);
    } else {
      void startStreamingSpeech();
    }
  };

  useEffect(() => {
    if (!voiceEnabled || !voiceAwaitingResponseRef.current) return;
    const latestAiMessage = [...messages]
      .reverse()
      .find((message) => message.sender === 'ai');
    if (!latestAiMessage || !latestAiMessage.text.trim()) return;
    // Não leia a resposta antiga enquanto uma nova pergunta está sendo processada.
    if (latestAiMessage.id === responsePreviousAiIdRef.current) return;

    if (isGenerating) {
      if (progressiveSpeechRef.current) return;
      const firstChunk = getProgressiveSpeechOpening(latestAiMessage.text);
      if (!firstChunk) return;
      progressiveSpeechRef.current = {
        messageId: latestAiMessage.id,
        spokenText: firstChunk,
      };
      handleSpeak(
        `${latestAiMessage.id}-opening`,
        firstChunk
      );
      return;
    }

    if (latestAiMessage.id === lastSpokenMessageRef.current) return;
    voiceAwaitingResponseRef.current = false;
    lastSpokenMessageRef.current = latestAiMessage.id;
    const progressive = progressiveSpeechRef.current;
    const completedSpeechText = normalizeTextForSpeech(latestAiMessage.text);
    const remainingText =
      progressive?.messageId === latestAiMessage.id &&
      completedSpeechText.startsWith(progressive.spokenText)
        ? completedSpeechText.slice(progressive.spokenText.length).trim()
        : completedSpeechText;
    progressiveSpeechRef.current = null;
    if (remainingText && speakingMsgIdRef.current) {
      queuedSpeechRef.current = {
        messageId: latestAiMessage.id,
        text: remainingText,
      };
      // A resposta já está pronta; sintetize a continuação em paralelo
      // com a fala de abertura, nunca depois que ela acabar.
      prefetchQueuedSpeech(latestAiMessage.id, remainingText);
    } else if (remainingText) handleSpeak(latestAiMessage.id, remainingText);
    else resumeVoiceListening();
  }, [messages, isGenerating, voiceEnabled]);

  const appendAttachment = (file: UploadedFile) => {
    if (
      file.source !== 'knowledge-base' &&
      file.type !== 'zip' &&
      (!file.contentBase64 || !file.hash || !file.mime)
    ) {
      setAttachmentError(
        `O anexo “${file.name}” não possui conteúdo validado.`
      );
      return;
    }

    setAttachedFiles((current) => {
      const next = [...current, file];
      const directFiles = next.filter(
        (item) =>
          item.type !== 'zip' &&
          item.source !== 'knowledge-base'
      );
      const totalBytes = directFiles.reduce(
        (sum, item) => sum + item.size,
        0
      );

      if (directFiles.length > MAX_DIRECT_ATTACHMENTS) {
        setAttachmentError(
          `Envie no máximo ${MAX_DIRECT_ATTACHMENTS} anexos por mensagem.`
        );
        return current;
      }

      if (totalBytes > MAX_DIRECT_PAYLOAD_BYTES) {
        setAttachmentError(
          'Os anexos excedem o limite seguro desta mensagem.'
        );
        return current;
      }

      setAttachmentError(null);
      return next;
    });
  };

  const handleFiles = async (files: File[]) => {
    setIsPreparingAttachment(true);
    setAttachmentError(null);

    try {
      const preparedFiles = await prepareNativeFiles(files);
      const zipFile = preparedFiles.find(
        (file) => file.type === 'zip'
      );

      if (zipFile) {
        if (preparedFiles.length !== 1) {
          throw new AttachmentValidationError(
            'zip_must_be_isolated',
            'Envie o ZIP sozinho para iniciar a inspeção.'
          );
        }

        setZipForInspection(zipFile);
        return;
      }

      for (const file of preparedFiles) {
        appendAttachment(file);
      }
    } catch (error) {
      setAttachmentError(
        error instanceof Error
          ? error.message
          : 'Não foi possível preparar os arquivos.'
      );
    } finally {
      setIsPreparingAttachment(false);
    }
  };

  const handleAttachmentOption = (
    optionId: AttachmentOptionId
  ) => {
    setAttachmentError(null);

    switch (optionId) {
      case 'camera':
        setIsCameraOpen(true);
        break;
      case 'mic':
        setIsVoiceOpen(true);
        break;
      case 'code':
        setIsCodeOpen(true);
        break;
      case 'url':
        setUrlImporterType('url');
        break;
      case 'github':
        setUrlImporterType('github');
        break;
      case 'knowledge_base':
        setIsKnowledgeBaseOpen(true);
        break;
      case 'screen_cap':
      case 'screen_share':
        void captureScreen();
        break;
      default:
        break;
    }
  };

  const captureScreen = async () => {
    setIsPreparingAttachment(true);
    setAttachmentError(null);
    let stream: MediaStream | null = null;

    try {
      if (!navigator.mediaDevices?.getDisplayMedia) {
        throw new Error(
          'Este navegador não oferece captura de tela.'
        );
      }

      stream = await navigator.mediaDevices.getDisplayMedia({
        video: true,
        audio: false
      });
      const video = document.createElement('video');
      video.srcObject = stream;
      video.muted = true;
      await video.play();

      if (video.videoWidth === 0 || video.videoHeight === 0) {
        await new Promise<void>((resolve) => {
          video.onloadedmetadata = () => resolve();
        });
      }

      const maximumWidth = 1280;
      const scale = Math.min(
        1,
        maximumWidth / video.videoWidth
      );
      const canvas = document.createElement('canvas');
      canvas.width = Math.max(
        1,
        Math.round(video.videoWidth * scale)
      );
      canvas.height = Math.max(
        1,
        Math.round(video.videoHeight * scale)
      );
      const context = canvas.getContext('2d');

      if (!context) {
        throw new Error(
          'Não foi possível processar a captura.'
        );
      }

      context.drawImage(
        video,
        0,
        0,
        canvas.width,
        canvas.height
      );

      const dataUrl = canvas.toDataURL('image/jpeg', 0.72);
      const attachment = await createDataUrlAttachment({
        name: `captura-tela-${Date.now()}.jpg`,
        dataUrl,
        source: 'screen',
        type: 'camera'
      });

      appendAttachment(attachment);
    } catch (error) {
      setAttachmentError(
        error instanceof Error
          ? error.message
          : 'A captura de tela foi cancelada.'
      );
    } finally {
      stream?.getTracks().forEach((track) => track.stop());
      setIsPreparingAttachment(false);
    }
  };

  // Abre o ZIP como projeto no editor: o servidor monta/compila o site e o código
  // fica disponível para a conversa, igual a um projeto importado do GitHub.
  const handleOpenZipInEditor = async () => {
    const zip = zipForInspection;
    const base64 =
      zip?.contentBase64 ||
      (zip?.dataUrl && zip.dataUrl.includes(',') ? zip.dataUrl.slice(zip.dataUrl.indexOf(',') + 1) : '');
    if (!zip || !base64) throw new Error('Envie o ZIP de novo para abrir no editor.');
    if (base64.length > 4_600_000)
      throw new Error('O ZIP passa de 3,3 MB. Tire node_modules, dist e imagens grandes, ou publique no GitHub e importe pelo link.');
    const { apiClient } = await import('../services/apiClient');
    const result = await apiClient<{ site?: any }>('/api/imports/zip-site', {
      method: 'POST',
      body: JSON.stringify({ fileName: zip.name, zipBase64: base64 })
    });
    const site = result.site;
    if (!site?.html) throw new Error(site?.report?.message || 'O ZIP não tem um site que dê para abrir.');
    window.dispatchEvent(new CustomEvent('froc:open-imported-site', { detail: site }));
    setZipForInspection(null);
  };

  // Administrador: guarda o ZIP para a auditoria e faz o pedido na conversa.
  // O andamento, os erros achados e o link do PR chegam como mensagens do Froc IA.
  const handleAuditZipInChat = async () => {
    const zip = zipForInspection;
    const base64 =
      zip?.contentBase64 ||
      (zip?.dataUrl && zip.dataUrl.includes(',') ? zip.dataUrl.slice(zip.dataUrl.indexOf(',') + 1) : '');
    if (!zip || !base64) throw new Error('Envie o ZIP de novo para a auditoria.');
    if (base64.length > 4_600_000)
      throw new Error('O ZIP passa de 3,3 MB. Tire node_modules, dist e .git, ou mande o link do GitHub na conversa.');
    const { apiClient } = await import('../services/apiClient');
    await apiClient('/api/admin/external-audits/zip', {
      method: 'POST',
      body: JSON.stringify({ fileName: zip.name, zipBase64: base64 })
    });
    setZipForInspection(null);
    await onSendMessage(`Faça a auditoria completa deste projeto (${zip.name}).`, 'Inteligente', []);
  };

  const handleZipConversion = async (
    analysis: ZipProjectAnalysis
  ) => {
    try {
      const attachment = await createTextAttachment({
        name: `${analysis.fileName.replace(/\.zip$/i, '')}-analise.json`,
        content: JSON.stringify(analysis, null, 2),
        mimeType: 'application/json',
        source: 'zip-analysis',
        type: 'code'
      });

      appendAttachment(attachment);
      setZipForInspection(null);
    } catch (error) {
      setAttachmentError(
        error instanceof Error
          ? error.message
          : 'Não foi possível anexar a análise do ZIP.'
      );
    }
  };

  const handleSend = async (
    voiceText?: string,
    modeOverride?: ChatMode
  ) => {
    const normalizedText = (voiceText ?? inputText).trim();

    if (
      (!normalizedText && attachedFiles.length === 0) ||
      isGenerating
    ) {
      return;
    }

    // Administrador: auditoria completa de projetos acontece na própria conversa
    // ("faça uma auditoria completa em https://github.com/dono/repo", "merge ok", "abra o PR").
    // Vai direto para o chat, sem abrir editor, importador ou criador de projetos.
    if (user?.role === 'admin' && attachedFiles.length === 0 && isAuditConversationMessage(normalizedText)) {
      try {
        await onSendMessage(normalizedText, 'Inteligente', []);
        setInputText('');
      } catch {
        return;
      }
      return;
    }

    // Comando digitado curto ("abrir preços", "excluir esta conversa", "confirmar").
    if (
      voiceText === undefined &&
      attachedFiles.length === 0 &&
      normalizedText &&
      !normalizedText.includes('?') &&
      normalizedText.split(/\s+/).length <= 10
    ) {
      const outcome = await executeSiteCommandText(normalizedText).catch(() => null);
      if (outcome) {
        setInputText('');
        return;
      }
    }

    const textToSend =
      normalizedText ||
      'Analise os arquivos que foram anexados.';

    // Modo Engenharia: "corrija o bug em https://github.com/dono/repo" ou link de pasta/arquivo
    // abre o repositório como código (corrigir e gerar o pacote que abre o Pull Request).
    const githubCodeUrl = extractGithubCodeRequest(normalizedText);
    if (githubCodeUrl && attachedFiles.length === 0) {
      openCodeWorkspace(githubCodeUrl);
      setInputText('');
      return;
    }

    // Atalho: "importe https://github.com/dono/repo" abre o importador ja preenchido.
    const githubImportUrl = extractGithubImportRequest(normalizedText);
    if (githubImportUrl && attachedFiles.length === 0) {
      setUrlImporterInitialUrl(githubImportUrl);
      setUrlImporterType('github');
      setInputText('');
      return;
    }

    try {
      if (voiceEnabledRef.current) {
        // Ignore uma mensagem antiga enquanto aguardamos a nova resposta.
        responsePreviousAiIdRef.current = [...messages]
          .reverse()
          .find((message) => message.sender === 'ai')?.id ?? null;
        voiceAwaitingResponseRef.current = true;
        if (!canListenWhileBusy()) {
          stopVoiceRecognition();
          liveSessionRef.current?.pause();
        }
        setVoicePhase('thinking');
      }

      const normalizedRequest = textToSend
  .normalize('NFD')
  .replace(/[\u0300-\u036f]/g, '')
  .trim()
  .toLowerCase();

const creationIntent =
  /^(?:(?:froc|por favor|pode|voce pode|quero que voce|preciso que voce)[\s,.:]+){0,3}(?:crie|cria|gere|gera|faca|desenhe|produza|construa|desenvolva|monte)\b/.test(normalizedRequest) ||
  /^(?:eu\s+)?(?:quero|preciso)\s+(?:que voce\s+)?(?:crie|criar|gere|gerar|faca|fazer|produza|produzir)\b/.test(normalizedRequest);

// Roteador único: entende imagem/vídeo/pesquisa em qualquer ponto da frase,
// mesmo no meio de outro assunto ("...agora cria uma imagem de um gato").
const lastUserMessage = [...messages].reverse().find((message) => message.sender === 'user')?.text || '';
const lastAiMessage = latestAiRef.current?.text || '';
const routed = modeOverride
  ? null
  : routeFrocRequest(textToSend, {
      previousTopic: [lastUserMessage, lastAiMessage.slice(0, 280)].filter(Boolean).join(' — '),
      hasAttachments: attachedFiles.length > 0,
    });

const requestedMode: ChatMode =
  modeOverride ??
  (isProjectCreationRequest(textToSend) ||
   (!routed && splitFrocClauses(textToSend).some((clause) => isProjectCreationRequest(clause)))
    ? 'Criador de projetos'
    : routed
      ? routed.mode
      : creationIntent &&
          !isMediaCreationRequest(textToSend) &&
          /\b(site|website|aplicativo|aplicacao|app|sistema|loja virtual|pagina web)\b/.test(normalizedRequest)
        ? 'Criador de projetos'
        : 'Inteligente');

const routedText =
  routed && (routed.mode === 'Imagem' || routed.mode === 'Vídeo') && requestedMode === routed.mode
    ? routed.prompt
    : textToSend;

await onSendMessage(
  routedText,
  requestedMode,
  attachedFiles
);

      setInputText('');
      setAttachedFiles([]);
      setIsAttachmentMenuOpen(false);
    } catch {
      if (voiceEnabledRef.current) {
        voiceAwaitingResponseRef.current = false;
        resumeVoiceListening();
      }
      return;
    }
  };

  useEffect(() => {
    if (speakingMsgId === null) lastSpeechEndedAtRef.current = Date.now();
  }, [speakingMsgId]);

  useEffect(() => {
    const latest = [...messages].reverse().find((message) => message.sender === 'ai');
    latestAiRef.current = latest ? { id: latest.id, text: latest.text || '' } : null;
  }, [messages]);

  // Confirmações pedidas pelo site (ex.: custo de imagem) são faladas e respondidas por voz.
  const handleSpeakRef = useRef(handleSpeak);
  handleSpeakRef.current = handleSpeak;
  useEffect(() => onSiteCommandOutcome((outcome) => {
    if (outcome.source !== 'system' || !voiceEnabledRef.current) return;
    voiceAwaitingResponseRef.current = false;
    const text = outcome.spoken || outcome.message;
    if (text) handleSpeakRef.current(`site-confirmation-${Date.now()}`, text);
  }), []);

  /* ---------------- Central de Comandos do Site ---------------- */
  // Fala o recibo do comando e volta a ouvir o próximo pedido.
  const speakSiteCommandReceipt = (outcome: SiteCommandOutcome) => {
    voiceAwaitingResponseRef.current = false;
    if (!voiceEnabledRef.current) return;
    const text = (outcome.spoken || outcome.message || '').trim();
    if (!text) {
      resumeVoiceListening();
      return;
    }
    handleSpeak(`site-command-${Date.now()}`, text);
  };

  const CHAT_MODE_NAMES = CHAT_MODES.map((mode) => mode.name);
  // Não existe mais troca de modo: a Froc é uma só e escolhe sozinha.
  useSiteCommand('chat.mode', ({ value }) => {
    const mode = CHAT_MODE_NAMES.find((name) => name === value);
    if (mode) setSelectedMode(mode);
    return {
      ok: true,
      message: 'Não precisa escolher modo: a Froc decide sozinha. É só pedir o que você quer.',
    };
  });

  useSiteCommand('chat.scroll', ({ value }) => {
    const scroll = chatScrollRef.current;
    if (!scroll) return { ok: false, message: 'A conversa não está visível agora.' };
    scroll.scrollTo({ top: value === 'top' ? 0 : scroll.scrollHeight, behavior: 'smooth' });
    return { ok: true, message: value === 'top' ? 'Fui para o início da conversa.' : 'Fui para o final da conversa.' };
  });

  const openTool = (open: () => void, message: string) => () => {
    setIsAttachmentMenuOpen(false);
    open();
    return { ok: true, message };
  };
  useSiteCommand('tool.attachments', () => {
    setIsAttachmentMenuOpen(true);
    return { ok: true, message: 'Abri o menu de anexos. Escolha o tipo de arquivo.' };
  });
  useSiteCommand('tool.camera', openTool(() => setIsCameraOpen(true), 'Abri a câmera.'));
  useSiteCommand('tool.voiceRecorder', openTool(() => setIsVoiceOpen(true), 'Abri o gravador de áudio.'));
  useSiteCommand('tool.url', openTool(() => { setUrlImporterInitialUrl(''); setUrlImporterType('url'); }, 'Abri o importador de URL.'));
  useSiteCommand('tool.github', openTool(() => { setUrlImporterInitialUrl(''); setUrlImporterType('github'); }, 'Abri o importador do GitHub.'));
  useSiteCommand('tool.code', openTool(() => setIsCodeOpen(true), 'Abri a janela para colar código.'));
  useSiteCommand('tool.knowledge', openTool(() => setIsKnowledgeBaseOpen(true), 'Abri a base de conhecimento.'));

  useSiteCommand('ui.close', () => {
    const wasOpen = isModeMenuOpen || isAttachmentMenuOpen || isCameraOpen || isVoiceOpen || isCodeOpen ||
      urlImporterType !== null || zipForInspection !== null || isKnowledgeBaseOpen;
    setIsModeMenuOpen(false);
    setIsAttachmentMenuOpen(false);
    setIsCameraOpen(false);
    setIsVoiceOpen(false);
    setIsCodeOpen(false);
    setUrlImporterType(null);
    setZipForInspection(null);
    setIsKnowledgeBaseOpen(false);
    return { ok: wasOpen, message: '' };
  });

  useEffect(() => {
    if (!voiceCommandToSend || isGenerating) return;
    const command = voiceCommandToSend;
    setVoiceCommandToSend(null);
    void (async () => {
      // 1º: é uma ordem para o site (abrir, fechar, excluir, testar...)?
      const outcome = await executeSiteCommandText(command, { allowRemote: true }).catch(() => null);
      if (outcome) {
        setInputText('');
        speakSiteCommandReceipt(outcome);
        return;
      }
      // 2º: o roteador único decide imagem, vídeo, site, pesquisa ou conversa.
      void handleSend(command);
    })();
  }, [voiceCommandToSend, isGenerating]);

  // Sugestões só preenchem o pedido; a própria Froc decide como atender.
  const handleSuggestion = (
    prompt: string,
    _mode: ChatMode
  ) => {
    setInputText(prompt);
  };

  return (
    <section className="froc-app-background relative flex h-full min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-[#050505] text-white">
      <div
        aria-hidden="true"
        className="froc-ambient-light -right-32 top-10"
      />

      <header className="relative z-20 flex h-16 shrink-0 items-center justify-between gap-2 border-b border-white/[0.065] bg-black/45 px-4 backdrop-blur-xl md:px-6">
        <div
          ref={modeMenuRef}
          className="relative min-w-0"
        >
          {/* Uma Froc só: não existe escolha de modo. Ela decide sozinha o que fazer. */}
          <div
            className="glass-button flex min-w-0 items-center gap-2 rounded-xl px-3 py-2 text-xs"
            title="A Froc.IA escolhe sozinha: conversa, pesquisa, código, sites, imagens e vídeos."
          >
            <Sparkles className="h-4 w-4 shrink-0 text-amber-300" />
            <span className="truncate font-bold">Froc.IA — faz tudo automaticamente</span>
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-2 whitespace-nowrap rounded-full border border-white/8 bg-white/[0.035] px-3 py-1.5">
          <Zap className="h-3.5 w-3.5 fill-amber-300 text-amber-300" />
          <span className="text-[10px] font-bold text-white/72 sm:text-xs">
            {user.creditsRemaining} créditos
          </span>
        </div>
      </header>

      <div ref={chatScrollRef} className="custom-scrollbar relative z-10 min-h-0 flex-1 overflow-y-scroll overscroll-contain">
        {messages.length === 0 ? (
          <div className="mx-auto flex min-h-full w-full max-w-4xl flex-col items-center justify-center px-4 py-10 text-center md:px-8">
            <MascotWidget
              size="lg"
              status={isGenerating ? 'thinking' : 'idle'}
              quote=""
            />

            <div className="mt-5 space-y-2">
              <h1 className="text-3xl font-black tracking-tight text-white md:text-4xl">
                Como posso ajudar?
              </h1>

              <p className="mx-auto max-w-xl text-sm leading-relaxed text-white/45">
                Converse, pesquise, programe e transforme
                suas ideias em projetos completos com a
                Froc.IA.
              </p>
            </div>

            <div className="mt-8 grid w-full max-w-3xl grid-cols-1 gap-2.5 sm:grid-cols-2 lg:grid-cols-3">
              {SUGGESTIONS.map((suggestion) => {
                const Icon = suggestion.icon;

                return (
                  <button
                    key={suggestion.label}
                    type="button"
                    onClick={() => {
                      handleSuggestion(
                        suggestion.prompt,
                        suggestion.mode
                      );
                    }}
                    className="glass-card glass-panel-hover group flex items-center gap-3 rounded-2xl p-3.5 text-left"
                  >
                    <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border border-amber-300/18 bg-amber-300/[0.065] text-amber-300">
                      <Icon className="h-4 w-4" />
                    </span>

                    <span className="min-w-0">
                      <span className="block text-xs font-bold text-white/85 group-hover:text-white">
                        {suggestion.label}
                      </span>
                      <span className="mt-0.5 block truncate text-[9px] text-white/35">
                        É só pedir — a Froc faz
                      </span>
                    </span>
                  </button>
                );
              })}
            </div>
          </div>
        ) : (
          <div className="mx-auto w-full max-w-3xl px-4 pb-8 pt-7 md:px-6">
            <div className="space-y-8">
              {messages.map((message) => {
                const isAi = message.sender === 'ai';

                return (
                  <article
                    key={message.id}
                    className={`froc-message-enter flex gap-3 md:gap-4 ${
                      isAi
                        ? 'items-start'
                        : 'flex-row-reverse items-start'
                    }`}
                  >
                    {isAi ? (
                      <div className="mt-1 h-10 w-10 shrink-0">
                        <MascotWidget
                          size="sm"
                          quote=""
                          showBadge={false}
                          status={
                            speakingMsgId === message.id
                              ? 'speaking'
                              : 'idle'
                          }
                        />
                      </div>
                    ) : (
                      <div className="mt-1 flex h-8 w-8 shrink-0 items-center justify-center rounded-full border border-amber-300/20 bg-gradient-to-br from-amber-300 to-amber-600 text-xs font-black text-black">
                        {user.name
                          ?.trim()
                          .charAt(0)
                          .toUpperCase() || 'U'}
                      </div>
                    )}

                    <div
                      className={`min-w-0 ${
                        isAi
                          ? 'max-w-[calc(100%-52px)] flex-1'
                          : 'max-w-[82%]'
                      }`}
                    >
                      <div
                        className={
                          isAi
                            ? 'px-1 py-2 text-sm leading-7 text-white/88'
                            : 'rounded-3xl rounded-tr-md border border-white/10 bg-white/[0.075] px-4 py-3 text-sm leading-relaxed text-white shadow-[0_12px_35px_rgba(0,0,0,0.22)]'
                        }
                      >
                        {isAi ? (
                          <div className="break-words [&_a]:text-amber-300 [&_a]:underline [&_blockquote]:border-l-2 [&_blockquote]:border-amber-300/40 [&_blockquote]:pl-3 [&_code]:rounded [&_code]:bg-black/30 [&_code]:px-1 [&_h1]:mb-3 [&_h1]:text-xl [&_h1]:font-bold [&_h2]:mb-2 [&_h2]:mt-4 [&_h2]:text-lg [&_h2]:font-bold [&_h3]:mb-2 [&_h3]:mt-3 [&_h3]:font-bold [&_li]:ml-5 [&_li]:list-disc [&_ol_li]:list-decimal [&_p]:mb-3 [&_p:last-child]:mb-0 [&_pre]:my-3 [&_pre]:overflow-x-auto [&_pre]:rounded-xl [&_pre]:bg-black/40 [&_pre]:p-3 [&_table]:my-3 [&_table]:w-full [&_td]:border [&_td]:border-white/10 [&_td]:p-2 [&_th]:border [&_th]:border-white/10 [&_th]:p-2">
                            <ReactMarkdown
                              remarkPlugins={[remarkGfm]}
                              components={{
                                a: ({ href, children }) => (
                                  <a href={href} target="_blank" rel="noopener noreferrer">
                                    {children}
                                  </a>
                                ),
                                // Código largo rola para o lado também pelo teclado.
                                pre: ({ children }) => <pre tabIndex={0}>{children}</pre>
                              }}
                            >
                              {message.text}
                            </ReactMarkdown>
                          </div>
                        ) : (
                          <div className="whitespace-pre-wrap break-words">
                            {message.text}
                          </div>
                        )}
                      </div>
                      {isAi && typeof message.text === 'string' && message.text.includes('```') && (
                        <MessageZipButton text={message.text} />
                      )}
                      {isAi && message.media && (
                        <div className="mt-3 overflow-hidden rounded-2xl border border-white/10 bg-white/[0.03] p-3">
                          {message.media.status === 'processing' ? (
                            <p className="text-sm text-amber-200">
                              Gerando {message.media.type === 'image' ? 'imagem' : 'vídeo'}...
                              {message.media.progress !== undefined
                                ? ` ${message.media.progress}%`
                                : ''}
                            </p>
                          ) : message.media.status === 'failed' ? (
                            <p className="text-sm text-red-300">
                              Não foi possível concluir a geração.
                            </p>
                          ) : message.media.unavailable ? (
                            <p className="text-sm text-amber-200">
                              Este arquivo não está mais disponível (o link expirou ou o armazenamento de mídia não está configurado no servidor).
                            </p>
                          ) : message.media.url ? (
                            message.media.type === 'image' ? (
                              <img
                                src={message.media.url}
                                alt={message.media.prompt}
                                className="max-h-[600px] w-full rounded-xl object-contain"
                              />
                            ) : (
                              <video
                                src={message.media.url}
                                controls
                                playsInline
                                className="w-full rounded-xl"
                              />
                            )
                                                    ) : (
                            <p className="text-sm text-white/60">
                              Arquivo de mídia indisponível.
                            </p>
                          )}

                          {message.media.status === 'completed' &&
                            message.media.url && (
                              <a
                                href={message.media.url}
                                download={
                                  message.media.type === 'image'
                                    ? `frocia-imagem-${message.id}.jpg`
                                    : `frocia-video-${message.id}.mp4`
                                }
                                className="mt-3 inline-flex rounded-xl bg-amber-400 px-4 py-2 text-sm font-bold text-black hover:bg-amber-300"
                              >
                                Baixar {message.media.type === 'image' ? 'imagem' : 'vídeo'}
                              </a>
                            )}
                        </div>
                      )}

                      {isAi &&
                        message.citations &&
                        message.citations.length > 0 && (
                          <section
                            aria-label="Fontes da resposta"
                            className="mt-3 rounded-2xl border border-white/10 bg-white/[0.025] p-3"
                          >
                            <div className="mb-2 flex items-center gap-2 text-[10px] font-black uppercase tracking-[0.14em] text-amber-200/75">
                              <span aria-hidden="true" className="text-amber-300">●</span>
                              Fontes verificáveis
                            </div>

                            <div className="space-y-2">
                              {message.citations.map(
                                (citation, citationIndex) => {
                                  const isPublicWebSource =
                                    citation.sourceType !==
                                      'knowledge_base' &&
                                    citation.uri.startsWith(
                                      'https://'
                                    );
                                  const label =
                                    citation.index ||
                                    citationIndex + 1;
                                  const content = (
                                    <>
                                      <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-amber-300/10 text-[9px] font-black text-amber-200">
                                        {label}
                                      </span>
                                      <span className="min-w-0 flex-1">
                                        <span className="block truncate text-[11px] font-bold text-white/80">
                                          {citation.title}
                                        </span>
                                        {citation.domain && (
                                          <span className="mt-0.5 block truncate text-[9px] text-white/35">
                                            {citation.domain}
                                          </span>
                                        )}
                                        {citation.retrievedAt && (
                                          <time
                                            className="mt-0.5 block text-[9px] text-white/30"
                                            dateTime={citation.retrievedAt}
                                          >
                                            Consultado em {new Date(citation.retrievedAt).toLocaleString('pt-BR')}
                                          </time>
                                        )}
                                        {citation.supportedText && (
                                          // É o trecho DA RESPOSTA que esta fonte confirma (não uma citação da fonte).
                                          <span className="mt-1 block line-clamp-2 text-[10px] leading-4 text-white/55">
                                            <span className="font-semibold text-white/45">Confirma: </span>
                                            {plainSupportedText(citation.supportedText)}
                                          </span>
                                        )}
                                      </span>
                                      {isPublicWebSource && (
                                        <span aria-hidden="true" className="shrink-0 text-xs text-white/35">↗</span>
                                      )}
                                    </>
                                  );

                                  return isPublicWebSource ? (
                                    <a
                                      key={`${citation.uri}-${label}`}
                                      href={citation.uri}
                                      target="_blank"
                                      rel="noopener noreferrer"
                                      className="flex items-center gap-2 rounded-xl border border-white/8 bg-white/[0.025] px-2.5 py-2 transition hover:border-amber-300/20 hover:bg-amber-300/[0.05]"
                                      title={citation.snippet}
                                    >
                                      {content}
                                    </a>
                                  ) : (
                                    <div
                                      key={`${citation.uri}-${label}`}
                                      className="flex items-center gap-2 rounded-xl border border-white/8 bg-white/[0.025] px-2.5 py-2"
                                      title={citation.snippet}
                                    >
                                      {content}
                                    </div>
                                  );
                                }
                              )}
                            </div>
                          </section>
                        )}

                      {isAi && (
                        <div className="mt-2 flex items-center gap-1.5 text-white/40 text-xs">
                          <button
                            type="button"
                            onClick={() => {
                              void handleCopy(
                                message.id,
                                message.text
                              );
                            }}
                            className="rounded-lg p-1.5 transition-colors hover:bg-white/10 hover:text-white"
                            title="Copiar resposta"
                          >
                            {copiedId === message.id ? (
                              <span aria-hidden="true" className="text-amber-300">✓</span>
                            ) : (
                              <span aria-hidden="true">⧉</span>
                            )}
                          </button>

                          <button
                            type="button"
                            onClick={() => {
                              handleSpeak(
                                message.id,
                                message.text
                              );
                            }}
                            className="rounded-lg p-1.5 transition-colors hover:bg-white/10 hover:text-white"
                            title={
                              speakingMsgId === message.id
                                ? 'Parar leitura'
                                : 'Ouvir resposta'
                            }
                          >
                            {speakingMsgId === message.id ? (
                              <span aria-hidden="true" className="text-amber-300">■</span>
                            ) : (
                              <span aria-hidden="true">♪</span>
                            )}
                          </button>

                          <button
                            type="button"
                            onClick={() => handleRate(message.id, 'up')}
                            className={`rounded-lg p-1.5 transition-colors hover:bg-white/10 ${
                              ratedMessages[message.id] === 'up'
                                ? 'text-amber-300 bg-amber-400/10'
                                : 'hover:text-white'
                            }`}
                            title="Gostei da resposta"
                          >
                            <span aria-hidden="true">＋</span>
                          </button>

                          <button
                            type="button"
                            onClick={() => handleRate(message.id, 'down')}
                            className={`rounded-lg p-1.5 transition-colors hover:bg-white/10 ${
                              ratedMessages[message.id] === 'down'
                                ? 'text-rose-400 bg-rose-500/10'
                                : 'hover:text-white'
                            }`}
                            title="Não gostei da resposta"
                          >
                            <span aria-hidden="true">−</span>
                          </button>

                          {message.isHtmlUpdate && (
                            <button
                              type="button"
                              onClick={() => {
                                onOpenArtifact({
                                  id: `artifact-${message.id}`,
                                  title:
                                    'Projeto criado pela Froc.IA',
                                  type: 'site',
                                  content: message.text
                                });
                              }}
                              className="ml-2 flex items-center gap-1.5 rounded-lg border border-amber-300/20 bg-amber-300/10 px-2.5 py-1.5 text-[10px] font-bold text-amber-200 hover:bg-amber-400/20 transition-all"
                            >
                              <Eye className="h-3 w-3" />
                              <span>Abrir projeto</span>
                            </button>
                          )}
                        </div>
                      )}
                    </div>
                  </article>
                );
              })}

              {isGenerating && (
                <div
                  role="status"
                  className="froc-message-enter flex items-center justify-between gap-4 rounded-2xl border border-amber-400/20 bg-amber-400/5 p-3.5"
                >
                  <div className="flex items-center gap-3">
                    <div className="h-9 w-9 shrink-0">
                      <MascotWidget
                        size="sm"
                        quote=""
                        showBadge={false}
                        status="thinking"
                      />
                    </div>

                    <div className="space-y-0.5">
                      <span className="text-xs font-bold text-amber-300 flex items-center gap-2">
                        Froc.IA está pensando...
                        <span className="flex items-center gap-1">
                          <span className="h-1.5 w-1.5 rounded-full bg-amber-300 animate-pulse" />
                          <span className="h-1.5 w-1.5 rounded-full bg-amber-300 animate-pulse [animation-delay:200ms]" />
                          <span className="h-1.5 w-1.5 rounded-full bg-amber-300 animate-pulse [animation-delay:400ms]" />
                        </span>
                      </span>
                      <p className="text-[10px] text-white/50" aria-live="polite">{generationStatus || 'Processando com raciocínio profundo'}</p>
                    </div>
                  </div>

                  <button
                    type="button"
                    onClick={onStopGeneration}
                    className="flex items-center gap-1.5 rounded-xl border border-rose-500/30 bg-rose-500/15 px-3 py-1.5 text-xs font-extrabold text-rose-300 hover:bg-rose-500/30 transition-all cursor-pointer shrink-0"
                    title="Interromper geração"
                  >
                    <Square className="h-3.5 w-3.5 fill-rose-300" />
                    <span>Parar Geração</span>
                  </button>
                </div>
              )}

              <div ref={messagesEndRef} />
            </div>
          </div>
        )}
      </div>

      <div className="relative z-20 shrink-0 border-t border-white/10 bg-[#050505] px-3 pb-[calc(1rem+env(safe-area-inset-bottom,0px))] pt-3 md:px-6">
        <div className="mx-auto max-w-3xl">
          {attachmentError && (
            <div className="mb-2 flex items-start justify-between gap-3 rounded-xl border border-red-400/25 bg-red-500/10 px-3 py-2 text-[10px] text-red-200">
              <span>{attachmentError}</span>
              <button
                type="button"
                onClick={() => setAttachmentError(null)}
                className="shrink-0 text-red-200/60 hover:text-red-100"
              >
                <X className="h-3 w-3" />
              </button>
            </div>
          )}

          {isPreparingAttachment && (
            <div className="mb-2 text-[10px] text-amber-200/70">
              Preparando e validando o anexo...
            </div>
          )}

          {attachedFiles.length > 0 && (
            <div className="mb-2 flex flex-wrap gap-1.5">
              {attachedFiles.map((file) => (
                <div
                  key={file.id}
                  className="glass-pill flex max-w-[220px] items-center gap-1.5 rounded-xl px-2.5 py-1.5 text-[10px]"
                >
                  <Paperclip className="h-3 w-3 shrink-0 text-amber-300" />
                  <span className="truncate text-white/65">
                    {file.name}
                  </span>
                  <button
                    type="button"
                    onClick={() => {
                      setAttachedFiles((current) =>
                        current.filter(
                          (item) => item.id !== file.id
                        )
                      );
                    }}
                    className="text-white/35 hover:text-white"
                  >
                    <X className="h-3 w-3" />
                  </button>
                </div>
              ))}
            </div>
          )}

          <div className="relative rounded-[26px] border border-white/12 bg-[#111111]/96 p-2 shadow-[0_20px_60px_rgba(0,0,0,0.48),0_0_28px_rgba(245,196,81,0.05)] backdrop-blur-2xl transition-all focus-within:border-amber-300/35 focus-within:shadow-[0_20px_60px_rgba(0,0,0,0.5),0_0_30px_rgba(245,196,81,0.09)]">
            {voiceEnabled && (
              <div
                className={`froc-voice-status froc-voice-status--${voicePhase} mb-2 flex items-center gap-3 rounded-2xl px-3 py-2`}
                role="status"
                aria-live="polite"
              >
                <span className="froc-voice-orb" aria-hidden="true">
                  <span />
                  <span />
                  <span />
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block text-[11px] font-black text-white/85">
                    {VOICE_PHASE_LABELS[voicePhase]}
                  </span>
                  <span className="block truncate text-[9px] text-white/40">
                    {voicePhase === 'listening'
                      ? mobileVoiceModeRef.current
                        ? 'Pode falar normalmente ou começar com “Ok Froc”'
                        : 'Pode falar normalmente ou começar com “Ok, Froc”'
                      : voicePhase === 'awake'
                        ? 'Pode falar naturalmente'
                        : voicePhase === 'speaking'
                          ? 'Pode falar por cima para interromper'
                          : 'A conversa continuará automaticamente'}
                  </span>
                </span>
                <span className="froc-voice-wave" aria-hidden="true">
                  <i /><i /><i /><i />
                </span>
              </div>
            )}
            <div className="flex items-end gap-2">
              <button
                type="button"
                onClick={() => {
                  setIsAttachmentMenuOpen(
                    (current) => !current
                  );
                }}
                disabled={
                  isGenerating || isPreparingAttachment
                }
                className="glass-button flex h-10 w-10 shrink-0 items-center justify-center rounded-2xl"
                title="Adicionar arquivos e ferramentas"
              >
                <Plus className="h-5 w-5 text-amber-300" />
              </button>

              <AttachmentMenu
                isOpen={isAttachmentMenuOpen}
                onClose={() =>
                  setIsAttachmentMenuOpen(false)
                }
                onSelectOption={handleAttachmentOption}
                onFileSelectNative={async (event) => {
                  if (event.target.files) {
                    await handleFiles(
                      Array.from(event.target.files)
                    );
                  }
                }}
              />

              <textarea
                ref={messageInputRef}
                aria-label="Mensagem para Froc.IA — Inteligência Automática"
                value={inputText}
                onChange={(event) => {
                  setInputText(event.target.value);
                }}
                onKeyDown={(event) => {
                  if (
                    event.key === 'Enter' &&
                    !event.shiftKey &&
                    !isGenerating
                  ) {
                    event.preventDefault();
                    void handleSend();
                  }
                }}
                rows={1}
                disabled={
                  isGenerating || isPreparingAttachment
                }
                placeholder="Fale com a Froc.IA"
                className="max-h-36 min-h-10 min-w-0 flex-1 resize-none overflow-y-auto bg-transparent px-2 py-2.5 text-sm leading-relaxed text-white placeholder:text-white/28 focus:outline-none disabled:opacity-60"
              />

              <button
                type="button"
                onClick={toggleVoiceListening}
                className={`froc-voice-button froc-voice-button--${voicePhase} flex h-10 w-10 shrink-0 items-center justify-center rounded-2xl transition-colors ${voiceEnabled ? 'text-white' : 'glass-button text-amber-300'}`}
                title={voiceEnabled ? 'Desativar conversa por voz' : 'Ativar Froc Voz'}
                aria-pressed={voiceEnabled}
                aria-label={voiceEnabled ? 'Desativar conversa por voz' : 'Ativar conversa por voz'}
              >
                <span aria-hidden="true" className="text-base">◉</span>
              </button>

              {isGenerating ? (
                <button
                  type="button"
                  onClick={() => onStopGeneration()}
                  className="flex h-10 w-10 shrink-0 items-center justify-center rounded-2xl bg-rose-500/80 hover:bg-rose-500 text-white transition-colors"
                  title="Parar geração"
                >
                  <Square className="h-4 w-4 fill-current" />
                </button>
              ) : (
                <button
                  type="button"
                  onClick={() => {
                    void handleSend();
                  }}
                  disabled={
                    isPreparingAttachment ||
                    (!inputText.trim() &&
                      attachedFiles.length === 0)
                  }
                  className="froc-gold-button flex h-10 w-10 shrink-0 items-center justify-center rounded-2xl"
                  title="Enviar mensagem"
                >
                  <Send className="h-4 w-4 stroke-[2.8]" />
                </button>
              )}
            </div>
          </div>

          <p className="mt-2 text-center text-[9px] text-white/28">
            A Froc.IA pode cometer erros. Confira informações
            importantes.
          </p>
        </div>
      </div>

      {/* Fora do estúdio: dentro dele o cabeçalho cobria o topo (e o botão de fechar) das janelas. */}
      {createPortal(<>
      <CameraScannerModal
        isOpen={isCameraOpen}
        onClose={() => setIsCameraOpen(false)}
        onCapture={(file) => {
          appendAttachment(file);
          setIsCameraOpen(false);
        }}
      />

      <VoiceRecorderModal
        isOpen={isVoiceOpen}
        onClose={() => setIsVoiceOpen(false)}
        onCaptureAudio={(file) => {
          appendAttachment(file);
          setIsVoiceOpen(false);
        }}
      />

      <CodeSnippetModal
        isOpen={isCodeOpen}
        onClose={() => setIsCodeOpen(false)}
        onAddCode={(file) => {
          appendAttachment(file);
          setIsCodeOpen(false);
        }}
      />

      <UrlImporterModal
        key={`${urlImporterType ?? 'closed-url-importer'}-${urlImporterInitialUrl}`}
        isOpen={urlImporterType !== null}
        defaultType={urlImporterType ?? 'url'}
        initialUrl={urlImporterInitialUrl}
        onClose={() => {
          setUrlImporterType(null);
          setUrlImporterInitialUrl('');
        }}
        onImport={(file) => {
          appendAttachment(file);
          setUrlImporterType(null);
          setUrlImporterInitialUrl('');
        }}
      />

      <ZipInspectorModal
        isOpen={zipForInspection !== null}
        initialFile={zipForInspection}
        onClose={() => setZipForInspection(null)}
        onConvertProject={(analysis) => {
          void handleZipConversion(analysis);
        }}
        onOpenInEditor={handleOpenZipInEditor}
        onAuditInChat={user?.role === 'admin' ? handleAuditZipInChat : undefined}
      />

      <KnowledgeBaseModal
        isOpen={isKnowledgeBaseOpen}
        onClose={() => setIsKnowledgeBaseOpen(false)}
        onSelectBaseForChat={(knowledgeBase: KnowledgeBase) => {
          const attachmentId = `knowledge-base-${knowledgeBase.id}`;

          if (
            attachedFiles.some(
              (file) =>
                file.source === 'knowledge-base' &&
                file.url === knowledgeBase.id
            )
          ) {
            setAttachmentError(
              `A Base de Conhecimento “${knowledgeBase.name}” já está anexada.`
            );
            setIsKnowledgeBaseOpen(false);
            return;
          }

          appendAttachment({
            id: attachmentId,
            name: knowledgeBase.name,
            size: 0,
            type: 'document',
            url: knowledgeBase.id,
            source: 'knowledge-base',
            status: 'ready',
            progress: 100,
            mime: 'application/x-froc-knowledge-base',
            extractedSummary: knowledgeBase.description
          });
          setIsKnowledgeBaseOpen(false);
        }}
      />
      </>, document.body)}
    </section>
  );
};
