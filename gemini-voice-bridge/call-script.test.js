import test from "node:test";
import assert from "node:assert/strict";
import { buildLiveInstructions, BACKEND_VOICE_FORMAT, greetingFor, firstName, displayName, withinCallingHours, buildOpening, buildSystemInstruction, targetBrief } from "./call-script.js";

// 15:00 UTC = 11:00 em Campo Grande (UTC-4)
const sabado11h = new Date("2026-12-12T15:00:00Z");
const sabado19h = new Date("2026-12-12T23:00:00Z");
const domingo11h = new Date("2026-12-13T15:00:00Z");
const target = { id: "x", ref: "C1", name: "MARIA DAS DORES SILVA", cpf: "12345678901", units: [{ id: "u", name: "Polo Dourados" }], openOrders: 2 };

test("nome falado de forma natural", () => {
  assert.equal(displayName("MARIA DAS DORES SILVA"), "Maria das Dores Silva");
  assert.equal(firstName("MARIA DAS DORES SILVA"), "Maria");
});

test("cumprimento segue o horário de MS", () => {
  assert.equal(greetingFor(sabado11h), "Bom dia");
  assert.equal(greetingFor(new Date("2026-12-12T18:30:00Z")), "Boa tarde");
  assert.equal(greetingFor(sabado19h), "Boa noite");
});

test("horário de ligação: seg a sáb, 8h às 20h por padrão", () => {
  assert.equal(withinCallingHours(sabado11h, {}), true);
  assert.equal(withinCallingHours(domingo11h, {}), false);
  assert.equal(withinCallingHours(new Date("2026-12-12T11:00:00Z"), {}), false); // 7h em MS
  assert.equal(withinCallingHours(domingo11h, { OUTBOUND_DAYS: "Sun" }), true);
});

test("abertura da saída: 'Olá, tudo bem? Estou falando com Maria?' e nada de CPF", () => {
  const o = buildOpening({ meta: { direction: "outbound" }, target, date: sabado11h });
  assert.match(o, /Olá, tudo bem\? Estou falando com Maria\?/);
  assert.doesNotMatch(o.split("Depois")[0], /CPF|valor|pedido/);
});

test("abertura da entrada: pergunta como ajudar", () => {
  const o = buildOpening({ meta: { direction: "inbound" }, date: sabado19h });
  assert.match(o, /Grupo Top/);
  assert.doesNotMatch(o, /assistente virtual|intelig[eê]ncia artificial/);
  assert.match(buildOpening({ meta: { direction: "inbound" }, date: sabado19h, assistantName: "Ana" }), /Grupo Top, aqui é a Ana\./);
});

test("o que a IA sabe antes da identidade: nome e motivo, sem valores", () => {
  const b = targetBrief(target);
  assert.match(b, /Maria das Dores Silva/);
  assert.match(b, /2 pedidos/);
  assert.doesNotMatch(b, /R\$|\d+,\d{2}/);
  assert.doesNotMatch(b, /123|901/); // nada do CPF
});

test("instrução de saída: confirma só pelo nome, sem CPF; quem não é a cliente não ouve o motivo", () => {
  const out = buildSystemInstruction({ base: "PERSONA", context: "REGRAS", meta: { direction: "outbound" }, connected: true, target });
  assert.match(out, /^IDIOMA \(regra número um\)/); // idioma antes de tudo, recomendação do Google
  assert.match(out, /\n\nPERSONA\n\n/);
  assert.match(out, /LIGAÇÃO FEITA PELO GRUPO TOP/);
  assert.match(out, /é número errado/);
  assert.match(out, /chame de Maria/);
  assert.match(out, /Não peça CPF nem outra confirmação/);
  assert.match(out, /se ela conhece a \[primeiro nome\], se é parente/);
  assert.doesNotMatch(out, /três últimos números do CPF/);
  assert.match(out, /O QUE O SISTEMA GARANTE/);
  const shared = buildSystemInstruction({ base: "P", context: "R", meta: { direction: "outbound" }, connected: true, target: { ...target, sharedPhone: true } });
  assert.match(shared, /também aparece em outro cadastro/);
  assert.doesNotMatch(shared, /três últimos números do CPF/);
  const inb = buildSystemInstruction({ base: "P", context: "R", meta: { direction: "inbound" }, connected: true });
  assert.match(inb, /LIGAÇÃO RECEBIDA/);
  assert.match(inb, /nome completo e os três últimos números do CPF/);
  assert.doesNotMatch(inb, /CLIENTE DESTA LIGAÇÃO/);
});

test("papel: a IA nunca fala pela cliente e espera depois de perguntar", () => {
  const out = buildSystemInstruction({ base: "P", context: "R", meta: { direction: "outbound" }, connected: true, target });
  assert.match(out, /Nunca fale pela cliente/);
  assert.match(buildOpening({ meta: { direction: "outbound" }, target }), /Não responda por ela/);
});

test("papel vale também para a ligação recebida", () => {
  const inb = buildSystemInstruction({ base: "P", context: "R", meta: { direction: "inbound" }, connected: true });
  assert.match(inb, /Nunca fale pela cliente/);
  assert.match(buildOpening({ meta: { direction: "inbound" } }), /Não responda por ela/);
});

test("instrução de negociação: prioriza quitação integral em até 60 dias e respeita os limites", () => {
  const out = buildSystemInstruction({
    base: "PERSONA",
    context: "REGRAS",
    meta: { direction: "outbound" },
    connected: true,
    target,
    paymentOptions: {
      promise_enabled: false,
      partial_payment_allowed: true,
      max_days_ahead: 60,
      negotiation_horizon_days: 60,
      discount_allowed: false,
      installments_allowed: false,
      interest_or_fine_waiver_allowed: false
    }
  });
  assert.match(out, /quitação integral em até 60 dias/);
  assert.match(out, /Registro automático de promessa\/Pix: NÃO/);
  assert.match(out, /Parcelamento registrado automaticamente no ERP: NÃO/);
  assert.match(out, /Primeira data de pagamento: até 30 dias/);
  assert.match(out, /Desconto: NÃO/);
});

test("os dois provedores recebem o mesmo jeito de falar: só português, sem frase de espera, sem se anunciar como IA", () => {
  const backend = buildSystemInstruction({ base: "P", context: "R", meta: { direction: "outbound" }, connected: true, target });
  const live = buildLiveInstructions({ meta: { direction: "outbound" }, target });
  for (const text of [backend, live]) {
    assert.match(text, /RESPOND UNMISTAKABLY IN BRAZILIAN PORTUGUESE/);
    assert.match(text, /nunca "hablando"/);
    assert.match(text, /Nunca use frase de espera, nem disfarçada: "um momento"/);
    assert.match(text, /Cumprimente uma vez só/);
    assert.match(text, /Nunca peça de novo o que a pessoa já respondeu/);
    assert.match(text, /diga só que é do Grupo Top/);
    assert.match(text, /Não se anuncie como assistente virtual/);
    assert.match(text, /responda com sinceridade, numa frase, que é uma assistente virtual/);
    assert.match(text, /Nunca diga nem dê a entender que é uma pessoa humana/);
  }
  assert.doesNotMatch(backend, /Apresente-se como assistente virtual/);
});

test("nome da assistente só quando perguntarem, configurável", () => {
  assert.match(buildSystemInstruction({ base: "P", context: "R", meta: { direction: "outbound" }, connected: true, target, assistantName: "Ana" }), /"Sou a Ana, do Grupo Top"/);
  assert.match(buildSystemInstruction({ base: "P", context: "R", meta: { direction: "outbound" }, connected: true, target }), /"Sou a assistente do Grupo Top"/);
});

test("abertura uma vez só, em português, sem recomeçar se a pessoa disser alô", () => {
  const o = buildOpening({ meta: { direction: "outbound" }, target });
  assert.match(o, /^Em português do Brasil\./);
  assert.match(o, /não recomece: complete só a pergunta, uma vez/);
  const live = buildLiveInstructions({ meta: { direction: "outbound" }, target });
  assert.match(live, /Olá, tudo bem\? Estou falando com a Maria\?/);
  assert.match(live, /"você está falando com a Maria" são a resposta à sua pergunta/);
});

test("voz da OpenAI: delega a despedida para o backend registrar o resultado e encerrar", () => {
  const live = buildLiveInstructions({ meta: { direction: "outbound" }, target });
  assert.match(live, /Backchannel policy:/);
  assert.match(live, /Interruption policy:/);
  assert.match(live, /Delegation policy:/);
  assert.match(live, /a conversa termina \(despedida/);
  assert.match(live, /Do not delegate when: .*pergunta seu nome ou se você é uma IA/);
  assert.match(BACKEND_VOICE_FORMAT, /chame end_call na mesma resposta/);
});
