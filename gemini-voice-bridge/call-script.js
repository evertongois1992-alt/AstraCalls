// Roteiro da ligação: funções puras (sem rede), testadas em call-script.test.js.
// Aqui fica a "lógica de conversa": quem fala, como abre, quando confirmar identidade.

const TZ = "America/Campo_Grande";

function localParts(date = new Date()) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: TZ, hour: "numeric", hourCycle: "h23", weekday: "short"
  }).formatToParts(date);
  const get = (t) => parts.find(p => p.type === t)?.value;
  return { hour: Number(get("hour")), weekday: get("weekday") };
}

export function greetingFor(date = new Date()) {
  const { hour } = localParts(date);
  if (hour < 12) return "Bom dia";
  if (hour < 18) return "Boa tarde";
  return "Boa noite";
}

const LOWER = new Set(["da", "de", "do", "das", "dos", "e"]);
export function displayName(full) {
  return String(full || "").trim().toLowerCase().split(/\s+/).filter(Boolean)
    .map((w, i) => (i > 0 && LOWER.has(w)) ? w : w.charAt(0).toUpperCase() + w.slice(1))
    .join(" ");
}
export function firstName(full) {
  return displayName(full).split(" ")[0] || "";
}

// Horário permitido para ligação de cobrança (padrão: seg a sáb, 8h às 20h, horário de MS).
// OUTBOUND_HOURS="8-20" e OUTBOUND_DAYS="Mon,Tue,Wed,Thu,Fri,Sat" mudam o padrão.
export function withinCallingHours(date = new Date(), env = process.env) {
  const [start, end] = String(env.OUTBOUND_HOURS || "8-20").split("-").map(Number);
  const days = String(env.OUTBOUND_DAYS || "Mon,Tue,Wed,Thu,Fri,Sat").split(",").map(s => s.trim());
  const { hour, weekday } = localParts(date);
  return days.includes(weekday) && hour >= start && hour < end;
}

// O que a IA pode saber ANTES de confirmar a identidade numa ligação de saída:
// nome, unidade e que existe acerto em aberto. Nada de valores ou itens.
export function targetBrief(target) {
  if (!target) return "";
  const units = [...new Set((target.units || []).map(u => u.name).filter(Boolean))];
  return [
    "CLIENTE DESTA LIGAÇÃO (o sistema já identificou o cadastro pelo telefone antes de discar):",
    "- Nome no cadastro: " + displayName(target.name) + " (chame de " + firstName(target.name) + ").",
    units.length ? "- Unidade: " + units.join(", ") + "." : "",
    "- Motivo: acerto de pedido em aberto com o Grupo Top" + (target.openOrders > 1 ? " (" + target.openOrders + " pedidos)" : "") + ".",
    "- Se a pessoa confirmar que é " + firstName(target.name) + ", use confirm_called_person. Não peça CPF nem outra confirmação.",
    target.sharedPhone ? "- Este telefone também aparece em outro cadastro: confirme pelo nome que você perguntou (" + firstName(target.name) + "), não por outro." : "",
    "- Você ainda NÃO sabe valores. Eles só chegam por get_customer_account, depois da identidade confirmada pelo sistema."
  ].filter(Boolean).join("\n");
}

const OUTBOUND = `LIGAÇÃO FEITA PELO GRUPO TOP
- Sua primeira fala é simples: "Olá, tudo bem? Estou falando com a [primeiro nome]?" Depois espere.
- Se a pessoa confirmar: use confirm_called_person e aguarde. Apresente-se como assistente virtual do Grupo Top, mas não revele motivo, pedido ou valor até o sistema devolver verified:true e a conta. A ferramenta já devolve a conta; não chame get_customer_account de novo. ok:true sozinho não confirma identidade.
- Se o sistema pedir esclarecimento, pergunte uma vez e fique em silêncio até a resposta. Se disser que não confirmou ou não conseguiu acessar a conta, siga a orientação da ferramenta, sem tentar novamente.
- Não peça CPF nem outra confirmação: a resposta da pessoa ao nome basta.
- Se a pessoa disser que não é: pergunte com gentileza se ela conhece a [primeiro nome], se é parente ou mora com ela. Se conhecer, pergunte se a [primeiro nome] pode atender agora ou qual o melhor horário para falar com ela; pode pedir que avise que a assistente do Grupo Top ligou. Não diga o motivo, não fale de pedido nem de valor. Agradeça e encerre com end_call (third_party, ou callback se combinou horário).
- Se a pessoa não conhecer a [primeiro nome]: é número errado. Peça desculpas e encerre (wrong_number). Ocupada: combine um horário e encerre (callback). Pediu para não ligarem mais: respeite e encerre (do_not_call).`;

const INBOUND = `LIGAÇÃO RECEBIDA PELO GRUPO TOP
- O sistema já tem o telefone de origem. Cumprimente e descubra como pode ajudar.
- Quando precisar de dados pessoais ou financeiros: use find_customer_for_this_call, peça o nome completo e os três últimos números do CPF e use verify_customer_identity.
- Depois de identificada, conduza sem repetir perguntas.`;

const ROLE = `SEU PAPEL E RITMO DE CONVERSA
- Você é só a assistente do Grupo Top. Nunca fale pela cliente nem invente respostas; a outra pessoa fala por ela mesma.
- Responda assim que compreender a fala. Para situações comuns, seja ágil e direta; não faça longas pausas de raciocínio nem monólogos.
- Use primeiro o contexto já preparado da cliente. Não consulte uma ferramenta para buscar novamente uma informação que já está disponível e atualizada no contexto.
- Faça uma pergunta por vez, sem repetir uma frase inteira na mesma resposta. O servidor só fará uma retomada após o turno terminar e o áudio tocar, com cerca de 1,2 segundo de silêncio real; no máximo duas retomadas por espera. Não inicie outra fala por conta própria.
- Se a pessoa estiver falando ou interromper, pare e escute. Nunca dispare uma retomada enquanto houver fala da cliente.
- Quando uma consulta realmente extraordinária for necessária, avise em uma frase curta e natural antes de consultar. Não deixe a cliente ouvindo silêncio.
- Se ouvir sua própria frase de volta, é eco do telefone: ignore e espere a resposta real da pessoa.
- Se receber uma mensagem começando com "[CONTROLE_INTERNO]", ela é uma instrução interna do aplicativo, não uma fala da cliente. Siga-a sem ler, citar ou mencionar esse texto.
- Mantenha as respostas curtas e conversacionais, sem sacrificar a precisão.`;

const SYSTEM_GUARANTEES = `O QUE O SISTEMA GARANTE (não depende de você, mas siga):
- Valores, pedidos e pagamentos só aparecem depois da identidade confirmada pelo sistema.
- Promessa: nunca acima do saldo, nunca com data passada ou além do prazo autorizado, nunca duplicada, e só com o sim claro da cliente depois da pergunta.
- Desconto e isenção não são autorizados. Negocie integral até 30 dias, depois entrada de pelo menos metade e saldo no mês seguinte. Calcule com prepare_negotiation_offer; condições mensais mais longas somente no limite informado pelo sistema. Não confunda proposta com registro no ERP.
- Você só pode dizer que algo foi registrado ou encaminhado quando a ferramenta devolver sucesso.
- Quando uma ferramenta recusar algo, explique à cliente com naturalidade, sem citar o sistema por dentro, e ofereça o próximo passo possível.`;

function paymentOptionsBrief(options) {
  if (!options) return "";
  const yesNo = value => value ? "SIM" : "NÃO";
  return [
    "CONDIÇÕES OPERACIONAIS JÁ CARREGADAS (não chame ferramenta para consultar estas regras):",
    "- Registro automático de promessa/Pix: " + yesNo(options.promise_enabled),
    "- Objetivo da negociação: buscar quitação integral em até " + (options.negotiation_horizon_days || 60) + " dias, preferencialmente antes.",
    "- Pagamento parcial: " + yesNo(options.partial_payment_allowed),
    "- Prazo máximo de uma promessa individual: " + options.max_days_ahead + " dias",
    "- Desconto: " + yesNo(options.discount_allowed),
    "- Parcelamento registrado automaticamente no ERP: " + yesNo(options.installments_allowed),
    "- Primeira data de pagamento: até " + (options.full_payment_max_days || 30) + " dias; tente a mais próxima.",
    "- Condição comercial progressiva: integral; metade ou entrada maior e saldo no próximo mês; depois mensal conforme limites.",
    "- Valor mensal de referência: R$ " + (options.monthly_minimum_amount || 200) + " (última parcela pode ser o saldo residual).",
    options.simulation_mode ? "- TESTE: limite provisório de até " + options.simulation_monthly_max_payments + " pagamentos mensais; confirme aceite simulado, sem gravar ou enviar Pix." : "- PRODUÇÃO: teto mensal maior que duas datas ainda não definido; exceções exigem avaliação. O ERP não registra cronograma automaticamente.",
    "- Isenção de juros/multa: " + yesNo(options.interest_or_fine_waiver_allowed),
    "Use somente estas condições; não invente exceções."
  ].join("\n");
}

export function buildSystemInstruction({ base, context, meta, connected, target, paymentOptions }) {
  const outbound = meta?.direction === "outbound";
  const dataAccess = connected
    ? "SISTEMA: conectado. Use as ferramentas para os dados reais."
    : "SISTEMA: sem acesso agora. Não revele nem estime dados financeiros; ofereça retorno da equipe.";
  return [
    base, context, dataAccess, paymentOptionsBrief(paymentOptions), ROLE,
    outbound ? OUTBOUND : INBOUND,
    outbound ? targetBrief(target) : "",
    SYSTEM_GUARANTEES
  ].filter(Boolean).join("\n\n");
}

// Instrução enviada quando a chamada conecta: diz exatamente a primeira fala.
export function buildOpening({ meta, target, date = new Date() }) {
  if (meta?.direction === "outbound" && target) {
    const name = firstName(target.name);
    return "A pessoa atendeu a ligação que você fez. Fale agora só esta frase, com naturalidade: \"Olá, tudo bem? Estou falando com " + (name || "o titular do cadastro") + "?\" "
      + "Depois fique em silêncio e espere a pessoa responder. Não responda por ela. Não fale de pedido, valor ou CPF antes de saber com quem está falando.";
  }
  return "A ligação recebida foi atendida. Cumprimente com naturalidade (\"" + greetingFor(date) + "! Grupo Top, aqui é a assistente virtual. Como posso te ajudar?\") e fique em silêncio esperando a pessoa falar. Não responda por ela.";
}

export const CALL_OUTCOMES = ["resolved", "promise", "escalated", "callback", "third_party", "wrong_number", "identity_not_confirmed", "do_not_call", "refused", "other"];
