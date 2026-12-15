// Regras rígidas da cobrança, validadas no código (não dependem do prompt).
// O Gemini decide COMO conversar; estas funções decidem O QUE pode ser feito.
// Testadas em rules.test.js.

export const norm = (v) => String(v || "").normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase()
  .replace(/[^a-z0-9 ]/g, " ").replace(/\s+/g, " ").trim();

const NEGATION = /\b(nao|negativo|errado|engano|deixa|espera|aguarda|cancela)\b/;

// SIM explícito para registrar promessa ou encaminhar ao gerente.
export function affirmative(text) {
  const t = norm(text);
  if (!t || NEGATION.test(t)) return false;
  return /^(sim|pode|pode sim|confirmo|isso|isso mesmo|correto|certo|esta certo|esta correto|combinado|ta bom|ta|tudo bem|fechado|beleza|ok|aham)(\b|$)/.test(t)
    || /\b(pode registrar|pode gerar|pode fazer|confirmo|pode encaminhar|pode enviar|pode passar|pode mandar)\b/.test(t);
}

// "Estou falando com a Maria?" -> resposta que confirma ser a pessoa.
// name: primeiro nome da cliente chamada, para aceitar "você está falando com a Maria" e "é a Maria".
export function identityAffirmative(text, name = "") {
  // "Alô? Sou eu" -> "sou eu"; "Sei. Você está falando com a Rosana" -> "voce esta falando com a rosana"
  const t = norm(text).replace(/^(?:(?:alo|oi|ola|opa|bom dia|boa tarde|boa noite|pronto|tudo bem|sei|hum|ah)\b\s*)+/, "").trim();
  if (!t || NEGATION.test(t) || /\b(nao e|nao sou|nao esta|nao ta|quem fala|quem e)\b/.test(t)) return false;
  const n = norm(name).split(" ")[0] || "";
  if (n.length >= 2) {
    const art = "(?:a |o )?";
    const byName = new RegExp("(?:^|\\b)(?:(?:voce|vc|ce|tu) )?(?:esta|ta) falando com " + art + n + "\\b"
      + "|^(?:e|aqui e|quem fala e|sou|eu sou) " + art + n + "\\b"
      + "|^" + n + "(?: mesmo| mesma)?(?: falando)?$"
      + "|^" + n + " falando\\b");
    if (byName.test(t)) return true;
  }
  return /^(?:(?:ta\s+)+sim)(?:\s+mesmo)?$/.test(t) || /^(sim|sou|sou eu|e ela|e ele|e eu|ela mesma|ele mesmo|ela mesmo|eu mesma|eu mesmo|isso|e sim|pois nao|falando|e a propria|e o proprio|aham|uhum|oi sou)(\b|$)/.test(t)
    || /\b(sou eu|sou ela|sou ele|ela mesma|ele mesmo|ela mesmo|eu mesma|eu mesmo|e ela mesma|e ele mesmo|pode falar)\b/.test(t);
}

// Quando a IA pode falar de valores, pedidos, pagamentos ou promessas.
export function identityState(callState) {
  if (callState.verifiedCustomer) return { verified: true, how: callState.verifiedHow || "cpf" };
  return { verified: false };
}

// Na ligação de saída, a confirmação "sou eu" basta, salvo telefone compartilhado.
// Decisão do dono (14/12): na ligação feita pelo Grupo Top, a pessoa confirma pelo nome
// ("Estou falando com a Maria?"), sem CPF, mesmo em telefone de mais de um cadastro.
// A ligação recebida continua pedindo nome completo e os três últimos do CPF.
export function outboundConfirmationNeedsCpf(_target) {
  return false;
}

// Negociação comercial e execução financeira são permissões distintas.
// O teto de seis pagamentos mensais é PROVISÓRIO e somente de simulação.
export function allowedPaymentOptions(env = process.env, { test = false } = {}) {
  const maxDaysRaw = Number(env.PROMISE_MAX_DAYS || 60);
  const horizonRaw = Number(env.NEGOTIATION_HORIZON_DAYS || 60);
  const maxDays = Number.isFinite(maxDaysRaw) && maxDaysRaw > 0 ? Math.min(60, maxDaysRaw) : 60;
  const negotiationHorizon = Number.isFinite(horizonRaw) && horizonRaw > 0 ? Math.min(60, horizonRaw) : 60;
  return {
    promise_enabled: env.PROMISES_ENABLED === "true",
    pix_link_with_promise: env.PROMISES_ENABLED === "true",
    partial_payment_allowed: env.PROMISE_ALLOW_PARTIAL !== "false",
    max_days_ahead: maxDays,
    negotiation_horizon_days: negotiationHorizon,
    discount_allowed: false,
    installments_allowed: false, // o BagTop ainda não registra cronograma de parcelas
    negotiation_proposals_allowed: true,
    full_payment_max_days: Math.min(30, maxDays),
    monthly_minimum_amount: 200,
    simulation_monthly_max_payments: test ? 6 : 0,
    simulation_mode: Boolean(test),
    interest_or_fine_waiver_allowed: false
  };
}

// Valida data real e soma dinheiro em centavos, não em ponto flutuante.
function validYmd(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(value || ""))) return false;
  const d = new Date(value + "T12:00:00Z");
  return Number.isFinite(d.getTime()) && d.toISOString().slice(0, 10) === value;
}
function monthDate(ymd, offset) {
  const d = new Date(ymd + "T12:00:00Z");
  const day = d.getUTCDate();
  d.setUTCDate(1);
  d.setUTCMonth(d.getUTCMonth() + offset);
  const last = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
  d.setUTCDate(Math.min(day, last));
  return d.toISOString().slice(0, 10);
}
const cents = value => {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0 || n > 100000000 || Math.abs(n * 100 - Math.round(n * 100)) > 0.00001) return null;
  return Math.round(n * 100);
};

// A ferramenta só calcula propostas. Nunca altera saldo ou cria parcelas no ERP.
export function buildNegotiationOffer({ order, today, kind, firstDueDate, secondDueDate, firstAmount, monthlyAmount, options, promisesStatus, existingPromises, disputed = false }) {
  const fail = (code, message, extra = {}) => ({ ok: false, code, message, ...extra });
  if (disputed || !order || order.eligibility !== "collectible" || order.investigation || order.responsibility || order.proof_pending || order.in_protest || order.awaiting_settlement || order.needs_human_review) {
    return fail("NOT_COLLECTIBLE", "Não negocie este saldo: confira ou investigue a situação antes de cobrar.");
  }
  if (promisesStatus !== "ok" || !Array.isArray(existingPromises)) return fail("PROMISES_UNKNOWN", "Confirme as promessas antes de negociar.");
  if (existingPromises.some(p => p.order_id === order.id && p.status === "PENDENTE" && String(p.due_date || "").slice(0, 10) >= today)) return fail("PENDING_EXISTS", "Já existe compromisso no prazo; não faça outro.");
  const total = cents(order.balance);
  if (!total || !validYmd(today)) return fail("BAD_BALANCE", "Saldo ou data indisponível.");
  // "Quero pagar tudo em 3 de fevereiro": em duas partes, a última fica na data dela e a
  // primeira um mês antes. O limite da primeira data continua o mesmo (validado abaixo).
  if (kind === "TWO_PAYMENTS" && !firstDueDate && secondDueDate) {
    if (!validYmd(String(secondDueDate)) || !validYmd(today)) return fail("BAD_DATE", "Confirme uma data válida.");
    const derived = monthDate(String(secondDueDate), -1);
    if (derived < today) return fail("USE_FULL", "Essa data cabe no prazo de pagamento integral: proponha quitar tudo até essa data (FULL).");
    firstDueDate = derived;
  }
  const suppliedDate = firstDueDate !== undefined && firstDueDate !== null && firstDueDate !== "";
  const due = suppliedDate ? String(firstDueDate) : today;
  if (!validYmd(due)) return fail("BAD_DATE", "Confirme uma data válida.");
  const days = daysBetween(today, due);
  if (days < 0 || days > options.full_payment_max_days) return fail("FIRST_DATE_OUTSIDE_LIMIT", "Busque a primeira data viável dentro dos próximos " + options.full_payment_max_days + " dias.");
  const amounts = [];
  if (kind === "FULL") {
    amounts.push(total);
  } else if (kind === "TWO_PAYMENTS") {
    if (!options.partial_payment_allowed || total < 2) return fail("PARTIAL_NOT_ALLOWED", "Pagamento dividido não disponível.");
    const entry = firstAmount == null ? Math.ceil(total / 2) : cents(firstAmount);
    if (!entry || entry < Math.ceil(total / 2) || entry >= total) return fail("ENTRY_OUTSIDE_LIMIT", "Proponha pelo menos metade agora ou na data mais próxima e o restante no próximo mês.");
    amounts.push(entry, total - entry);
  } else if (kind === "MONTHLY") {
    if (!options.partial_payment_allowed || total <= 2 * options.monthly_minimum_amount * 100) {
      return fail("USE_TWO_PAYMENTS", "Para este saldo, priorize quitação integral ou duas partes; não alongue sem necessidade.");
    }
    // Não invente um prazo autorizado para clientes reais. Seis é só
    // para testar o comportamento do agente enquanto o dono decide o teto.
    const max = Number(options.simulation_monthly_max_payments || 0);
    if (!options.simulation_mode || max < 3) return fail("MONTHLY_REQUIRES_REVIEW", "O teto de meses ainda não foi definido para clientes reais. Negocie uma contraproposta concreta e encaminhe como exceção, sem aprovação.");
    const floor = options.monthly_minimum_amount * 100;
    const minimum = Math.max(floor, Math.ceil(total / max));
    const installment = monthlyAmount == null ? Math.max(minimum, Math.ceil(total / 3)) : cents(monthlyAmount);
    const entry = firstAmount == null ? installment : cents(firstAmount);
    if (!installment || installment < floor || !entry || entry < floor || entry >= total) {
      return fail("AMOUNT_OUTSIDE_LIMIT", "Tente uma entrada maior e pagamento mensal de pelo menos R$ 200, exceto o saldo final.", { suggested_monthly_amount: minimum / 100 });
    }
    amounts.push(entry);
    let left = total - entry;
    while (left > 0 && amounts.length <= max) {
      const next = Math.min(left, installment);
      amounts.push(next);
      left -= next;
    }
    if (left > 0 || amounts.length > max) return fail("TERM_OUTSIDE_LIMIT", "A proposta excede o teto provisório do teste. Tente entrada maior ou parcelas maiores; se não couber, ofereça avaliação do gerente.", { suggested_monthly_amount: minimum / 100 });
    if (amounts.length < 3) return fail("USE_TWO_PAYMENTS", "A quitação cabe em duas datas; priorize essa condição.");
  } else {
    return fail("BAD_KIND", "Escolha FULL, TWO_PAYMENTS ou MONTHLY.");
  }
  return {
    ok: true, kind, total: total / 100, dates_confirmed: suppliedDate,
    payments: amounts.map((n, i) => ({ amount: n / 100, due_date: monthDate(due, i) })),
    simulation: Boolean(options.simulation_mode),
    execution_available: false
  };
}

function daysBetween(fromYmd, toYmd) {
  const a = Date.parse(fromYmd + "T12:00:00Z");
  const b = Date.parse(toYmd + "T12:00:00Z");
  return Math.round((b - a) / 86400000);
}

// Validação da promessa. Retorna { ok } ou { ok:false, code, message }.
export function validatePromise({ order, amount, dueDate, today, existingPromises, promisesStatus, options }) {
  // Sem a lista de promessas confirmada, não se sabe se já existe uma: não registra.
  if (promisesStatus !== "ok" || !Array.isArray(existingPromises)) {
    return { ok: false, code: "PROMISES_UNKNOWN", message: "Não consegui confirmar as promessas que ela já tem. Não registre promessa agora; diga que a equipe vai confirmar e ofereça passar ao gerente." };
  }
  if (!order) return { ok: false, code: "ORDER_NOT_FOUND", message: "Pedido não encontrado. Não registre promessa." };
  if (order.eligibility === "promise_active") {
    return { ok: false, code: "PENDING_EXISTS", message: "Este pedido já tem promessa no prazo. Não crie outra nem cobre antes da data." };
  }
  if (order.eligibility === "proof_pending") {
    return { ok: false, code: "PROOF_PENDING", message: "Este pedido tem comprovante de pagamento esperando aprovação. Não registre promessa; diga que o pagamento está em conferência." };
  }
  if (order.eligibility === "in_protest") {
    return { ok: false, code: "ORDER_UNDER_REVIEW", message: "Este pedido está no protesto. Não registre promessa; ofereça passar ao gerente." };
  }
  if (order.eligibility === "settlement_overdue") {
    return { ok: false, code: "NOT_DUE", message: "O acerto deste pedido ainda não foi feito. Não registre promessa; o vendedor precisa fazer o acerto." };
  }
  if (order.eligibility && order.eligibility !== "collectible" && !["awaiting_settlement","under_investigation","responsibility_review","closed_with_balance"].includes(order.eligibility)) {
    return { ok: false, code: "ORDER_UNDER_REVIEW", message: "A situação deste pedido não permite promessa pela ligação. Ofereça passar ao gerente." };
  }
  if (order.awaiting_settlement) {
    return { ok: false, code: "NOT_DUE", message: "Este pedido ainda espera o acerto do vendedor; não é débito. Não registre promessa." };
  }
  if (order.investigation || order.responsibility || order.needs_human_review) {
    return { ok: false, code: "ORDER_UNDER_REVIEW", message: "Este pedido está em investigação, responsabilidade ou fechado com saldo. Não registre promessa; ofereça passar ao gerente." };
  }
  const value = Number(amount);
  if (!Number.isFinite(value) || value <= 0) return { ok: false, code: "BAD_AMOUNT", message: "O valor precisa ser positivo." };
  if (value > order.balance + 0.01) return { ok: false, code: "ABOVE_BALANCE", message: "O valor não pode passar do saldo atual do pedido." };
  if (!options.partial_payment_allowed && value < order.balance - 0.01) {
    return { ok: false, code: "PARTIAL_NOT_ALLOWED", message: "A empresa não autoriza promessa de valor parcial. Diga isso com naturalidade e ofereça passar ao gerente." };
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(dueDate || "")) || Number.isNaN(Date.parse(dueDate + "T12:00:00Z"))) {
    return { ok: false, code: "BAD_DATE", message: "Data inválida. Confirme a data com a cliente." };
  }
  const days = daysBetween(today, dueDate);
  if (days < 0) return { ok: false, code: "PAST_DATE", message: "A data já passou. Confirme outra data com a cliente." };
  if (days > options.max_days_ahead) {
    return { ok: false, code: "TOO_FAR", message: "A empresa aceita promessa para até " + options.max_days_ahead + " dias. Não ofereça prazo maior; se a cliente não conseguir, ofereça passar ao gerente." };
  }
  const sameOrder = existingPromises.filter(p => p.order_id === order.id && p.status !== "CANCELADA");
  if (sameOrder.some(p => p.status === "PENDENTE")) return { ok: false, code: "PENDING_EXISTS", message: "Já existe promessa pendente para este pedido. Confira com a cliente; não crie outra." };
  if (sameOrder.length >= 2) return { ok: false, code: "PROMISE_LIMIT", message: "Este pedido já tem duas promessas. Ofereça passar ao gerente." };
  return { ok: true };
}

// Vigia o que a IA FALOU (transcrição da saída). O áudio já saiu, então não dá para
// impedir a frase; dá para mandar a IA corrigir na hora e registrar no log.
const SPEECH_RULES = [
  { id: "discount", re: /\b(desconto|abatimento|abater|perdoar|isencao|isentar|tirar os juros|sem juros)\b/, fix: "não existe desconto, abatimento nem isenção autorizados" },
  { id: "installments", re: /\b(parcel\w*|dividir em|em vezes|\d+ ?x de)\b/, fix: "calcule a condição com prepare_negotiation_offer; não apresente plano não validado nem afirme que foi registrado" },
  { id: "threat", re: /\b(serasa|spc|protesto|protestar|protestad\w*|negativar|negativacao|negativad\w*|nome sujo|cartorio|penhora|penhorar|bloquear (?:a |sua |as )?conta|trancar (?:a |sua )?conta|bolsa familia|beneficios? socia(?:l|is)|tomar (?:seus |os seus )?bens)\b/, fix: "não ameace nem invente consequências. Informe apenas possibilidades legais, se cabíveis, sem afirmar que já foram decididas; dívida financeira não cancela Bolsa Família e penhora depende de processo e decisão judicial" }
];
const CLAIMS = [
  { id: "promise_claim", re: /\b(registrei|ficou registrad|esta registrad|promessa (foi )?registrad|ja gerei o pix|pix (foi )?gerado|ja mandei o pix)\b/, flag: "promiseExecuted", fix: "a promessa NÃO foi registrada pelo sistema; não diga que foi" },
  { id: "escalation_claim", re: /\b(ja encaminhei|foi encaminhad[oa]|encaminhei para o gerente|ja passei para o gerente|o gerente ja recebeu|caso ja esta com o gerente|o gerente vai entrar em contato)\b/, flag: "escalationSent", fix: "o encaminhamento ainda NÃO foi confirmado pelo sistema; não diga que foi enviado antes do sucesso da ferramenta" }
];
// Jeito de falar (não é regra de dinheiro): idioma e frase de espera. Não vira fala de correção;
// o servidor só registra no log e manda o lembrete junto da próxima resposta de ferramenta.
const STYLE_RULES = [
  { id: "idioma", re: /\b(hablando|hablar|usted|ustedes|gracias|estoy|senora|buenos|buenas|llamo|llamando|quiere|necesita|puede)\b/, fix: "Fale só em português do Brasil, sem nenhuma palavra em espanhol." },
  { id: "frase_de_espera", re: /\b(um momento|um instante|um minutinho|so um minuto|um minuto por favor|aguarde|aguarda um pouco)\b/, fix: "Não use frase de espera como 'um momento', 'um instante' ou 'só um minutinho'; responda direto." }
];
export function checkModelStyle(text, callState) {
  const t = norm(text);
  const out = [];
  if (!t) return out;
  callState.styleFlags = callState.styleFlags || {};
  callState.styleCounts = callState.styleCounts || {};
  callState.styleTurns = callState.styleTurns || {};
  for (const r of STYLE_RULES) {
    if (!r.re.test(t)) continue;
    const turn = callState.modelTurnCount || 0;
    if (callState.styleTurns[r.id] !== turn) {
      callState.styleTurns[r.id] = turn;
      callState.styleCounts[r.id] = (callState.styleCounts[r.id] || 0) + 1;
    }
    if (!callState.styleFlags[r.id]) {
      callState.styleFlags[r.id] = true;
      out.push({ id: r.id, reminder: r.fix });
    }
  }
  return out;
}

export function checkModelSpeech(text, callState) {
  const t = norm(text);
  const out = [];
  if (!t) return out;
  callState.speechFlags = callState.speechFlags || {};
  for (const r of SPEECH_RULES) {
    // An explicit refusal is not an unauthorized offer.
    const refusalOnly = r.id === "installments"
      && /\bnao (?:posso|podemos|permite|permitem|temos|ha|existe|esta autorizado|e autorizado|consigo|oferecemos)\b/.test(t)
      && !/\b(posso|podemos|consigo|conseguimos|da pra|da para|vamos|vou)\s+(?:te\s+)?(?:parcelar|dividir|fazer em|oferecer parcelamento)\b/.test(t.replace(/\bnao\s+(?:posso|podemos|consigo|conseguimos)\s+(?:te\s+)?(?:parcelar|dividir|oferecer parcelamento)\b/g, ""));
    const validatedOffer = r.id === "installments" && !!callState.verifiedCustomer
      && !!callState.negotiationQuote && !callState.paymentClaimDetected;
    // Permite esclarecimento neutro e condicional, não ameaças nem pressão.
    const legalExplanation = r.id === "threat"
      && /\b(?:quando cabivel|se cabivel|quando preenchidos os requisitos|depende de analise|depende de decisao judicial|nao cancela|nao posso afirmar)\b/.test(t)
      && !/\b(?:vai perder|perdera|vamos tomar|vou tomar|vai bloquear|vamos bloquear|vai trancar|vai ser protestad[oa]|sera protestad[oa]|se nao pagar|senao)\b/.test(t);
    if (r.re.test(t) && !refusalOnly && !validatedOffer && !legalExplanation && !callState.speechFlags[r.id]) {
      callState.speechFlags[r.id] = true;
      out.push({ id: r.id, correction: "Aviso do sistema: " + r.fix + ". Se você ofereceu ou deu a entender isso, corrija agora com naturalidade, em uma frase. Se só disse que não existe, apenas continue." });
    }
  }
  for (const c of CLAIMS) {
    if (c.re.test(t) && !callState[c.flag] && !callState.speechFlags[c.id]) {
      callState.speechFlags[c.id] = true;
      out.push({ id: c.id, correction: "Aviso do sistema: " + c.fix + ". Corrija agora com naturalidade e diga qual é o próximo passo real." });
    }
  }
  return out;
}

// Junta os pedaços da transcrição de uma mesma fala da cliente.
// Eco: a voz da própria IA voltando pelo telefone (viva-voz, aparelho perto de outro) chega
// como se fosse a fala da cliente. Se quase todas as palavras do que "a cliente disse" acabaram
// de sair da boca da IA, é eco: não vale como resposta (nunca confirma identidade nem promessa).
const ECHO_WINDOW_MS = 12000;
const words = t => norm(t).split(/\s+/).filter(w => w.length > 1);
export function isLikelyEcho(userText, recentModelText) {
  const u = words(userText);
  if (u.length < 3) return false; // "sim", "sou eu" curtos nunca são descartados
  const m = new Set(words(recentModelText));
  if (!m.size) return false;
  const hits = u.filter(w => m.has(w)).length;
  return hits / u.length >= 0.8;
}
function recentModelSpeech(callState, now) {
  callState.modelSpoken = (callState.modelSpoken || []).filter(x => now - x.at <= ECHO_WINDOW_MS);
  return callState.modelSpoken.map(x => x.text).join(" ") + " " + (callState.modelTurnText || "");
}
export function appendUserTranscript(callState, piece, now = Date.now()) {
  if (callState.lastSpeaker !== "user") {
    callState.userTurn = (callState.userTurn || 0) + 1;
    callState.userTurnText = "";
    callState.userTurnEcho = false;
  }
  callState.userTurnText = ((callState.userTurnText || "") + piece).replace(/\s+/g, " ").trimStart();
  callState.lastSpeaker = "user";
  if (isLikelyEcho(callState.userTurnText, recentModelSpeech(callState, now))) {
    if (!callState.userTurnEcho) callState.echoCount = (callState.echoCount || 0) + 1;
    callState.userTurnEcho = true;
    return; // não conta como resposta da cliente
  }
  callState.userTurnEcho = false;
  callState.lastUserUtterance = callState.userTurnText;
  callState.lastUserUtteranceAt = now;
  callState.lastValidUserTurn = callState.userTurn;
  // Marca uma alegação de pagamento feita pela própria cliente. A escalada fica bloqueada
  // até que o fluxo estruturado de investigação reúna os dados ou a cliente recuse informar.
  const customerText = norm(callState.userTurnText);
  if (/\b(ja paguei|paguei|ja esta pago|esta pago|ja quitei|quitei|fiz (um )?pix|passei (um )?pix|transferi|depositei|entreguei (o )?dinheiro|dei (o )?dinheiro|paguei uma parte|paguei metade|o vendedor recebeu)\b/.test(customerText)) {
    callState.paymentClaimDetected = true;
  }
}
export function appendModelTranscript(callState, piece, now = Date.now()) {
  if (callState.lastSpeaker !== "model") {
    callState.modelTurnText = "";
    callState.modelTurnCount = (callState.modelTurnCount || 0) + 1;
  }
  callState.modelTurnText = ((callState.modelTurnText || "") + piece).replace(/\s+/g, " ").trimStart();
  callState.lastSpeaker = "model";
  callState.modelSpoken = (callState.modelSpoken || []).filter(x => now - x.at <= ECHO_WINDOW_MS);
  callState.modelSpoken.push({ text: piece, at: now });
  return callState.modelTurnText;
}
