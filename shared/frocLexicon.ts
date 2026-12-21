/**
 * Froc.IA — dicionário de como o dono pede as coisas (caminho rápido, sem gastar IA).
 *
 * Gera as conjugações dos verbos (conserta, conserte, consertar, consertando, consertou, consertem...),
 * erros de digitação comuns (concerta, arruma/aruma, corrije...) e expressões do dia a dia
 * ("dá um jeito", "faz funcionar", "tá dando erro", "não abre"). O que não estiver aqui vai para o
 * cérebro (Gemini), que entende qualquer frase: este dicionário só deixa os casos comuns instantâneos.
 *
 * Tudo comparado já normalizado: sem acento, minúsculo, só letras/números/espaço.
 */

export const lex = (value: string) =>
  String(value || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').replace(/\s+/g, ' ').trim();

/** Conjugações usadas em pedidos para um verbo regular (-ar, -er, -ir). */
export function conjugate(infinitive: string): string[] {
  const v = lex(infinitive);
  const m = v.match(/^(.+?)(ar|er|ir)$/);
  if (!m) return [v];
  const [, r, end] = m;
  // raiz para o subjuntivo/imperativo formal: corrig-ir → corrij-a; ced-er; pag-ar → pagu-e; fic-ar → fiqu-e; comec-ar → comec-e
  const soft = end === 'ar'
    ? r.replace(/c$/, 'qu').replace(/g$/, 'gu')
    : r.replace(/g$/, 'j').replace(/c$/, 'c');
  const forms = end === 'ar'
    ? [`${r}ar`, `${r}a`, `${soft}e`, `${r}o`, `${soft}em`, `${r}am`, `${r}ando`, `${r}ou`, `${soft}ei`, `${r}ado`, `${r}ada`, `${r}aria`, `${r}asse`, `${r}ara`, `${r}e`, `${r}ar`]
    : end === 'er'
      ? [`${r}er`, `${r}e`, `${soft}a`, `${soft}o`, `${soft}am`, `${r}em`, `${r}endo`, `${r}eu`, `${r}i`, `${r}ido`, `${r}ida`, `${r}eria`, `${r}esse`]
      : [`${r}ir`, `${r}e`, `${soft}a`, `${soft}o`, `${soft}am`, `${r}em`, `${r}indo`, `${r}iu`, `${r}i`, `${r}ido`, `${r}ida`, `${r}iria`, `${r}isse`];
  return [...new Set(forms)];
}

/** Erros de digitação que o dono costuma cometer: letra dobrada a menos, "c"↔"ss", "j"↔"g". */
function typos(word: string): string[] {
  const out = new Set<string>();
  out.add(word.replace(/rr/g, 'r'));
  out.add(word.replace(/ss/g, 's'));
  out.add(word.replace(/ss/g, 'c'));
  out.add(word.replace(/ge/g, 'je').replace(/gi/g, 'ji'));
  out.add(word.replace(/je/g, 'ge').replace(/ji/g, 'gi'));
  out.add(word.replace(/lh/g, 'li'));
  out.add(word.replace(/x/g, 'ch'));
  out.add(word.replace(/ch/g, 'x'));
  out.delete(word);
  return [...out].filter((w) => w.length >= 4);
}

const formsOf = (verbs: string[]) => {
  const set = new Set<string>();
  for (const v of verbs) for (const f of conjugate(v)) {
    set.add(f);
    for (const t of typos(f)) set.add(t);
  }
  return set;
};

/** Verbos de MEXER no projeto (consertar, mudar, criar, tirar...). */
const CHANGE_INFINITIVES = [
  // consertar / corrigir
  'consertar', 'concertar', 'arrumar', 'ajeitar', 'corrigir', 'resolver', 'reparar', 'ajustar', 'acertar', 'sanar', 'solucionar',
  'destravar', 'desbugar', 'debugar', 'depurar', 'recuperar', 'restaurar', 'reativar', 'religar', 'reconectar', 'normalizar', 'estabilizar',
  // melhorar
  'melhorar', 'otimizar', 'acelerar', 'aprimorar', 'aperfeicoar', 'turbinar', 'caprichar', 'enxugar', 'simplificar', 'modernizar', 'profissionalizar',
  // mudar
  'mudar', 'alterar', 'modificar', 'trocar', 'substituir', 'editar', 'reescrever', 'refazer', 'refatorar', 'atualizar', 'sincronizar', 'reformular',
  'redesenhar', 'reorganizar', 'organizar', 'reordenar', 'ordenar', 'renomear', 'mover', 'padronizar', 'uniformizar', 'converter', 'migrar', 'adaptar',
  'traduzir', 'corrigir', 'revisar', 'personalizar', 'customizar', 'centralizar', 'alinhar', 'redimensionar', 'recortar', 'clarear', 'escurecer', 'colorir',
  // pôr / criar
  'adicionar', 'acrescentar', 'incluir', 'inserir', 'colocar', 'botar', 'anexar', 'integrar', 'conectar', 'vincular', 'cadastrar', 'registrar',
  'criar', 'gerar', 'implementar', 'implantar', 'programar', 'codificar', 'desenvolver', 'construir', 'montar', 'fabricar', 'elaborar', 'produzir',
  'configurar', 'instalar', 'habilitar', 'ativar', 'ligar', 'liberar', 'permitir', 'aceitar', 'lancar', 'subir',
  // tirar
  'remover', 'tirar', 'retirar', 'apagar', 'deletar', 'excluir', 'eliminar', 'limpar', 'esconder', 'ocultar', 'desativar', 'desligar', 'desabilitar',
  'bloquear', 'desbloquear', 'proibir', 'impedir', 'barrar', 'cancelar', 'desinstalar', 'descadastrar', 'sumir',
  // mostrar / tamanho / limite
  'mostrar', 'exibir', 'destacar', 'evidenciar', 'aumentar', 'diminuir', 'reduzir', 'ampliar', 'encurtar', 'alongar', 'limitar', 'separar',
  'juntar', 'unir', 'agrupar', 'dividir', 'fixar', 'travar', 'validar', 'proteger', 'blindar', 'filtrar', 'bloquear',
];

/** Formas irregulares (fazer, pôr, dar um jeito, deixar...). */
const IRREGULAR = [
  'faz', 'faca', 'fazer', 'faco', 'facam', 'fazendo', 'fez', 'fiz', 'feito', 'feita', 'faria', 'fizesse', 'farei', 'fazem',
  'poe', 'ponha', 'por', 'pondo', 'pos', 'pus', 'ponham', 'repoe', 'reponha', 'repor',
  'refaz', 'refaca', 'refazer', 'desfaz', 'desfaca', 'desfazer',
  'deixa', 'deixe', 'deixar', 'deixem', 'deixando',
  'traz', 'traga', 'trazer', 'tragam',
  'poe', 'bota', 'bote', 'botem',
  'sobe', 'suba', 'subir', 'desce', 'desca', 'descer',
  'some', 'suma', 'sumam',
];

export const CHANGE_WORDS: ReadonlySet<string> = (() => {
  const s = formsOf(CHANGE_INFINITIVES);
  for (const w of IRREGULAR) s.add(w);
  // formas curtas que confundem com palavras comuns ficam de fora (o cérebro decide nesses casos)
  for (const w of ['ama', 'lida', 'lido', 'una', 'una', 'sobe', 'some', 'por', 'pos', 'ligar', 'limpa', 'limpe', 'liga', 'ligue', 'ligou', 'subir', 'sobe', 'suba', 'feito', 'feita', 'cancela', 'cancele', 'cancelar', 'cancelou']) s.delete(w);
  return s;
})();

/** Expressões de pedido com mais de uma palavra ("dá um jeito", "faz funcionar"). */
export const CHANGE_PHRASES: readonly string[] = [
  'da um jeito', 'de um jeito', 'dar um jeito', 'da jeito', 'da uma arrumada', 'da uma ajeitada', 'da uma melhorada', 'da uma olhada e arruma',
  'da uma olhada e conserta', 'da uma olhada e corrige', 'da uma geral', 'faz funcionar', 'faca funcionar', 'fazer funcionar', 'bota pra funcionar',
  'bota para funcionar', 'poe pra funcionar', 'deixa funcionando', 'deixe funcionando', 'deixar funcionando', 'deixa certo', 'deixa direito',
  'deixa redondo', 'deixa perfeito', 'deixa bonito', 'deixa profissional', 'tira o erro', 'tira esse erro', 'tira os erros', 'some com', 'sumir com',
  'acaba com o erro', 'acabe com o erro', 'mata o bug', 'mata esse bug', 'resolve isso', 'resolve ai', 'resolva isso', 'conserta isso', 'conserta ai',
  'arruma isso', 'arruma ai', 'corrige isso', 'corrige ai', 'ajeita isso', 'ajeita ai', 'quero que funcione', 'precisa funcionar', 'tem que funcionar',
  'tem que arrumar', 'tem que consertar', 'tem que corrigir', 'precisa arrumar', 'precisa consertar', 'precisa corrigir', 'precisa mudar',
  'tem que mudar', 'precisa tirar', 'tem que tirar', 'precisa colocar', 'tem que colocar', 'troca isso', 'muda isso', 'tira isso', 'poe isso',
  'coloca isso', 'faz isso', 'faz o seguinte', 'faca o seguinte', 'quero que voce', 'quero que vc', 'preciso que voce', 'preciso que vc',
  'quero que', 'queria que', 'gostaria que', 'preciso que', 'precisava que', 'tem que ficar', 'precisa ficar', 'quero que fique',
  'arruma pra mim', 'conserta pra mim', 'corrige pra mim', 'resolve pra mim', 'faz pra mim', 'muda pra mim',
];

/** Descrição de problema sem verbo de pedido ("o login do Musa não funciona"): o dono quer que conserte. */
export const PROBLEM_PHRASES: readonly string[] = [
  'nao funciona', 'nao ta funcionando', 'nao esta funcionando', 'nao tá funcionando', 'nao funcionou', 'parou de funcionar', 'deixou de funcionar',
  'para de funcionar', 'nao rola', 'nao vai', 'nao foi', 'nao deu certo', 'nao da certo', 'deu errado', 'da errado', 'ta errado', 'esta errado',
  'ta errada', 'esta errada', 'quebrou', 'quebrado', 'quebrada', 'bugou', 'bugado', 'bugada', 'com bug', 'tem bug', 'um bug', 'os bugs', 'deu bug',
  'dando erro', 'da erro', 'deu erro', 'com erro', 'tem erro', 'erro fatal', 'erros fatal', 'erros fatais', 'erro no', 'erro na', 'erro ao',
  'travando', 'travou', 'trava tudo', 'congelou', 'congelando', 'nao carrega', 'nao carregou', 'carregando infinito', 'fica carregando',
  'nao abre', 'nao abriu', 'nao aparece', 'nao apareceu', 'nao mostra', 'nao mostrou', 'sumiu', 'sumiram', 'desapareceu', 'fora do ar', 'caiu',
  'saiu do ar', 'tela branca', 'pagina em branco', 'tela em branco', 'erro 404', 'erro 500', 'erro 403', 'erro 401', 'pagina nao encontrada',
  'nao salva', 'nao salvou', 'nao envia', 'nao enviou', 'nao chega', 'nao chegou', 'nao entra', 'nao entrou', 'nao loga', 'nao logou',
  'nao consigo', 'nao consegue', 'nao conseguem', 'nao deixa', 'nao aceita', 'nao aceitou', 'nao responde', 'nao respondeu', 'nao clica',
  'nao atualiza', 'nao atualizou', 'nao calcula', 'nao paga', 'nao cobra', 'nao confirma', 'nao confirmou', 'nao recebe', 'nao recebeu',
  'nao baixa', 'nao sobe', 'nao manda', 'nao mandou', 'nao gera', 'nao gerou', 'nao cria', 'nao criou', 'nao busca', 'nao acha', 'nao encontra',
  'nao volta', 'nao avanca', 'nao passa', 'nao termina', 'nao conclui', 'nao finaliza', 'nao publica', 'nao publicou', 'nao conecta',
  'esta lento', 'ta lento', 'muito lento', 'muito devagar', 'demorando muito', 'demora muito', 'deu pau', 'deu ruim', 'ta zoado', 'ta zuado',
  'esta esquisito', 'ta esquisito', 'ta estranho', 'esta estranho', 'ta feio', 'esta feio', 'ta torto', 'desalinhado', 'cortado', 'sobrepondo',
  'mensagem de erro', 'aparece erro', 'aparece um erro', 'aparece a mensagem', 'mostra erro', 'mostra um erro', 'problema no', 'problema na',
  'problema com', 'problemas no', 'problemas na', 'falha no', 'falha na', 'falha ao', 'falhando', 'crashou', 'crash', 'exception', 'undefined',
  'esta com problema', 'ta com problema', 'esta com defeito', 'ta com defeito', 'com defeito', 'esta errado', 'nao bate', 'valor errado',
  'preco errado', 'texto errado', 'link quebrado', 'botao nao', 'pagamento nao', 'login nao', 'cadastro nao', 'email nao', 'e mail nao',
];

/** Sim para começar o pedido que está esperando. */
export const CONFIRM_PHRASES: readonly string[] = [
  'sim', 's', 'ss', 'sss', 'simm', 'sim sim', 'isso', 'isso mesmo', 'exato', 'exatamente', 'certo', 'certinho', 'correto', 'claro', 'claro que sim',
  'com certeza', 'positivo', 'afirmativo', 'yes', 'yep', 'ok', 'okay', 'okey', 'oks', 'blz', 'beleza', 'fechado', 'fechou', 'feito', 'combinado',
  'pode', 'pode sim', 'pode ir', 'pode ir em frente', 'pode seguir', 'pode continuar', 'pode fazer', 'pode fazer sim', 'pode comecar', 'pode mandar',
  'pode executar', 'pode rodar', 'pode tocar', 'pode prosseguir', 'pode mexer', 'pode arrumar', 'pode consertar', 'pode corrigir', 'pode mudar',
  'pode deixar', 'pode criar', 'pode botar', 'pode colocar', 'pode tirar', 'pode trocar', 'vai', 'vai la', 'vai fundo', 'vai em frente', 'vai nessa',
  'manda', 'manda ver', 'manda bala', 'manda brasa', 'bora', 'bora la', 'vamos', 'vamos la', 'vamo', 'vamo la', 'faz', 'faz ai', 'faz isso',
  'faca', 'faca isso', 'faz logo', 'faca logo', 'faz ja', 'faz agora', 'faca agora', 'comeca', 'comece', 'comeca ja', 'comece ja', 'comeca agora',
  'comece agora', 'executa', 'execute', 'roda', 'rode', 'segue', 'siga', 'prossiga', 'continua', 'continue', 'toca', 'toca ficha', 'confirmo',
  'confirmado', 'confirmo o pedido', 'pedido confirmado', 'autorizo', 'autorizado', 'aprovado', 'aprovo', 'de acordo', 'concordo', 'go', 'manda ai',
  'pode mandar ver', 'ta bom pode', 'ta bom', 'tudo bem pode', 'tudo certo pode', 'sim pode', 'sim pode fazer', 'sim faz', 'sim manda', 'sim vai',
  'sim comeca', 'sim pode comecar', 'quero', 'quero sim', 'faz o pedido', 'pode fazer o pedido', 'arruma', 'conserta', 'corrige', 'resolve',
  'segue com isso', 'pode seguir com isso', 'segue assim', 'ta otimo', 'esta otimo', 'otimo', 'perfeito', 'show', 'show de bola', 'top', 'massa',
  'excelente', 'era isso', 'e isso', 'e isso ai', 'isso ai', 'assim mesmo', 'assim ta bom', 'assim esta bom', 'do jeito que esta', 'pode ser',
  'pode ser assim', 'fechou entao', 'toca o barco', 'ta certo', 'esta certo', 'ta perfeito', 'esta perfeito', 'ta bom assim', 'pode tocar',
  'manda que eu espero', 'faz que eu espero', 'pode fazer que eu espero', 'aprovadissimo', 'bora fazer', 'vamos fazer', 'vamos nessa', 'bora nessa',
];

/** Palavras que só aparecem em respostas de "sim" (para frases curtas montadas com elas). */
const CONFIRM_WORDS: ReadonlySet<string> = new Set([
  ...CONFIRM_PHRASES.flatMap((p) => p.split(' ')),
  'assim', 'entao', 'ai', 'la', 'ja', 'agora', 'mesmo', 'tudo', 'bem', 'bom', 'otimo', 'certo', 'isso', 'com', 'que', 'eu', 'espero', 'o', 'a',
  'de', 'pra', 'para', 'voce', 'vc', 'obrigado', 'obrigada', 'valeu', 'ta', 'esta', 'e', 'muito', 'demais', 'show', 'pode', 'gostei', 'amei',
]);

/** Não / cancelar o pedido que está esperando. */
export const CANCEL_PHRASES: readonly string[] = [
  'nao', 'n', 'nn', 'nao nao', 'nao quero', 'nao precisa', 'nem precisa', 'nao faz', 'nao faca', 'nao faca o pedido', 'nao mexe', 'nao mexa',
  'cancela', 'cancele', 'cancelar', 'cancela o pedido', 'cancele o pedido', 'cancelar o pedido', 'cancela isso', 'para', 'pare', 'parar', 'para tudo',
  'pare tudo', 'esquece', 'esqueca', 'esquece isso', 'esquece o pedido', 'esqueca o pedido', 'deixa', 'deixa pra la', 'deixa para la', 'deixa quieto',
  'desisto', 'desisti', 'desisto do pedido', 'desiste', 'agora nao', 'depois', 'mais tarde', 'outra hora', 'espera', 'aguarda', 'segura', 'segura ai',
  'negativo', 'nope', 'no', 'jamais', 'de jeito nenhum', 'nem pensar', 'melhor nao', 'acho que nao', 'nao obrigado', 'nao obrigada',
];

/** O dono já mandou fazer sem esperar confirmação ("faz agora", "sem perguntar", "pode fazer direto"). */
export const START_NOW_PHRASES: readonly string[] = [
  'pode fazer direto', 'faz direto', 'faca direto', 'pode fazer ja', 'pode ja fazer', 'ja pode fazer', 'ja faz', 'ja faca', 'faz agora', 'faca agora',
  'faz ja', 'faca ja', 'agora mesmo', 'imediatamente', 'na hora', 'sem perguntar', 'nao precisa perguntar', 'nao precisa confirmar', 'sem confirmar',
  'nao me pergunte', 'nao pergunte', 'pode comecar ja', 'comeca ja', 'comece ja', 'comeca agora', 'comece agora', 'urgente', 'urgencia', 'e urgente',
  'ja pode comecar', 'pode ir direto', 'vai direto', 'manda direto', 'executa direto', 'execute direto', 'ja executa', 'ja execute', 'faz logo',
  'faca logo', 'resolve logo', 'resolva logo', 'conserta logo', 'arruma logo', 'corrige logo', 'resolve agora', 'conserta agora', 'arruma agora',
  'corrige agora', 'resolve ja', 'conserta ja', 'arruma ja', 'corrige ja',
];

const hasPhrase = (n: string, list: readonly string[]) => {
  const padded = ` ${n} `;
  return list.some((p) => padded.includes(` ${p} `));
};

/** Tem verbo ou expressão de pedido de mudança em qualquer lugar da frase. */
export function hasChangeSignal(text: string): boolean {
  const n = lex(text);
  if (!n) return false;
  if (hasPhrase(n, CHANGE_PHRASES)) return true;
  return n.split(' ').some((w) => CHANGE_WORDS.has(w));
}

/** Descreve um problema ("não funciona", "dando erro", "tela branca"). */
export function hasProblemSignal(text: string): boolean {
  const n = lex(text);
  return Boolean(n) && (hasPhrase(n, PROBLEM_PHRASES) || /\b(?:bug|bugs|erro|erros|falha|falhas|defeito|defeitos|problema|problemas)\b/.test(n));
}

/** Resposta curta que é um "sim" (só vale quando há pedido esperando). */
export function isAffirmative(text: string): boolean {
  const raw = String(text || '').trim();
  if (raw && /^[\s👍✅👌🙏💪🔥🚀✔️]+$/u.test(raw)) return true;
  if (/\?/.test(raw)) return false; // pergunta nunca é "sim"
  const n = lex(text).replace(/\b(?:por favor|pf|pfv|porfavor|entao|ai|froc|froc ia|ia)\b/g, ' ').replace(/\s+/g, ' ').trim();
  if (!n || n.split(' ').length > 8) return false;
  if (isNegative(text)) return false;
  if (CONFIRM_PHRASES.includes(n)) return true;
  // Frase curta feita só de palavras de "sim" ("tá ótimo assim, segue com isso"). Se tiver qualquer
  // outra palavra ("pode ser azul em vez de verde"), não é sim: o cérebro decide se é um ajuste no pedido.
  if (n.split(' ').every((w) => CONFIRM_WORDS.has(w))) return true;
  return n.split(' ').length <= 4 && /^(?:sim|pode|vai|manda|bora|ok|okay|blz|beleza|isso|claro|confirm\w*|autoriz\w*|aprov\w*|comec\w*|execut\w*|prossig\w*)\b/.test(n);
}

/** Resposta curta que é um "não/cancela" (só vale quando há pedido esperando). */
export function isNegative(text: string): boolean {
  const raw = String(text || '').trim();
  if (raw && /^[\s❌👎🚫✋⛔]+$/u.test(raw)) return true;
  const n = lex(text).replace(/\b(?:por favor|pf|pfv|entao|ai)\b/g, ' ').replace(/\s+/g, ' ').trim();
  if (!n || n.split(' ').length > 8) return false;
  if (CANCEL_PHRASES.includes(n)) return true;
  return n.split(' ').length <= 4 && /^(?:nao|cancel\w*|esquec\w*|desist\w*|para tudo|pare tudo|deixa pra la|deixa quieto|negativo)\b/.test(n);
}

/** "faz agora", "sem perguntar", "urgente": começa sem pedir confirmação. */
export function wantsStartNow(text: string): boolean {
  return hasPhrase(lex(text), START_NOW_PHRASES);
}

/** Quantas formas e expressões o dicionário reconhece (para o relatório). */
export function lexiconSize(): number {
  return CHANGE_WORDS.size + CHANGE_PHRASES.length + PROBLEM_PHRASES.length + CONFIRM_PHRASES.length + CANCEL_PHRASES.length + START_NOW_PHRASES.length;
}
