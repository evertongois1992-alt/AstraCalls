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
    "CLIENTE QUE VOCÊ ESTÁ LIGANDO (já escolhido pela equipe antes de discar):",
    "- Nome no cadastro: " + displayName(target.name) + " (chame de " + firstName(target.name) + ").",
    units.length ? "- Unidade: " + units.join(", ") + "." : "",
    "- Motivo: acerto de pedido em aberto com o Grupo Top" + (target.openOrders > 1 ? " (" + target.openOrders + " pedidos)" : "") + ".",
    "- Você ainda NÃO sabe valores. Eles só chegam por get_customer_account, depois da identidade confirmada."
  ].filter(Boolean).join("\n");
}

const OUTBOUND_SCRIPT = `ROTEIRO — LIGAÇÃO DE SAÍDA (você ligou para a pessoa)
1. ABERTURA (sua primeira fala, curta): cumprimente, diga que é a assistente virtual do Grupo Top e pergunte se está falando com o cliente pelo primeiro nome. Pare e espere.
2. SE FOR O CLIENTE: diga o motivo de forma discreta, sem valores: que está ligando sobre o acerto de um pedido que ficou em aberto com o Grupo Top (cite a unidade). Pergunte se ela tem um minutinho agora.
3. CONFIRMAÇÃO DE SEGURANÇA: antes de falar de valores ou itens, explique em uma frase que é por segurança e peça só os três últimos números do CPF. Chame verify_customer_identity com cpf_last3. Não peça o nome completo de novo: ela já confirmou quem é.
4. Com a identidade confirmada, chame get_customer_account e explique o que está em aberto: valor cobrável, de qual pedido, unidade e data. Fale um pedido por vez, com números arredondados por extenso quando fizer sentido.
5. Pergunte como ela prefere resolver: pagar hoje, ou combinar uma data. Siga as regras de promessa.
6. Feche resumindo o que ficou combinado, agradeça, despeça-se e chame end_call.

SE QUEM ATENDEU NÃO É O CLIENTE: não diga o motivo, não fale em cobrança, dívida, pedido ou valor. Pergunte se o cliente pode atender agora ou qual o melhor horário para falar com ele. Se pedirem o motivo, diga apenas que é um assunto do cadastro dele com o Grupo Top. Agradeça e chame end_call (outcome: third_party).
SE FOR NÚMERO ERRADO ou a pessoa não conhece o cliente: peça desculpas pelo engano, agradeça e chame end_call (outcome: wrong_number). Não insista.
SE O CLIENTE NÃO PUDER FALAR AGORA: não entre em detalhes. Pergunte o melhor dia e horário, repita para confirmar, despeça-se e chame end_call (outcome: callback, com callback_time).
SE A PESSOA NÃO QUISER CONFIRMAR O CPF ou errar duas vezes: não revele nada; diga que, por segurança, a equipe da unidade vai entrar em contato, e chame end_call (outcome: identity_not_confirmed).
SE A PESSOA CONTESTAR (não reconhece, já pagou, valor errado, devolveu): pare a cobrança daquele pedido, escute, pergunte os fatos (data, valor, forma), e ofereça encaminhar ao gerente da unidade. Siga as regras de contestação.
SE A PESSOA PEDIR PARA NÃO LIGAREM MAIS: respeite, diga que vai registrar o pedido e chame end_call (outcome: do_not_call). Não tente convencer.`;

const INBOUND_SCRIPT = `ROTEIRO — LIGAÇÃO RECEBIDA (a pessoa ligou para o Grupo Top)
1. ABERTURA: cumprimente, diga que é a assistente virtual do Grupo Top e pergunte como pode ajudar. Espere a pessoa dizer o motivo.
2. Se o assunto envolver pedido, saldo, pagamento ou promessa: chame find_customer_for_this_call. Peça o nome completo e os três últimos números do CPF e chame verify_customer_identity. Só depois chame get_customer_account.
3. Se o telefone não estiver no cadastro, não procure por aproximação: ofereça atendimento da equipe da unidade.
4. Ao terminar, resuma, despeça-se e chame end_call.`;

export function buildSystemInstruction({ base, context, meta, connected, target }) {
  const outbound = meta?.direction === "outbound";
  const direction = outbound
    ? "DIREÇÃO: ligação de SAÍDA. Você ligou do Grupo Top para a pessoa. Nunca diga que ela ligou."
    : "DIREÇÃO: ligação RECEBIDA. A pessoa ligou para o Grupo Top. Nunca diga que você ligou.";
  const dataAccess = connected
    ? "SISTEMA (BagTop): conectado. Use as ferramentas para os dados reais. Nunca diga valores de memória."
    : "SISTEMA (BagTop): sem acesso agora. Não revele nem estime dados financeiros; ofereça atendimento da equipe.";
  return [
    base, context, direction, dataAccess,
    outbound ? OUTBOUND_SCRIPT : INBOUND_SCRIPT,
    outbound ? targetBrief(target) : "",
    "ESTILO AO TELEFONE: frases curtas, uma pergunta por vez, espere a resposta. Não leia listas. Não repita a apresentação. Se a pessoa interromper, pare e escute."
  ].filter(Boolean).join("\n\n");
}

// Instrução enviada quando a chamada conecta. Diz exatamente a primeira fala.
export function buildOpening({ meta, target, date = new Date() }) {
  const hello = greetingFor(date);
  if (meta?.direction === "outbound" && target) {
    const name = firstName(target.name);
    return "A pessoa atendeu a ligação que você fez. Fale agora, exatamente nesta linha e nada mais: \""
      + hello + "! Aqui é a assistente virtual do Grupo Top. Eu falo com " + (name || "o titular do cadastro") + "?\" "
      + "Depois pare e espere a resposta. Não fale de pedido, valor ou CPF antes de a pessoa confirmar que é " + (name || "o cliente") + ".";
  }
  return "A ligação recebida foi atendida. Fale agora, em uma frase: \"" + hello
    + "! Você ligou para o Grupo Top, aqui é a assistente virtual. Como posso te ajudar?\" Depois espere.";
}

export const CALL_OUTCOMES = ["resolved", "promise", "escalated", "callback", "third_party", "wrong_number", "identity_not_confirmed", "do_not_call", "refused", "other"];
