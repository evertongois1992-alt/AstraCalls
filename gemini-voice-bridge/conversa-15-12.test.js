// Cada erro da ligação de teste de 15/12 (Rosana, nota vencida, R$ 412,90) vira um teste,
// para não voltar. O que depende só do modelo fica garantido no roteiro; o resto, no código.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { identityAffirmative, buildNegotiationOffer, allowedPaymentOptions, checkModelStyle, appendModelTranscript, appendUserTranscript } from "./rules.js";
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
  assert.match(prompt, /Antes dos valores, veja se a divisão cabe/);
});

test("erro 05: 'tudo em 3/2' vira contraproposta: metade em 3/1 e o resto em 3/2, sem gerente", () => {
  const p = buildNegotiationOffer({ ...base, kind: "TWO_PAYMENTS", secondDueDate: "2027-02-03" });
  assert.equal(p.ok, true);
  assert.deepEqual(p.payments, [{ amount: 206.45, due_date: "2027-01-03" }, { amount: 206.45, due_date: "2027-02-03" }]);
  assert.match(prompt, /Não vá ao gerente ainda\. Contraproponha metade um mês antes e o resto na data dela/);
  // data perto demais: dá para quitar tudo nela
  assert.equal(buildNegotiationOffer({ ...base, kind: "TWO_PAYMENTS", secondDueDate: "2027-01-05" }).code, "USE_FULL");
  // regra de dinheiro continua no código: primeira parte além de 30 dias é recusada
  assert.equal(buildNegotiationOffer({ ...base, kind: "TWO_PAYMENTS", secondDueDate: "2027-03-30" }).code, "FIRST_DATE_OUTSIDE_LIMIT");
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
