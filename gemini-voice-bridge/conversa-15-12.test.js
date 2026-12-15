// Cada erro da ligação de teste de 15/12 (Rosana, nota vencida, R$ 412,90) vira um teste,
// para não voltar. O que depende só do modelo fica garantido no roteiro; o resto, no código.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { identityAffirmative, affirmative, buildNegotiationOffer, allowedPaymentOptions, checkModelStyle, appendModelTranscript, appendUserTranscript } from "./rules.js";
import { ConversationTurnGate, sentenceLooksCut } from "./conversation-control.js";
import { buildSystemInstruction, buildLiveInstructions } from "./call-script.js";
import { outcomeWithoutEndCall } from "./voice-style.js";

const prompt = await readFile(new URL("./agente-prompt.md", import.meta.url), "utf8");
const target = { id: "c", ref: "C1", name: "ROSANA TESTE", cpf: "00000000602", units: [{ id: "u", name: "Polo Enxoval" }], openOrders: 1 };
const script = buildSystemInstruction({ base: prompt, context: "", meta: { direction: "outbound" }, connected: true, target });
const live = buildLiveInstructions({ meta: { direction: "outbound" }, target });
const base = { order: { id: "o1", balance: 412.90, eligibility: "collectible" }, today: "2026-12-15",
  options: allowedPaymentOptions({}, { test: true }), promisesStatus: "ok", existingPromises: [] };

test("erro 01: 'Você está falando com a Rosana, por quê?' confirma sem pedir de novo", () => {
  assert.equal(identityAffirmative("Você está falando com a Rosana, por quê?", "Rosana"), true);
});

test("erro 02: apresentação curta (quem, motivo, saldo, pergunta); Pix só se ela perguntar", () => {
  assert.match(script, /Fale curto: quem é, o motivo, o saldo e uma pergunta/);
  assert.match(script, /Pagamentos já feitos e outros detalhes só se ela perguntar/);
  assert.match(script, /agradeça no máximo uma vez seguida|Agradeça no máximo uma vez seguida/);
});

test("erro 03: 'hoje não' busca a data mais próxima, não o prazo máximo", () => {
  assert.match(prompt, /"Hoje não consigo" \| Ela não pediu 30 dias\. Busque a data mais próxima/);
  assert.match(prompt, /Nunca ofereça o prazo máximo de cara/);
  assert.match(live, /só diz \\?"hoje não consigo\\?" sem dar data/);
});

test("erro 04: antes dos valores, pergunta se a divisão cabe", () => {
  assert.match(prompt, /Ofereça UMA condição e pergunte se cabe, antes de pedir data/);
});

test("erro 05: 'tudo em 3/2' vira contraproposta: metade em 3/1 e o resto em 3/2, sem gerente", () => {
  const p = buildNegotiationOffer({ ...base, kind: "TWO_PAYMENTS", secondDueDate: "2027-02-03" });
  assert.equal(p.ok, true);
  assert.deepEqual(p.payments, [{ amount: 206.45, due_date: "2027-01-03" }, { amount: 206.45, due_date: "2027-02-03" }]);
  assert.match(prompt, /Não vá ao gerente ainda\. Contraproponha uma entrada antes e o resto na data dela/);
  // data perto demais: dá para quitar tudo nela
  assert.equal(buildNegotiationOffer({ ...base, kind: "TWO_PAYMENTS", secondDueDate: "2027-01-05" }).code, "USE_FULL");
  // regra de dinheiro continua no código: restante além de 60 dias é recusado
  assert.notEqual(buildNegotiationOffer({ ...base, kind: "TWO_PAYMENTS", secondDueDate: "2027-03-30" }).ok, true);
});

test("erro 06: gerente só depois de pelo menos uma contraproposta recusada", () => {
  assert.match(prompt, /Só depois de pelo menos uma contraproposta recusada/);
  assert.match(prompt, /O gerente recebe exceções, não negociações comuns/);
});

test("erro 07: frase de espera proibida nos dois provedores e contada no log", () => {
  for (const text of [script, live]) assert.match(text, /Nunca use frase de espera/);
  const cs = {};
  for (const fala of ["Um momento, por favor. Eu sou do Grupo Top.", "Ótimo, obrigada. Só um minutinho, por favor.", "Entendi, um minuto, por favor.", "Perfeito, um instante, por favor."]) {
    appendUserTranscript(cs, "ok");
    appendModelTranscript(cs, fala);
    checkModelStyle(cs.modelTurnText, cs);
  }
  assert.equal(cs.styleCounts.frase_de_espera, 4);
});

test("erro 08: despedida + encaminhamento -> resultado comercial 'escalated', separado do motivo técnico", () => {
  const r = outcomeWithoutEndCall({ escalationSent: true, modelTurnText: "Perfeito, então agradeço pela atenção e, assim que tivermos retorno, a equipe te avisa. Tenha um bom dia." });
  assert.equal(r.outcome, "escalated");
  assert.equal(r.ended_by, "cliente_desligou_apos_despedida");
});

test("Gemini 15/12: 'hablando' é pego e o roteiro manda só português", () => {
  assert.match(script, /^IDIOMA/);
  const cs = {};
  appendModelTranscript(cs, "Olá, tudo bem? Estou hablando com a Rosana?");
  assert.deepEqual(checkModelStyle(cs.modelTurnText, cs).map(v => v.id), ["idioma"]);
});

// ---- Segundo teste de 15/12 (12h09 OpenAI, 12h12 Gemini), depois da publicação ----

test("12h09: 'Autorizo' é um sim (antes a IA pediu 'diga sim' de novo)", () => {
  for (const yes of ["Autorizo", "autorizo sim", "Pode mandar", "Claro", "Com certeza", "Aceito"]) assert.equal(affirmative(yes), true, yes);
  for (const no of ["Não autorizo", "Não, espera", "Deixa eu pensar"]) assert.equal(affirmative(no), false, no);
});

test("12h09: frase de espera disfarçada também é pega", () => {
  const cs = {};
  for (const fala of ["Certo, deixa eu ver uma opção aqui pra você.", "Entendi. Deixa eu dar uma olhadinha.", "Claro. Deixa eu conferir isso pra você.", "Ok. Só um segundo.", "Perfeito, obrigada. Só um segundinho."]) {
    appendUserTranscript(cs, "ok");
    appendModelTranscript(cs, fala);
    checkModelStyle(cs.modelTurnText, cs);
  }
  assert.equal(cs.styleCounts.frase_de_espera, 5);
  for (const text of [script, live]) assert.match(text, /"deixa eu ver aqui", "deixa eu conferir", "deixa eu dar uma olhadinha"/);
});

test("12h09: oferece uma condição e pergunta se cabe, antes de pedir o dia", () => {
  assert.match(prompt, /Ofereça UMA condição e pergunte se cabe, antes de pedir data/);
  assert.match(prompt, /Só depois do sim pergunte o dia/);
});

test("12h09: 'só consigo começar em 30 dias' + 3 vezes: explica o motivo e oferece o que cabe", () => {
  const r = buildNegotiationOffer({ ...base, kind: "MONTHLY", firstDueDate: "2027-01-14" });
  assert.equal(r.code, "FIRST_DATE_OUTSIDE_LIMIT");
  assert.match(r.message, /primeira parcela fica em até 7 dias/);
  assert.match(r.message, /ofereça o que cabe: uma entrada em até 30 dias e o resto em até 60 dias/);
  assert.equal(buildNegotiationOffer({ ...base, kind: "TWO_PAYMENTS", firstDueDate: "2027-01-14", secondDueDate: "2027-02-13" }).ok, true);
  assert.match(prompt, /diga o motivo em uma frase simples e já ofereça a que cabe/);
});

test("12h09: a voz da OpenAI explica as condições sem delegar e espera em silêncio", () => {
  assert.match(live, /quer saber como pode pagar, quanto fica dividido ou por que uma condição não dá/);
  assert.match(live, /Enquanto o backend trabalha: fique em silêncio/);
  assert.match(live, /\[CONTROLE_INTERNO\] são contexto interno/);
});

test("12h12 Gemini: frase cortada pede para terminar a frase, não 'Pode falar, estou te ouvindo'", () => {
  assert.equal(sentenceLooksCut("Se a gente dividir, você consegue metade agora no começo"), true);
  assert.equal(sentenceLooksCut("Você consegue ainda nesta semana?"), false);
  const gate = new ConversationTurnGate({ firstMs: 3000, secondMs: 4500 });
  gate.begin(1000); gate.observeAudio(1000);
  gate.observeText("Se a gente dividir, você consegue metade agora no começo", 1000);
  gate.complete(1100);
  assert.equal(gate.takeAction({ now: 1700, drained: true }), null);
  const a = gate.takeAction({ now: 2400, drained: true });
  assert.equal(a.kind, "finish_sentence");
  assert.match(a.text, /Termine a frase/);
});

test("12h12 Gemini: com pergunta completa, a retomada espera 3 s (antes 1,2 s)", () => {
  const gate = new ConversationTurnGate({ firstMs: 3000, secondMs: 4500 });
  gate.begin(1000); gate.observeAudio(1000);
  gate.observeText("Você consegue ainda nesta semana, ou qual dia fica bom?", 1000);
  gate.complete(1100);
  assert.equal(gate.takeAction({ now: 2400, drained: true }), null);
  assert.equal(gate.takeAction({ now: 4200, drained: true }).kind, "nudge");
});
