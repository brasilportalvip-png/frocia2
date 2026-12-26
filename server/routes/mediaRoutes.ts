import { Router } from 'express';
import { Readable } from 'node:stream';
import { GoogleGenAI } from '@google/genai';
import { requireAuth } from '../middlewares/requireAuth.js';
import { AuthenticatedRequest } from '../types.js';
import { SafetyService } from '../ai/safetyService.js';
import { CreditWalletService } from '../services/creditWalletService.js';
import { adminDb } from '../lib/firebaseAdmin.js';
import { saveMediaBlob, readMediaBlob } from '../lib/mediaBlobStore.js';
import { persistMediaConversation, keepVideoFile, parseConversationId } from '../services/mediaPersistence.js';
import { FeatureFlagService } from '../services/featureFlagService.js';

export const mediaRouter = Router();

type ImageAspectRatio = '1:1' | '4:3' | '16:9';
type VideoAspectRatio = '9:16' | '16:9';
type VideoQuality = 'lite' | 'fast' | 'standard';
type VideoDuration = 4 | 6 | 8;

const IMAGE_COST = 18;

const VIDEO_COSTS: Record<VideoQuality, number> = {
  lite: 30,
  fast: 46,
  standard: 120,
};

const IMAGE_MODEL =
  process.env.GEMINI_IMAGE_MODEL ||
  'gemini-3.1-flash-image';

// Os modelos Veo 3.1 "preview" foram desligados pelo Google em 22/10/2026 (o vídeo falhava
// com "models/veo-3.1-lite-generate-preview is not found"). O substituto indicado é o
// Gemini Omni Flash, pela Interactions API. A qualidade vira a resolução.
const OMNI_VIDEO_MODEL = process.env.OMNI_VIDEO_MODEL || 'gemini-omni-1.1-flash';
const VIDEO_MODELS: Record<VideoQuality, string> = {
  lite: OMNI_VIDEO_MODEL,
  fast: OMNI_VIDEO_MODEL,
  standard: OMNI_VIDEO_MODEL,
};
const VIDEO_RESOLUTION: Record<VideoQuality, '720p' | '1080p'> = {
  lite: '720p',
  fast: '720p',
  standard: '1080p',
};

/** Procura o vídeo na resposta da Interactions API (output_video, outputs ou steps). */
export function findOmniVideo(value: unknown, depth = 0): { data?: string; uri?: string; mimeType?: string } | null {
  if (!value || typeof value !== 'object' || depth > 8) return null;
  const item = value as Record<string, unknown>;
  const mime = String(item.mime_type || item.mimeType || '');
  const isVideo = item.type === 'video' || mime.startsWith('video/');
  if (isVideo && (typeof item.data === 'string' || typeof item.uri === 'string')) {
    return {
      data: typeof item.data === 'string' ? item.data : undefined,
      uri: typeof item.uri === 'string' ? item.uri : undefined,
      mimeType: mime || 'video/mp4',
    };
  }
  if (item.output_video && typeof item.output_video === 'object') {
    const found = findOmniVideo({ type: 'video', ...(item.output_video as object) }, depth + 1);
    if (found) return found;
  }
  for (const child of Object.values(item)) {
    const found = Array.isArray(child)
      ? child.map((entry) => findOmniVideo(entry, depth + 1)).find(Boolean) || null
      : findOmniVideo(child, depth + 1);
    if (found) return found;
  }
  return null;
}


function getMediaApiKey(): string {
  const apiKey = process.env.GEMINI_MEDIA_API_KEY;

  if (
    !apiKey ||
    apiKey.trim().length === 0 ||
    apiKey.includes('MY_')
  ) {
    throw new Error(
      'GEMINI_MEDIA_API_KEY não configurada no servidor.'
    );
  }

  return apiKey.trim();
}

type VideoKeyRef = 'media' | 'main';

/** Chaves que podem gerar vídeo: a de mídia primeiro, a principal como reserva. */
export function videoApiKeys(): Array<{ ref: VideoKeyRef; key: string }> {
  const valid = (v?: string) => (v && v.trim() && !v.includes('MY_') ? v.trim() : '');
  const list: Array<{ ref: VideoKeyRef; key: string }> = [];
  const media = valid(process.env.GEMINI_MEDIA_API_KEY);
  const main = valid(process.env.GEMINI_API_KEY);
  if (media) list.push({ ref: 'media', key: media });
  if (main && main !== media) list.push({ ref: 'main', key: main });
  return list;
}

/** Vídeo pronto: entra no histórico da conversa e, se veio como link temporário, é guardado. */
async function finishVideoDelivery(jobId: string, job: any, temporaryUrl: string | null): Promise<void> {
  const persisted = temporaryUrl
    ? await keepVideoFile({
        db: adminDb,
        userId: job.userId,
        jobId,
        providerUrl: temporaryUrl,
        apiKey: videoKeyFor(job.apiKeyRef),
      })
    : true;
  await persistMediaConversation({
    db: adminDb,
    userId: job.userId,
    tenantId: typeof job.tenantId === 'string' ? job.tenantId : undefined,
    conversationId: parseConversationId(job.conversationId),
    prompt: job.prompt,
    media: {
      id: jobId,
      type: 'video',
      prompt: job.prompt,
      status: 'completed',
      aspectRatio: job.aspectRatio,
      creditsSpent: job.creditsReserved || VIDEO_COSTS.lite,
      persisted,
    },
    createdAt: job.createdAt,
  });
}

function videoKeyFor(ref?: string): string {
  const found = videoApiKeys().find((k) => k.ref === ref) || videoApiKeys()[0];
  if (!found) throw new Error('GEMINI_MEDIA_API_KEY não configurada no servidor.');
  return found.key;
}

/** Erro de cobrança/projeto do Google: vale tentar a outra chave. */
export function isProviderBillingError(message: string): boolean {
  return /billing|faturamento|PERMISSION_DENIED|API_KEY_INVALID|API key not valid|has not been used in project|is disabled/i.test(String(message || ''));
}

export function friendlyVideoError(message: string): string {
  const text = String(message || '');
  if (/^O Google recusou o vídeo/.test(text)) return text;
  if (/billing/i.test(text)) {
    const state = /state (\w+)/i.exec(text)?.[1]?.toLowerCase();
    const why =
      state === 'absent'
        ? 'não tem conta de faturamento ligada'
        : state === 'closed'
          ? 'está ligado a uma conta de faturamento fechada'
          : 'está com o faturamento desativado';
    return `O Google recusou o vídeo porque o projeto Google da chave de vídeo ${why}. A geração de vídeo exige faturamento ativo: crie a chave GEMINI_MEDIA_API_KEY em um projeto com faturamento ativo (ou ative o faturamento desse projeto). Seus créditos foram devolvidos.`;
  }
  return text;
}

async function startOmniVideo(key: string, body: Record<string, unknown>): Promise<string> {
  const response = await fetch('https://generativelanguage.googleapis.com/v1beta/interactions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
    body: JSON.stringify(body),
  });
  if (!response.ok) {
    throw new Error(`O provedor de vídeo recusou o pedido: HTTP ${response.status} — ${(await response.text()).slice(0, 400)}`);
  }
  const started = (await response.json()) as { id?: string; name?: string };
  const id = started.id || started.name;
  if (!id) throw new Error('O provedor de vídeo não retornou uma operação válida.');
  return id;
}

function getGenAIClient(): GoogleGenAI {
  return new GoogleGenAI({
    apiKey: getMediaApiKey(),
  });
}

function normalizeImageAspectRatio(
  value: unknown
): ImageAspectRatio {
  if (value === '16:9' || value === '4:3') {
    return value;
  }

  return '1:1';
}

function normalizeVideoAspectRatio(
  value: unknown
): VideoAspectRatio {
  return value === '9:16' ? '9:16' : '16:9';
}

function normalizeVideoQuality(
  value: unknown
): VideoQuality {
  if (value === 'fast' || value === 'standard') {
    return value;
  }

  return 'lite';
}

function normalizeDurationSeconds(
  value: unknown
): VideoDuration {
  const parsed = Number(value);

  if (!Number.isFinite(parsed)) {
    return 8;
  }

  if (parsed <= 4) {
    return 4;
  }

  if (parsed <= 6) {
    return 6;
  }

  return 8;
}

function normalizeIdempotencyKey(
  value: unknown,
  fallback: string
): string {
  if (
    typeof value === 'string' &&
    /^[A-Za-z0-9:_-]{8,200}$/.test(value.trim())
  ) {
    return value.trim();
  }

  return fallback;
}

async function releaseVideoReservation(params: {
  userId: string;
  reservationId?: string | null;
  jobId: string;
  operation: string;
}): Promise<void> {
  if (!params.reservationId) {
    return;
  }

  await CreditWalletService.releaseReservation({
    userId: params.userId,
    reservationId: params.reservationId,
    operation: params.operation,
    idempotencyKey: `release-video-${params.jobId}`,
  }).catch((error) => {
    console.error(
      'Erro ao liberar reserva de vídeo:',
      error
    );
  });
}

async function cancelProviderVideoOperation(
  operationName: string,
  keyRef?: string
): Promise<boolean> {
  if (
    !operationName ||
    !/^[A-Za-z0-9._/-]+$/.test(operationName)
  ) {
    return false;
  }

  const normalizedOperation =
    operationName.replace(/^\/+/, '');

  const response = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/${normalizedOperation}:cancel`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': keyRef ? videoKeyFor(keyRef) : getMediaApiKey(),
      },
      body: '{}',
    }
  );

  return response.ok;
}

/**
 * POST /api/ai/media/image
 *
 * Executa geração real de imagem com Gemini 3.1 Flash Image.
 * Não cria SVG, placeholder ou resultado fictício.
 */
mediaRouter.post(
  '/image',
  requireAuth,
  async (req: AuthenticatedRequest, res) => {
    const uid = req.user!.uid;

    const {
      prompt,
      aspectRatio: requestedAspectRatio = '1:1',
      idempotencyKey,
      conversationId: requestedConversationId,
    } = req.body || {};
    const conversationId = parseConversationId(requestedConversationId);

    if (
      typeof prompt !== 'string' ||
      prompt.trim().length === 0
    ) {
      return res.status(400).json({
        error:
          'Prompt é obrigatório para geração de imagem.',
      });
    }

    if (prompt.trim().length > 5000) {
      return res.status(400).json({
        error:
          'O prompt de imagem excede o limite de 5.000 caracteres.',
      });
    }

    try {
      await FeatureFlagService.assertEnabled(
        'image_generation'
      );
    } catch {
      return res.status(503).json({
        error:
          'Geração de imagem temporariamente indisponível.',
      });
    }

    const safety = SafetyService.inspectPrompt(prompt);

    if (!safety.safe) {
      return res.status(400).json({
        error:
          safety.reason ||
          'Prompt de imagem rejeitado por segurança.',
      });
    }

    const sanitizedPrompt =
      SafetyService.sanitizeInput(prompt.trim());

    const aspectRatio = normalizeImageAspectRatio(
      requestedAspectRatio
    );

    const key = normalizeIdempotencyKey(
      idempotencyKey,
      `img-${uid}-${Date.now()}`
    );

    let reservationId: string | null = null;

    try {
      getGenAIClient();

      const reservation =
        await CreditWalletService.reserveCredits({
          userId: uid,
          amount: IMAGE_COST,
          operation: 'Reserva para geração de imagem IA',
          idempotencyKey: `res-${key}`,
        });

      reservationId = reservation.reservationId;

      const ai = getGenAIClient();

      // O modelo às vezes responde só com texto (ou com texto depois da imagem).
      // Procura a imagem em todas as saídas e tenta de novo antes de desistir.
      const pickImage = (result: any): { data: string; mime_type?: string } | null => {
        if (result?.output_image?.data) return result.output_image;
        const outputs: any[] = Array.isArray(result?.outputs) ? result.outputs : [];
        for (let index = outputs.length - 1; index >= 0; index -= 1) {
          const output = outputs[index];
          if (output?.type === 'image' && typeof output?.data === 'string' && output.data) return output;
        }
        return null;
      };
      const textOf = (result: any): string => {
        const outputs: any[] = Array.isArray(result?.outputs) ? result.outputs : [];
        return outputs.filter((output) => output?.type === 'text' && output?.text).map((output) => String(output.text)).join(' ').slice(0, 240);
      };
      const requestImage = (input: string) =>
        ai.interactions.create({
          model: IMAGE_MODEL,
          input,
          response_format: {
            type: 'image',
            mime_type: 'image/jpeg',
            aspect_ratio: aspectRatio,
            image_size: '2K',
          },
        });

      let interaction: any = await requestImage(sanitizedPrompt);
      let generatedImage = pickImage(interaction);
      let providerText = textOf(interaction);

      if (!generatedImage) {
        interaction = await requestImage(
          `Gere uma imagem. Responda somente com a imagem, sem perguntas e sem texto. Tema: ${sanitizedPrompt}`
        );
        generatedImage = pickImage(interaction);
        providerText = textOf(interaction) || providerText;
      }

      if (!generatedImage) {
        // Último recurso: API clássica com saída somente de imagem.
        try {
          const legacy: any = await ai.models.generateContent({
            model: IMAGE_MODEL,
            contents: `Gere uma imagem: ${sanitizedPrompt}`,
            config: { responseModalities: ['IMAGE'] } as any,
          });
          const parts: any[] = legacy?.candidates?.[0]?.content?.parts || [];
          const inline = parts.find((part) => part?.inlineData?.data)?.inlineData;
          if (inline?.data) generatedImage = { data: inline.data, mime_type: inline.mimeType || 'image/png' };
        } catch (legacyError) {
          console.warn('image_legacy_fallback_failed', legacyError instanceof Error ? legacyError.message : String(legacyError));
        }
      }

      const imageBytes = generatedImage?.data;

      if (!generatedImage || !imageBytes) {
        throw new Error(
          providerText
            ? `O provedor não gerou a imagem e respondeu: "${providerText}". Tente descrever a imagem de outro jeito.`
            : 'O provedor não retornou uma imagem válida. Tente descrever a imagem de outro jeito.'
        );
      }

      const mimeType =
        generatedImage.mime_type || 'image/jpeg';

      const imageDataUrl =
        `data:${mimeType};base64,${imageBytes}`;

      const docId =
        `img_${Date.now()}_${Math.random()
          .toString(36)
          .substring(2, 9)}`;

        const createdAt = new Date().toISOString();

      let storagePath: string | null = null;
      let storageStatus: string = 'temporary_browser_delivery';

      try {
        const objectPath = `media/${uid}/images/${docId}.jpg`;
        storageStatus = await saveMediaBlob(objectPath, Buffer.from(imageBytes, 'base64'), mimeType);
        storagePath = objectPath;
      } catch (storageError) {
        console.error('Falha ao guardar imagem:', storageError);
      }

      const mediaRecord = {
        id: docId,
        userId: uid,
        type: 'image',
        prompt: sanitizedPrompt,
        aspectRatio,
        resolution: '2K',
        mimeType,
        model: IMAGE_MODEL,
        status: 'completed',
        storageStatus,
        ...(storagePath ? { storagePath } : {}),
        ...(conversationId ? { conversationId } : {}),
        creditsSpent: IMAGE_COST,
        createdAt,
        updatedAt: createdAt,
      };

      if (adminDb) {
        await adminDb
          .collection('media_generations')
          .doc(docId)
          .set(mediaRecord);

        await persistMediaConversation({
          db: adminDb,
          userId: uid,
          tenantId: req.user!.tenantId,
          conversationId,
          prompt: sanitizedPrompt,
          media: {
            id: docId,
            type: 'image',
            prompt: sanitizedPrompt,
            status: 'completed',
            aspectRatio,
            creditsSpent: IMAGE_COST,
            persisted: Boolean(storagePath),
          },
          createdAt,
        });
      }

      await CreditWalletService.confirmConsumption({
        userId: uid,
        reservationId,
        amountConsumed: IMAGE_COST,
        operation: 'Geração de imagem concluída',
        idempotencyKey: `consume-${key}`,
      });

      reservationId = null;

      return res.json({
        success: true,
        media: {
          ...mediaRecord,
          url: imageDataUrl,
        },
      });
    } catch (error: any) {
      if (reservationId) {
        await CreditWalletService.releaseReservation({
          userId: uid,
          reservationId,
          operation:
            'Estorno por falha na geração de imagem',
          idempotencyKey: `release-${key}`,
        }).catch((releaseError) => {
          console.error(
            'Erro ao estornar geração de imagem:',
            releaseError
          );
        });
      }

      console.error(
        'Falha real na geração de imagem:',
        error?.message || error
      );

      return res.status(502).json({
        error:
          error?.message ||
          'O provedor não conseguiu gerar a imagem.',
      });
    }
  }
);

/**
 * POST /api/ai/media/video
 *
 * Inicia um job real no Veo 3.1 correspondente à qualidade escolhida.
 */
mediaRouter.post(
  '/video',
  requireAuth,
  async (req: AuthenticatedRequest, res) => {
    const uid = req.user!.uid;

    const {
      prompt,
      aspectRatio: requestedAspectRatio = '16:9',
      durationSeconds: requestedDuration = 8,
      quality: requestedQuality = 'lite',
      idempotencyKey,
      conversationId: requestedConversationId,
    } = req.body || {};
    const conversationId = parseConversationId(requestedConversationId);

    if (
      typeof prompt !== 'string' ||
      prompt.trim().length === 0
    ) {
      return res.status(400).json({
        error:
          'Prompt é obrigatório para geração de vídeo.',
      });
    }

    if (prompt.trim().length > 5000) {
      return res.status(400).json({
        error:
          'O prompt de vídeo excede o limite de 5.000 caracteres.',
      });
    }

    try {
      await FeatureFlagService.assertEnabled(
        'video_generation'
      );
    } catch {
      return res.status(503).json({
        error:
          'Geração de vídeo temporariamente indisponível.',
      });
    }

    const safety = SafetyService.inspectPrompt(prompt);

    if (!safety.safe) {
      return res.status(400).json({
        error:
          safety.reason ||
          'Prompt de vídeo rejeitado por segurança.',
      });
    }

    const sanitizedPrompt =
      SafetyService.sanitizeInput(prompt.trim());

    const aspectRatio = normalizeVideoAspectRatio(
      requestedAspectRatio
    );

    const durationSeconds =
      normalizeDurationSeconds(requestedDuration);

    const quality = normalizeVideoQuality(
      requestedQuality
    );

    const cost = VIDEO_COSTS[quality];
    const selectedModel = VIDEO_MODELS[quality];

    const key = normalizeIdempotencyKey(
      idempotencyKey,
      `vid-${uid}-${Date.now()}`
    );

    let reservationId: string | null = null;

    try {
      getGenAIClient();

      const reservation =
        await CreditWalletService.reserveCredits({
          userId: uid,
          amount: cost,
          operation:
            `Reserva para geração de vídeo IA (${quality})`,
          idempotencyKey: `res-${key}`,
        });

      reservationId = reservation.reservationId;

      const omniBody = {
        model: selectedModel,
        input: sanitizedPrompt,
        response_format: {
          type: 'video',
          aspect_ratio: aspectRatio,
          resolution: VIDEO_RESOLUTION[quality],
        },
        background: true,
        store: true,
      };
      let operationName = '';
      let apiKeyRef: VideoKeyRef = 'media';
      const triedKeys: VideoKeyRef[] = [];
      let lastStartError: unknown = null;
      for (const candidate of videoApiKeys()) {
        triedKeys.push(candidate.ref);
        try {
          operationName = await startOmniVideo(candidate.key, omniBody);
          apiKeyRef = candidate.ref;
          break;
        } catch (error) {
          lastStartError = error;
          if (!isProviderBillingError(error instanceof Error ? error.message : String(error))) break;
        }
      }
      if (!operationName) {
        const message = lastStartError instanceof Error ? lastStartError.message : 'GEMINI_MEDIA_API_KEY não configurada no servidor.';
        throw new Error(friendlyVideoError(message));
      }

      const jobId =
        `job_vid_${Date.now()}_${Math.random()
          .toString(36)
          .substring(2, 9)}`;

      const createdAt = new Date().toISOString();

      const jobData = {
        id: jobId,
        userId: uid,
        operationName,
        provider: 'omni_interactions',
        apiKeyRef,
        triedKeys,
        omniBody,
        type: 'video',
        prompt: sanitizedPrompt,
        ...(conversationId ? { conversationId } : {}),
        tenantId: req.user!.tenantId || null,
        aspectRatio,
        durationSeconds,
        quality,
        model: selectedModel,
        status: 'processing',
        progress: 10,
        pollFailures: 0,
        reservationId,
        creditsReserved: cost,
        createdAt,
        updatedAt: createdAt,
      };

      if (!adminDb) {
        throw new Error(
          'Banco de dados indisponível para registrar o job de vídeo.'
        );
      }

      await adminDb
        .collection('media_jobs')
        .doc(jobId)
        .set(jobData);

      return res.status(202).json({
        success: true,
        jobId,
        status: 'processing',
        progress: 10,
        quality,
        model: selectedModel,
        durationSeconds,
        aspectRatio,
        creditsReserved: cost,
      });
    } catch (error: any) {
      if (reservationId) {
        await CreditWalletService.releaseReservation({
          userId: uid,
          reservationId,
          operation:
            'Estorno por falha ao iniciar geração de vídeo',
          idempotencyKey: `release-${key}`,
        }).catch((releaseError) => {
          console.error(
            'Erro ao estornar reserva de vídeo:',
            releaseError
          );
        });
      }

      console.error(
        'Falha real ao iniciar vídeo:',
        error?.message || error
      );

      return res.status(502).json({
        error:
          error?.message ||
          'O provedor não conseguiu iniciar o vídeo.',
      });
    }
  }
);

/**
 * GET /api/ai/media/video/:jobId
 *
 * Consulta uma operação real do Veo.
 */
mediaRouter.get(
  '/video/:jobId',
  requireAuth,
  async (req: AuthenticatedRequest, res) => {
    const uid = req.user!.uid;
    const { jobId } = req.params;

    if (!adminDb) {
      return res.status(503).json({
        error: 'Banco de dados indisponível.',
      });
    }

    const docRef = adminDb
      .collection('media_jobs')
      .doc(jobId);

    const snapshot = await docRef.get();

    if (!snapshot.exists) {
      return res.status(404).json({
        error: 'Job de vídeo não encontrado.',
      });
    }

    const job = snapshot.data()!;

    if (
      job.userId !== uid &&
      req.user!.role !== 'admin'
    ) {
      return res.status(403).json({
        error: 'Acesso não autorizado ao job de vídeo.',
      });
    }

    if (job.status === 'processing' && job.provider === 'omni_interactions') {
      try {
        const pollResponse = await fetch(
          `https://generativelanguage.googleapis.com/v1beta/interactions/${encodeURIComponent(String(job.operationName))}`,
          { method: 'GET', headers: { 'x-goog-api-key': videoKeyFor(job.apiKeyRef) } }
        );
        if (!pollResponse.ok) {
          throw new Error(`Falha ao consultar o vídeo: HTTP ${pollResponse.status} — ${(await pollResponse.text()).slice(0, 300)}`);
        }
        const interaction = await pollResponse.json() as Record<string, unknown> & { status?: string; error?: { message?: string } };
        const status = String(interaction.status || '').toLowerCase();
        const providerMessage = interaction.error?.message || '';
        const tried: string[] = Array.isArray(job.triedKeys) ? job.triedKeys : [job.apiKeyRef || 'media'];
        const alternate = videoApiKeys().find((k) => !tried.includes(k.ref));
        let retried = false;
        if ((interaction.error || /fail/.test(status)) && isProviderBillingError(providerMessage) && alternate && job.omniBody) {
          try {
            const newOperation = await startOmniVideo(alternate.key, job.omniBody);
            const retriedAt = new Date().toISOString();
            const nextTried = [...tried, alternate.ref];
            await docRef.update({ operationName: newOperation, apiKeyRef: alternate.ref, triedKeys: nextTried, progress: 10, updatedAt: retriedAt });
            job.operationName = newOperation;
            job.apiKeyRef = alternate.ref;
            job.triedKeys = nextTried;
            job.updatedAt = retriedAt;
            retried = true;
          } catch {
            retried = false;
          }
        }
        if (retried) {
          // seguiu com a outra chave; o próximo polling acompanha
        } else if (interaction.error || /fail|cancel|expired/.test(status)) {
          const failedAt = new Date().toISOString();
          await releaseVideoReservation({
            userId: job.userId,
            reservationId: job.reservationId,
            jobId,
            operation: 'Estorno após falha na geração de vídeo',
          });
          const message = friendlyVideoError(interaction.error?.message || `O provedor informou "${status}" na geração do vídeo.`);
          await docRef.update({ status: 'failed', progress: 0, error: message, failedAt, updatedAt: failedAt });
          job.status = 'failed';
          job.progress = 0;
          job.error = message;
          job.updatedAt = failedAt;
        } else if (status === 'completed') {
          const video = findOmniVideo(interaction);
          if (!video) throw new Error('A geração terminou sem retornar um vídeo.');
          const completedAt = new Date().toISOString();
          let storagePath: string | null = null;
          let videoUrl: string | null = video.uri || null;
          let videoStorage: string | null = null;
          if (video.data) {
            storagePath = `media/${job.userId}/videos/${jobId}.mp4`;
            // O vídeo já foi gerado (e pago ao Google): guarda no Storage ou, se ele recusar, no Firestore.
            videoStorage = await saveMediaBlob(storagePath, Buffer.from(video.data, 'base64'), video.mimeType || 'video/mp4');
            videoUrl = null;
          }
          await docRef.update({
            status: 'completed',
            progress: 100,
            ...(videoUrl ? { videoUrl } : {}),
            ...(storagePath ? { storagePath } : {}),
            ...(videoStorage ? { videoStorage } : {}),
            completedAt,
            updatedAt: completedAt,
          });
          await CreditWalletService.confirmConsumption({
            userId: job.userId,
            reservationId: job.reservationId,
            amountConsumed: job.creditsReserved || VIDEO_COSTS.lite,
            operation: `Geração de vídeo concluída (${job.quality || 'lite'})`,
            idempotencyKey: `consume-video-${jobId}`,
          });
          await adminDb.collection('media_generations').doc(jobId).set({
            id: jobId,
            userId: job.userId,
            type: 'video',
            prompt: job.prompt,
            ...(videoUrl ? { url: videoUrl } : {}),
            ...(storagePath ? { storagePath } : {}),
            aspectRatio: job.aspectRatio,
            quality: job.quality || 'lite',
            model: job.model,
            status: 'completed',
            storageStatus: storagePath ? (videoStorage || 'private_bucket') : 'temporary_provider_delivery',
            creditsSpent: job.creditsReserved || VIDEO_COSTS.lite,
            createdAt: job.createdAt,
            completedAt,
            updatedAt: completedAt,
          });
          await finishVideoDelivery(jobId, job, videoUrl);
          job.status = 'completed';
          job.progress = 100;
          job.videoUrl = videoUrl;
          job.storagePath = storagePath;
          job.updatedAt = completedAt;
        } else {
          const nextProgress = Math.min(90, Number(job.progress || 10) + 10);
          await docRef.update({ progress: nextProgress, pollFailures: 0, updatedAt: new Date().toISOString() });
          job.progress = nextProgress;
        }
      } catch (error: any) {
        const pollFailures = Number(job.pollFailures || 0) + 1;
        console.warn(`Falha ${pollFailures} ao consultar vídeo ${jobId}:`, error?.message || error);
        if (pollFailures >= 3) {
          const failedAt = new Date().toISOString();
          await releaseVideoReservation({
            userId: job.userId,
            reservationId: job.reservationId,
            jobId,
            operation: 'Estorno após falha definitiva na geração de vídeo',
          });
          await docRef.update({ status: 'failed', progress: 0, pollFailures, error: error?.message || 'Falha ao consultar geração de vídeo.', failedAt, updatedAt: failedAt });
          job.status = 'failed';
          job.progress = 0;
          job.error = error?.message || 'Falha ao consultar geração de vídeo.';
          job.updatedAt = failedAt;
        } else {
          await docRef.update({ pollFailures, updatedAt: new Date().toISOString() });
        }
      }
    }

    if (job.status === 'processing' && job.provider !== 'omni_interactions') {
      try {
        


const normalizedOperationName = String(
  job.operationName
).replace(/^\/+/, '');

const operationResponse = await fetch(
  `https://generativelanguage.googleapis.com/v1beta/${normalizedOperationName}`,
  {
    method: 'GET',
    headers: {
      'x-goog-api-key': getMediaApiKey(),
    },
  }
);

if (!operationResponse.ok) {
  const providerError =
    await operationResponse.text();

  throw new Error(
    `Falha ao consultar operação do vídeo: HTTP ${operationResponse.status} — ${providerError}`
  );
}

const operation = await operationResponse.json() as {
  done?: boolean;
  response?: {
  generatedVideos?: Array<{
    video?: {
      uri?: string;
    };
  }>;
  generateVideoResponse?: {
    generatedSamples?: Array<{
      video?: {
        uri?: string;
      };
    }>;
  };
};
  error?: {
    code?: number;
    message?: string;
    status?: string;
  };
};

if (operation.error) {
  throw new Error(
    operation.error.message ||
    'O provedor informou falha na geração do vídeo.'
  );
}




        if (operation.done) {
          const videoUri =
  operation.response
    ?.generateVideoResponse
    ?.generatedSamples?.[0]
    ?.video?.uri ||
  operation.response
    ?.generatedVideos?.[0]
    ?.video?.uri;

          if (!videoUri) {
            throw new Error(
              'A operação terminou sem retornar um vídeo válido.'
            );
          }

          const completedAt =
            new Date().toISOString();

          await docRef.update({
            status: 'completed',
            progress: 100,
            videoUrl: videoUri,
            completedAt,
            updatedAt: completedAt,
          });

          await CreditWalletService.confirmConsumption({
            userId: job.userId,
            reservationId: job.reservationId,
            amountConsumed:
              job.creditsReserved ||
              VIDEO_COSTS.lite,
            operation:
              `Geração de vídeo concluída (${job.quality || 'lite'})`,
            idempotencyKey:
              `consume-video-${jobId}`,
          });

          await adminDb
            .collection('media_generations')
            .doc(jobId)
            .set({
              id: jobId,
              userId: job.userId,
              type: 'video',
              prompt: job.prompt,
              url: videoUri,
              aspectRatio: job.aspectRatio,
              durationSeconds: job.durationSeconds,
              quality: job.quality || 'lite',
              model: job.model,
              status: 'completed',
              storageStatus:
                'temporary_provider_delivery',
              creditsSpent:
                job.creditsReserved ||
                VIDEO_COSTS.lite,
              createdAt: job.createdAt,
              completedAt,
              updatedAt: completedAt,
            });

          await finishVideoDelivery(jobId, job, videoUri);

          job.status = 'completed';
          job.progress = 100;
          job.videoUrl = videoUri;
          job.updatedAt = completedAt;
        } else {
          const currentProgress =
            Number(job.progress || 10);

          const nextProgress = Math.min(
            90,
            currentProgress + 10
          );

          await docRef.update({
            progress: nextProgress,
            pollFailures: 0,
            updatedAt: new Date().toISOString(),
          });

          job.progress = nextProgress;
        }
      } catch (error: any) {
        const pollFailures =
          Number(job.pollFailures || 0) + 1;

        console.warn(
          `Falha ${pollFailures} ao consultar vídeo ${jobId}:`,
          error?.message || error
        );

        if (pollFailures >= 3) {
          const failedAt = new Date().toISOString();

          await releaseVideoReservation({
            userId: job.userId,
            reservationId: job.reservationId,
            jobId,
            operation:
              'Estorno após falha definitiva na geração de vídeo',
          });

          await docRef.update({
            status: 'failed',
            progress: 0,
            pollFailures,
            error:
              error?.message ||
              'Falha ao consultar geração de vídeo.',
            failedAt,
            updatedAt: failedAt,
          });

          job.status = 'failed';
          job.progress = 0;
          job.error =
            error?.message ||
            'Falha ao consultar geração de vídeo.';
          job.updatedAt = failedAt;
        } else {
          await docRef.update({
            pollFailures,
            updatedAt: new Date().toISOString(),
          });
        }
      }
    }

    return res.json({
      jobId: job.id,
      status: job.status,
      progress: Number(job.progress || 0),
      videoUrl: null,
      quality: job.quality || 'lite',
      model: job.model || null,
      durationSeconds:
        Number(job.durationSeconds || 0),
      aspectRatio: job.aspectRatio || '16:9',
      creditsReserved:
        Number(job.creditsReserved || 0),
      error: job.error ? friendlyVideoError(String(job.error)) : null,
      createdAt: job.createdAt,
      updatedAt: job.updatedAt,
    });
  }
);





/**
 * GET /api/ai/media/video/:jobId/content
 *
 * Entrega o MP4 pelo backend sem expor a chave ou a URL privada do Google.
 */
mediaRouter.get(
  '/video/:jobId/content',
  requireAuth,
  async (req: AuthenticatedRequest, res) => {
    const uid = req.user!.uid;
    const { jobId } = req.params;

    if (!adminDb) {
      return res.status(503).json({
        error: 'Banco de dados indisponível.',
      });
    }

    const snapshot = await adminDb
      .collection('media_jobs')
      .doc(jobId)
      .get();

    if (!snapshot.exists) {
      return res.status(404).json({
        error: 'Job de vídeo não encontrado.',
      });
    }

    const job = snapshot.data()!;

    if (
      job.userId !== uid &&
      req.user!.role !== 'admin'
    ) {
      return res.status(403).json({
        error: 'Acesso não autorizado ao vídeo.',
      });
    }

    if (
      job.status === 'completed' &&
      typeof job.storagePath === 'string' &&
      job.storagePath === `media/${job.userId}/videos/${jobId}.mp4`
    ) {
      try {
        const stored = await readMediaBlob(job.storagePath, job.videoStorage);
        if (!stored) return res.status(404).json({ error: 'Vídeo não encontrado.' });
        const videoBytes = stored.bytes;
        res.setHeader('Content-Type', 'video/mp4');
        res.setHeader('Cache-Control', 'private, no-store');
        res.setHeader('X-Content-Type-Options', 'nosniff');
        return res.send(videoBytes);
      } catch (error) {
        console.error('Falha ao recuperar vídeo:', error);
        return res.status(503).json({ error: 'Não foi possível recuperar o vídeo.' });
      }
    }

    if (
      job.status !== 'completed' ||
      typeof job.videoUrl !== 'string' ||
      !job.videoUrl
    ) {
      return res.status(409).json({
        error: 'O vídeo ainda não está disponível.',
      });
    }

    let providerUrl: URL;

    try {
      providerUrl = new URL(job.videoUrl);
    } catch {
      return res.status(502).json({
        error:
          'O provedor retornou uma URL de vídeo inválida.',
      });
    }

    if (
      providerUrl.protocol !== 'https:' ||
      providerUrl.hostname !==
        'generativelanguage.googleapis.com' ||
      !providerUrl.pathname.startsWith(
        '/v1beta/files/'
      )
    ) {
      return res.status(502).json({
        error: 'A origem do vídeo não é permitida.',
      });
    }

    try {
      const providerResponse = await fetch(
        providerUrl,
        {
          method: 'GET',
          headers: {
            'x-goog-api-key': videoKeyFor(job.apiKeyRef),
          },
        }
      );

      if (
        !providerResponse.ok ||
        !providerResponse.body
      ) {
        const providerError =
          await providerResponse.text();

        return res.status(502).json({
          error:
            `Não foi possível baixar o vídeo do provedor: HTTP ${providerResponse.status} — ${providerError}`,
        });
      }

      res.status(200);

      res.setHeader(
        'Content-Type',
        providerResponse.headers.get(
          'content-type'
        ) || 'video/mp4'
      );

      res.setHeader(
        'Content-Disposition',
        `inline; filename="frocia-video-${jobId}.mp4"`
      );

      res.setHeader(
        'Cache-Control',
        'private, no-store, max-age=0'
      );

      res.setHeader(
        'X-Content-Type-Options',
        'nosniff'
      );

      const contentLength =
        providerResponse.headers.get(
          'content-length'
        );

      if (contentLength) {
        res.setHeader(
          'Content-Length',
          contentLength
        );
      }

      const stream = Readable.fromWeb(
        providerResponse.body as any
      );

      stream.on('error', (error) => {
        console.error(
          `Falha ao transmitir vídeo ${jobId}:`,
          error
        );

        if (!res.headersSent) {
          res.status(502).json({
            error:
              'Falha durante a transmissão do vídeo.',
          });
        } else {
          res.destroy(error as Error);
        }
      });

      stream.pipe(res);
      return;
    } catch (error: any) {
      console.error(
        `Erro ao entregar vídeo ${jobId}:`,
        error?.message || error
      );

      if (!res.headersSent) {
        return res.status(502).json({
          error:
            'Não foi possível entregar o vídeo neste momento.',
        });
      }

      return res.end();
    }
  }
);





/**
 * POST /api/ai/media/video/:jobId/cancel
 *
 * Só devolve os créditos se o provedor confirmar o cancelamento.
 */
mediaRouter.post(
  '/video/:jobId/cancel',
  requireAuth,
  async (req: AuthenticatedRequest, res) => {
    const uid = req.user!.uid;
    const { jobId } = req.params;

    if (!adminDb) {
      return res.status(503).json({
        error: 'Banco de dados indisponível.',
      });
    }

    const docRef = adminDb
      .collection('media_jobs')
      .doc(jobId);

    const snapshot = await docRef.get();

    if (!snapshot.exists) {
      return res.status(404).json({
        error: 'Job de vídeo não encontrado.',
      });
    }

    const job = snapshot.data()!;

    if (
      job.userId !== uid &&
      req.user!.role !== 'admin'
    ) {
      return res.status(403).json({
        error: 'Acesso negado.',
      });
    }

    if (
      job.status === 'completed' ||
      job.status === 'cancelled' ||
      job.status === 'failed'
    ) {
      return res.json({
        success: true,
        status: job.status,
        message: 'O job já foi finalizado.',
      });
    }

    let providerCancelled = false;

    try {
      providerCancelled =
        await cancelProviderVideoOperation(
          job.provider === 'omni_interactions'
            ? `interactions/${job.operationName}`
            : job.operationName,
          job.provider === 'omni_interactions' ? job.apiKeyRef : undefined
        );
    } catch (error: any) {
      console.warn(
        'O provedor recusou o cancelamento do vídeo:',
        error?.message || error
      );
    }

    if (!providerCancelled) {
      return res.status(409).json({
        success: false,
        status: 'processing',
        message:
          'O provedor não confirmou o cancelamento. A geração continuará e os créditos não foram devolvidos para evitar prejuízo financeiro.',
      });
    }

    await releaseVideoReservation({
      userId: job.userId,
      reservationId: job.reservationId,
      jobId,
      operation:
        'Estorno após cancelamento confirmado pelo provedor',
    });

    const updatedAt = new Date().toISOString();

    await docRef.set(
      {
        status: 'cancelled',
        progress: 0,
        providerCancelled: true,
        cancelledAt: updatedAt,
        updatedAt,
      },
      {
        merge: true,
      }
    );

    return res.json({
      success: true,
      status: 'cancelled',
      message:
        'Renderização cancelada e créditos devolvidos.',
    });
  }
);

/**
 * GET /api/ai/media/history
 */
mediaRouter.get(
  '/history',
  requireAuth,
  async (req: AuthenticatedRequest, res) => {
    const uid = req.user!.uid;

    if (!adminDb) {
      return res.status(503).json({
        error: 'Banco de dados indisponível.',
      });
    }

    try {
      const snapshot = await adminDb
        .collection('media_generations')
        .where('userId', '==', uid)
        .limit(50)
        .get();

      const items = snapshot.docs
        .map((document) => document.data())
        .sort(
          (first, second) =>
            new Date(second.createdAt).getTime() -
            new Date(first.createdAt).getTime()
        );

      return res.json({
        items,
      });
    } catch (error: any) {
      console.error(
        'Erro ao carregar histórico de mídia:',
        error?.message || error
      );

      return res.status(500).json({
        error:
          'Não foi possível carregar o histórico de mídia.',
      });
    }
  }
);
/**
 * GET /api/ai/media/image/:id/content
 * Recupera imagem privada do próprio usuário.
 */
mediaRouter.get(
  '/image/:id/content',
  requireAuth,
  async (req: AuthenticatedRequest, res) => {
    const uid = req.user!.uid;
    const { id } = req.params;

    if (!/^img_\d+_[a-z0-9]+$/.test(id)) {
      return res.status(404).json({
        error: 'Imagem não encontrada.',
      });
    }

    try {
      const snapshot = await adminDb
        .collection('media_generations')
        .doc(id)
        .get();

      const media = snapshot.data();
      const expectedPath = `media/${uid}/images/${id}.jpg`;

      if (
        media?.userId !== uid ||
        media?.type !== 'image' ||
        !['private_bucket', 'firestore_chunks'].includes(media?.storageStatus) ||
        media?.storagePath !== expectedPath
      ) {
        return res.status(404).json({
          error: 'Imagem não encontrada ou indisponível.',
        });
      }

      const stored = await readMediaBlob(expectedPath, media.storageStatus);
      if (!stored) {
        return res.status(404).json({ error: 'Imagem não encontrada ou indisponível.' });
      }
      const imageBytes = stored.bytes;

      res.setHeader(
        'Content-Type',
        media.mimeType === 'image/png'
          ? 'image/png'
          : 'image/jpeg'
      );
      res.setHeader('Cache-Control', 'private, no-store');
      res.setHeader('X-Content-Type-Options', 'nosniff');

      return res.send(imageBytes);
    } catch (error) {
      console.error('Falha ao recuperar imagem:', error);

      return res.status(503).json({
        error: 'Não foi possível recuperar a imagem.',
      });
    }
  }
);