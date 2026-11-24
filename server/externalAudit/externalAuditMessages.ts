/**
 * Textos que o Froc IA escreve na conversa durante a auditoria.
 * Só relatam o que o executor realmente fez (nada é inventado ou presumido).
 */
export interface AuditCheckSummary { id: string; command: string; passed: boolean; skipped?: boolean; exitCode: number | null; excerpt?: string }
export interface AuditFindingSummary { id: string; severity: 'critica' | 'alta' | 'media' | 'baixa'; category: string; file: string | null; line: number | null; title: string; evidence?: string; recommendation?: string }

const SEVERITY = { critica: '🔴 Crítica', alta: '🟠 Alta', media: '🟡 Média', baixa: '⚪ Baixa' } as const;

function checkLine(check: AuditCheckSummary): string {
  if (check.skipped) return `- \`${check.command}\` — não rodou (a instalação falhou)`;
  return `- \`${check.command}\` — ${check.passed ? '✅ passou' : `❌ falhou (código ${check.exitCode})`}`;
}

function excerptBlock(checks: AuditCheckSummary[]): string {
  const failing = checks.filter(c => !c.passed && !c.skipped && c.excerpt).slice(0, 2);
  return failing.map(c => `\n\nSaída de \`${c.command}\` (final):\n\`\`\`\n${String(c.excerpt).slice(-1200)}\n\`\`\``).join('');
}

export function formatAuditEvent(event: Record<string, any>): string | null {
  switch (event?.type) {
    case 'source': {
      const where = event.baseSha ? ` (branch \`${event.defaultBranch || 'padrão'}\`, commit \`${String(event.baseSha).slice(0, 7)}\`)` : '';
      const checks = Array.isArray(event.checks) && event.checks.length
        ? `Vou rodar: ${event.checks.map((c: string) => `\`${c}\``).join(', ')}.`
        : 'Este projeto não tem package.json na raiz, então não há instalação/testes automáticos; vou analisar o código.';
      return `📥 Baixei **${event.sourceLabel}**${where}: ${event.fileCount} arquivos. ${checks}`;
    }
    case 'checks_before': {
      const checks = (event.checks || []) as AuditCheckSummary[];
      if (!checks.length) return null;
      const failing = checks.filter(c => !c.passed && !c.skipped).length;
      return `🧪 **Antes de mexer em qualquer coisa:**\n${checks.map(checkLine).join('\n')}\n\n${failing ? `${failing} verificação(ões) falhando. Agora a IA está lendo o código e as saídas para achar as causas.` : 'Tudo passou. Agora a IA está lendo o código para achar defeitos que os testes não pegam.'}${excerptBlock(checks)}`;
    }
    case 'findings': {
      const findings = (event.findings || []) as AuditFindingSummary[];
      if (!findings.length) return `🔍 ${event.summary || ''}\n\nNão achei defeitos com evidência suficiente para corrigir.`;
      const top = findings.slice(0, 12).map(f => `- ${SEVERITY[f.severity]} · ${f.title}${f.file ? ` — \`${f.file}${f.line ? `:${f.line}` : ''}\`` : ''}`);
      const more = findings.length > 12 ? `\n- …e mais ${findings.length - 12} (todos vão na descrição do Pull Request).` : '';
      return `🔍 **Achei ${findings.length} problema(s):**\n${top.join('\n')}${more}\n\n${event.summary || ''}\n\nComeçando as correções.`;
    }
    case 'round': {
      const files = Array.isArray(event.files) && event.files.length ? ` Arquivos: ${event.files.slice(0, 10).map((f: string) => `\`${f}\``).join(', ')}.` : '';
      const checks = Array.isArray(event.checks) && event.checks.length ? `\n${(event.checks as AuditCheckSummary[]).map(checkLine).join('\n')}` : '';
      if (event.accepted) return `🛠️ **Rodada ${event.round} de correção aceita:** ${event.message}.${files}\nRodei tudo de novo:${checks}`;
      return `↩️ **Rodada ${event.round} descartada:** ${event.message}.${files}${checks ? `\nResultado que me fez desfazer:${checks}` : ''}`;
    }
    default:
      return null;
  }
}

export function formatAuditStarted(label: string, dispatchOk: boolean, dispatchMessage: string): string {
  return [
    `Certo. Vou fazer a auditoria completa de **${label}**, do mesmo jeito que um engenheiro faria:`,
    '1. baixar o projeto no executor isolado (sem nenhuma chave do Froc IA);',
    '2. instalar e rodar tipos, lint, testes e build;',
    '3. achar os erros com evidência;',
    '4. corrigir e rodar tudo de novo — correção que quebra algo é desfeita;',
    '5. abrir o Pull Request para você só clicar em Merge.',
    '',
    dispatchOk
      ? 'Já acionei o executor. Vou escrevendo o andamento aqui nesta conversa.'
      : `O pedido está na fila, mas não consegui acionar o executor agora (${dispatchMessage}). Ele roda sozinho de hora em hora e eu escrevo aqui quando começar.`,
  ].join('\n');
}

export function formatAuditFinished(input: {
  label: string; prUrl: string | null; prNumber: number | null; changedFiles: string[]; verified: boolean;
  checksAfter: AuditCheckSummary[]; findingsCount: number; prError?: string | null;
}): string {
  if (!input.changedFiles.length) {
    return `✅ **Auditoria de ${input.label} concluída.** Nenhuma correção automática passou nas verificações, então não abri Pull Request. Os ${input.findingsCount} achado(s) estão listados acima para correção manual.`;
  }
  const tested = input.verified
    ? `Testado no executor isolado depois das correções:\n${input.checksAfter.map(checkLine).join('\n')}`
    : 'Este projeto não tem testes automáticos que eu consiga rodar: **revise o PR com atenção** antes do merge.';
  if (!input.prUrl) {
    return `⚠️ **Auditoria de ${input.label} concluída, mas não consegui abrir o Pull Request:** ${input.prError || 'erro desconhecido'}\n\nAs correções (${input.changedFiles.length} arquivo(s)) estão guardadas. Quando resolver o acesso, diga **"abra o PR"** que eu abro.\n\n${tested}`;
  }
  return [
    `✅ **Pronto. Abri o Pull Request #${input.prNumber}:** ${input.prUrl}`,
    '',
    `- ${input.changedFiles.length} arquivo(s) corrigido(s): ${input.changedFiles.slice(0, 12).map(f => `\`${f}\``).join(', ')}${input.changedFiles.length > 12 ? '…' : ''}`,
    `- ${input.findingsCount} achado(s) com evidência na descrição do PR`,
    '',
    tested,
    '',
    'Confira no GitHub, clique em **Merge** e me diga **"merge ok"** que eu confirmo.',
  ].join('\n');
}

export function formatAuditFailed(label: string, message: string): string {
  return `❌ **A auditoria de ${label} parou:** ${message}\n\nSe quiser, mande o pedido de novo.`;
}
