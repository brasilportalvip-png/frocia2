import React, { useCallback, useEffect, useState } from 'react';
import { AlertTriangle, CheckCircle2, Loader2, RefreshCw, ShieldAlert } from 'lucide-react';
import { apiClient } from '../services/apiClient';
import { INCIDENT_TRANSITIONS, type IncidentStatus } from '../services/securityIncidentTransitions';

type IncidentSeverity = 'low' | 'medium' | 'high' | 'critical';

export interface SecurityIncidentView {
  incidentId: string;
  category: string;
  severity: IncidentSeverity;
  status: IncidentStatus;
  eventCount: number;
  firstSeenAt: string;
  lastSeenAt: string;
  lastCorrelationId: string;
  resolutionSummary: string | null;
  playbook: string;
}

const STATUS_LABEL: Record<IncidentStatus, string> = {
  open: 'Aberto',
  investigating: 'Investigando',
  contained: 'Contido',
  resolved: 'Resolvido',
};

const ACTION_LABEL: Record<Exclude<IncidentStatus, 'open'>, string> = {
  investigating: 'Investigar',
  contained: 'Marcar contido',
  resolved: 'Resolver',
};

const SEVERITY_STYLE: Record<IncidentSeverity, string> = {
  low: 'bg-slate-500/20 text-slate-200',
  medium: 'bg-amber-500/20 text-amber-200',
  high: 'bg-orange-500/25 text-orange-200',
  critical: 'bg-red-500/30 text-red-100',
};

const SEVERITY_LABEL: Record<IncidentSeverity, string> = {
  low: 'Baixa',
  medium: 'Média',
  high: 'Alta',
  critical: 'Crítica',
};

const CATEGORY_LABEL: Record<string, string> = {
  authentication_failure: 'Falha de login/token',
  authorization_failure: 'Acesso negado (sem permissão)',
  cross_site_mutation: 'Tentativa de outro site alterar dados',
  invalid_content_type: 'Requisição em formato inválido',
  unsafe_payload: 'Conteúdo malicioso bloqueado',
  rate_limit: 'Excesso de requisições',
  prompt_injection: 'Tentativa de manipular a IA',
  secret_exposure_attempt: 'Tentativa de expor segredos',
  provider_integrity_failure: 'Falha de integridade do provedor',
};

function formatDate(value: string): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString('pt-BR');
}

export const SecurityIncidentsPanel: React.FC = () => {
  const [incidents, setIncidents] = useState<SecurityIncidentView[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [showResolved, setShowResolved] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await apiClient<{ incidents: SecurityIncidentView[] }>('/api/admin/security/incidents?limit=100');
      setIncidents(Array.isArray(res.incidents) ? res.incidents : []);
    } catch (loadError) {
      setError(loadError instanceof Error ? loadError.message : 'Não foi possível carregar os incidentes.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const transition = async (incident: SecurityIncidentView, status: Exclude<IncidentStatus, 'open'>) => {
    let resolutionSummary: string | undefined;
    if (status === 'resolved') {
      const answer = window.prompt('Resumo da resolução (obrigatório para resolver):', incident.resolutionSummary || '');
      if (answer === null) return;
      resolutionSummary = answer.trim().slice(0, 2000);
      if (!resolutionSummary) {
        setError('Para resolver, descreva o que foi feito.');
        return;
      }
    }
    setBusyId(incident.incidentId);
    setError(null);
    try {
      const res = await apiClient<{ incident: SecurityIncidentView }>(
        `/api/admin/security/incidents/${encodeURIComponent(incident.incidentId)}/transition`,
        { method: 'POST', body: JSON.stringify({ status, ...(resolutionSummary ? { resolutionSummary } : {}) }) }
      );
      setIncidents((current) => current.map((item) => (item.incidentId === incident.incidentId ? { ...item, ...res.incident } : item)));
    } catch (transitionError) {
      setError(transitionError instanceof Error ? transitionError.message : 'Não foi possível atualizar o incidente.');
    } finally {
      setBusyId(null);
    }
  };

  const visible = incidents.filter((incident) => showResolved || incident.status !== 'resolved');
  const openCount = incidents.filter((incident) => incident.status !== 'resolved').length;

  return (
    <div className="p-6 rounded-[32px] glass-panel border border-white/15 space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h3 className="text-lg font-bold">Auditoria e incidentes de segurança</h3>
          <p className="text-xs text-white/60">
            Eventos reais registrados pelo servidor (logins recusados, acessos negados, requisições bloqueadas), agrupados por incidente.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <label className="flex items-center gap-1.5 text-xs text-white/70">
            <input type="checkbox" checked={showResolved} onChange={(event) => setShowResolved(event.target.checked)} />
            Mostrar resolvidos
          </label>
          <button
            type="button"
            onClick={() => void load()}
            disabled={loading}
            className="flex items-center gap-1.5 rounded-xl border border-white/15 px-3 py-1.5 text-xs font-bold text-white/80 hover:bg-white/10 disabled:opacity-40"
          >
            {loading ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <RefreshCw className="h-3.5 w-3.5" />}
            Atualizar
          </button>
        </div>
      </div>

      {error && (
        <p role="alert" className="flex items-start gap-2 rounded-2xl border border-red-400/25 bg-red-500/10 p-3 text-sm text-red-200">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" /> {error}
        </p>
      )}

      {!loading && !error && (
        <p className="text-xs text-white/60">{openCount === 0 ? 'Nenhum incidente em aberto.' : `${openCount} incidente(s) em aberto.`}</p>
      )}

      {loading && incidents.length === 0 ? (
        <div className="flex items-center gap-2 text-sm text-white/60"><Loader2 className="h-4 w-4 animate-spin" /> Carregando incidentes...</div>
      ) : visible.length === 0 && !error ? (
        <div className="flex items-center gap-2 rounded-2xl border border-emerald-400/20 bg-emerald-500/10 p-4 text-sm text-emerald-100">
          <CheckCircle2 className="h-4 w-4" /> Tudo tranquilo: nenhum incidente {showResolved ? 'registrado' : 'em aberto'}.
        </div>
      ) : (
        <ul className="space-y-2">
          {visible.map((incident) => (
            <li key={incident.incidentId} className="space-y-2 rounded-2xl border border-white/10 bg-white/5 p-4 text-xs">
              <div className="flex flex-wrap items-center gap-2">
                <ShieldAlert className="h-4 w-4 text-pink-300" aria-hidden="true" />
                <span className="font-bold text-white">{CATEGORY_LABEL[incident.category] || incident.category}</span>
                <span className={`rounded-full px-2 py-0.5 text-[10px] font-bold ${SEVERITY_STYLE[incident.severity] || SEVERITY_STYLE.low}`}>
                  {SEVERITY_LABEL[incident.severity] || incident.severity}
                </span>
                <span className="rounded-full bg-white/10 px-2 py-0.5 text-[10px] font-bold text-white/80">{STATUS_LABEL[incident.status] || incident.status}</span>
                <span className="text-white/50">{incident.eventCount} evento(s)</span>
              </div>
              <p className="text-white/60">
                Primeiro: {formatDate(incident.firstSeenAt)} · Último: {formatDate(incident.lastSeenAt)} · Correlação: <span className="font-mono">{incident.lastCorrelationId}</span>
              </p>
              {incident.playbook && <p className="text-white/50">Procedimento: {incident.playbook}</p>}
              {incident.resolutionSummary && <p className="text-emerald-200">Resolução: {incident.resolutionSummary}</p>}
              <div className="flex flex-wrap gap-2">
                {(INCIDENT_TRANSITIONS[incident.status] || []).map((next) => (
                  <button
                    key={next}
                    type="button"
                    onClick={() => void transition(incident, next)}
                    disabled={busyId === incident.incidentId}
                    className="rounded-lg border border-white/15 px-2.5 py-1 text-[11px] font-bold text-white/85 hover:bg-white/10 disabled:opacity-40"
                  >
                    {busyId === incident.incidentId ? 'Salvando...' : ACTION_LABEL[next]}
                  </button>
                ))}
              </div>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
};

export default SecurityIncidentsPanel;
