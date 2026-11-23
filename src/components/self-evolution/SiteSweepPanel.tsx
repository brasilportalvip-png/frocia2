import React, { useEffect, useState } from 'react';
import { AlertTriangle, CheckCircle, ExternalLink, Radar, RefreshCw, SlidersHorizontal } from 'lucide-react';

interface SiteNotice {
  id: string;
  kind: 'scheduled_job' | 'external' | 'ci' | 'deploy';
  severity: 'critical' | 'warning';
  title: string;
  detail: string;
  instruction: string;
  occurrences: number;
  lastEventAt: string;
  lastSeenAt: string;
  links: string[];
}

interface Thresholds {
  minObservations: number;
  minFailures: number;
  minErrorRate: number;
}

interface SweepSummary {
  discovery?: { status?: string; createdCandidateIds?: string[]; patternsFound?: number; evidenceCount?: number; message?: string };
  notices?: { open?: number; resolved?: number; created?: number; message?: string };
  limitations?: string[];
}

const KIND_LABEL: Record<SiteNotice['kind'], string> = {
  scheduled_job: 'Tarefa agendada',
  external: 'Serviço externo',
  ci: 'Testes (CI)',
  deploy: 'Deploy',
};

function formatWhen(value: string): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString('pt-BR');
}

/**
 * Varredura completa da auto-evolução: avisos abertos, limites de detecção
 * e botão para olhar o site inteiro agora.
 */
export const SiteSweepPanel: React.FC<{
  getAuthHeader: () => Promise<Record<string, string>>;
  onChanged: () => Promise<void> | void;
}> = ({ getAuthHeader, onChanged }) => {
  const [notices, setNotices] = useState<SiteNotice[]>([]);
  const [thresholds, setThresholds] = useState<Thresholds | null>(null);
  const [draft, setDraft] = useState<Thresholds | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [message, setMessage] = useState('');
  const [failure, setFailure] = useState('');

  const load = async () => {
    setFailure('');
    try {
      const headers = await getAuthHeader();
      const [noticesRes, configRes] = await Promise.all([
        fetch('/api/admin/self-evolution/notices', { headers }),
        fetch('/api/admin/self-evolution/discovery/config', { headers }),
      ]);
      if (noticesRes.ok) setNotices(((await noticesRes.json()).notices || []) as SiteNotice[]);
      else setFailure(`Não consegui carregar os avisos (HTTP ${noticesRes.status}).`);
      if (configRes.ok) {
        const config = (await configRes.json()).thresholds as Thresholds;
        setThresholds(config);
        setDraft(config);
      }
    } catch (error) {
      setFailure(`Erro de conexão: ${error instanceof Error ? error.message : String(error)}`);
    }
  };

  useEffect(() => {
    void load();
  }, []);

  const post = async (url: string, body: unknown) => {
    const headers = { ...(await getAuthHeader()), 'Content-Type': 'application/json' };
    const response = await fetch(url, { method: 'POST', headers, body: JSON.stringify(body ?? {}) });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(String((data as { error?: string }).error || `HTTP ${response.status}`));
    return data;
  };

  const runSweep = async () => {
    setBusy('sweep');
    setMessage('');
    setFailure('');
    try {
      const result = (await post('/api/admin/self-evolution/sweep/run', {})) as SweepSummary;
      const created = result.discovery?.createdCandidateIds?.length || 0;
      const parts = [
        `Varredura concluída: ${result.discovery?.evidenceCount ?? 0} eventos analisados`,
        `${result.discovery?.patternsFound ?? 0} problemas de código encontrados`,
        `${created} tarefas novas`,
        `${result.notices?.open ?? 0} avisos abertos`,
      ];
      setMessage(parts.join(' · ') + (result.limitations?.length ? ` · Limitações: ${result.limitations.join(' ')}` : ''));
      await load();
      await onChanged();
    } catch (error) {
      setFailure(`A varredura não foi concluída: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      setBusy(null);
    }
  };

  const resolveNotice = async (id: string) => {
    setBusy(id);
    try {
      await post(`/api/admin/self-evolution/notices/${encodeURIComponent(id)}/resolve`, {});
      await load();
    } catch (error) {
      setFailure(`Não consegui marcar como resolvido: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      setBusy(null);
    }
  };

  const saveThresholds = async () => {
    if (!draft) return;
    setBusy('config');
    try {
      const data = (await post('/api/admin/self-evolution/discovery/config', draft)) as { thresholds: Thresholds };
      setThresholds(data.thresholds);
      setDraft(data.thresholds);
      setMessage('Limites de detecção salvos.');
    } catch (error) {
      setFailure(`Não consegui salvar os limites: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      setBusy(null);
    }
  };

  const setField = (field: keyof Thresholds, value: string) => {
    if (!draft) return;
    setDraft({ ...draft, [field]: field === 'minErrorRate' ? Number(value) / 100 : Number(value) });
  };

  return (
    <section className="bg-white/5 border border-white/10 rounded-2xl p-6 space-y-4">
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
        <div>
          <h3 className="text-lg font-bold flex items-center gap-2">
            <Radar className="w-5 h-5 text-cyan-400" />
            Varredura completa do site
          </h3>
          <p className="text-xs text-white/50">
            Roda sozinha às 9h e às 18h. Olha todas as rotas, tarefas agendadas, CI e deploy. Erro de código vira tarefa de correção; problema de configuração vira aviso abaixo.
          </p>
        </div>
        <div className="flex gap-2">
          <button onClick={() => void load()} disabled={busy !== null}
            className="px-3 py-2 bg-white/10 hover:bg-white/20 rounded-xl text-xs font-bold flex items-center gap-2">
            <RefreshCw className="w-3.5 h-3.5" /> Atualizar avisos
          </button>
          <button onClick={() => void runSweep()} disabled={busy !== null}
            className="px-4 py-2 bg-cyan-600/80 hover:bg-cyan-600 rounded-xl text-xs font-extrabold flex items-center gap-2">
            <Radar className={`w-4 h-4 ${busy === 'sweep' ? 'animate-pulse' : ''}`} />
            {busy === 'sweep' ? 'Varrendo...' : 'Varrer o site agora'}
          </button>
        </div>
      </div>

      {message && <div className="p-3 bg-emerald-500/10 border border-emerald-500/20 text-emerald-200 rounded-xl text-xs">{message}</div>}
      {failure && <div className="p-3 bg-rose-500/10 border border-rose-500/20 text-rose-300 rounded-xl text-xs">{failure}</div>}

      <div className="space-y-2">
        <h4 className="text-sm font-bold text-white/80">Avisos abertos ({notices.length})</h4>
        {notices.length === 0 ? (
          <p className="text-xs text-emerald-300 flex items-center gap-2"><CheckCircle className="w-4 h-4" /> Nenhum aviso aberto.</p>
        ) : notices.map((item) => (
          <div key={item.id} className={`p-4 rounded-xl border text-xs space-y-1 ${item.severity === 'critical' ? 'bg-rose-500/10 border-rose-500/30' : 'bg-amber-500/10 border-amber-500/30'}`}>
            <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2">
              <span className="font-bold flex items-center gap-2">
                <AlertTriangle className={`w-4 h-4 ${item.severity === 'critical' ? 'text-rose-400' : 'text-amber-400'}`} />
                {item.title}
                <span className="px-2 py-0.5 rounded-full bg-white/10 text-[10px] font-normal">{KIND_LABEL[item.kind] || item.kind}</span>
              </span>
              <button onClick={() => void resolveNotice(item.id)} disabled={busy !== null}
                className="px-3 py-1 bg-white/10 hover:bg-white/20 rounded-lg text-[11px] font-bold">
                {busy === item.id ? 'Salvando...' : 'Marcar como resolvido'}
              </button>
            </div>
            <p className="text-white/80">{item.detail}</p>
            <p className="text-white/90"><strong>O que fazer:</strong> {item.instruction}</p>
            <p className="text-white/40">{item.occurrences} ocorrência(s) · última em {formatWhen(item.lastEventAt)}</p>
            {item.links.map((link) => (
              <a key={link} href={link} target="_blank" rel="noreferrer" className="text-cyan-300 hover:underline inline-flex items-center gap-1">
                Abrir execução <ExternalLink className="w-3 h-3" />
              </a>
            ))}
          </div>
        ))}
      </div>

      {draft && thresholds && (
        <div className="space-y-2 border-t border-white/10 pt-4">
          <h4 className="text-sm font-bold text-white/80 flex items-center gap-2">
            <SlidersHorizontal className="w-4 h-4" /> Sensibilidade da detecção (últimas 24 h, por rota)
          </h4>
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 text-xs">
            <label className="space-y-1">
              <span className="text-white/60">Chamadas mínimas na rota</span>
              <input type="number" min={1} max={1000} value={draft.minObservations}
                onChange={(event) => setField('minObservations', event.target.value)}
                className="w-full bg-black/30 border border-white/10 rounded-lg px-3 py-2" />
            </label>
            <label className="space-y-1">
              <span className="text-white/60">Falhas mínimas (erro 5xx)</span>
              <input type="number" min={1} max={1000} value={draft.minFailures}
                onChange={(event) => setField('minFailures', event.target.value)}
                className="w-full bg-black/30 border border-white/10 rounded-lg px-3 py-2" />
            </label>
            <label className="space-y-1">
              <span className="text-white/60">Taxa mínima de erro (%)</span>
              <input type="number" min={1} max={100} value={Math.round(draft.minErrorRate * 100)}
                onChange={(event) => setField('minErrorRate', event.target.value)}
                className="w-full bg-black/30 border border-white/10 rounded-lg px-3 py-2" />
            </label>
          </div>
          <button onClick={() => void saveThresholds()} disabled={busy !== null}
            className="px-4 py-2 bg-white/10 hover:bg-white/20 rounded-xl text-xs font-bold">
            {busy === 'config' ? 'Salvando...' : 'Salvar sensibilidade'}
          </button>
          <p className="text-[10px] text-white/40">Tarefas agendadas (backup, pagamentos, reservas) geram aviso já na primeira falha.</p>
        </div>
      )}
    </section>
  );
};
