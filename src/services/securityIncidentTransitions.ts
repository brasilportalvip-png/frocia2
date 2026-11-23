export type IncidentStatus = 'open' | 'investigating' | 'contained' | 'resolved';

/** Mesmas transições aceitas pelo servidor (server/security/securityEventService.ts). */
export const INCIDENT_TRANSITIONS: Record<IncidentStatus, Array<Exclude<IncidentStatus, 'open'>>> = {
  open: ['investigating', 'contained'],
  investigating: ['contained', 'resolved'],
  contained: ['investigating', 'resolved'],
  resolved: ['investigating'],
};
