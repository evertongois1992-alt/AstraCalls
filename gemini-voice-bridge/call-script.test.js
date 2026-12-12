import test from "node:test";
import assert from "node:assert/strict";
import { greetingFor, firstName, displayName, withinCallingHours, buildOpening, buildSystemInstruction, targetBrief } from "./call-script.js";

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

test("abertura da saída: apresenta, chama pelo nome e não pede CPF", () => {
  const o = buildOpening({ meta: { direction: "outbound" }, target, date: sabado11h });
  assert.match(o, /Bom dia! Aqui é a assistente virtual do Grupo Top\. Eu falo com Maria\?/);
  assert.doesNotMatch(o.split("Depois")[0], /CPF/);
});

test("abertura da entrada: pergunta como ajudar", () => {
  const o = buildOpening({ meta: { direction: "inbound" }, date: sabado19h });
  assert.match(o, /Você ligou para o Grupo Top/);
});

test("o que a IA sabe antes da identidade: nome e motivo, sem valores", () => {
  const b = targetBrief(target);
  assert.match(b, /Maria das Dores Silva/);
  assert.match(b, /2 pedidos/);
  assert.doesNotMatch(b, /R\$|\d+,\d{2}/);
  assert.doesNotMatch(b, /123|901/); // nada do CPF
});

test("instrução de saída traz o roteiro de saída e o cliente; entrada não", () => {
  const out = buildSystemInstruction({ base: "B", context: "C", meta: { direction: "outbound" }, connected: true, target });
  assert.match(out, /ROTEIRO — LIGAÇÃO DE SAÍDA/);
  assert.match(out, /QUEM ATENDEU NÃO É O CLIENTE/);
  assert.match(out, /chame de Maria/);
  const inb = buildSystemInstruction({ base: "B", context: "C", meta: { direction: "inbound" }, connected: true });
  assert.match(inb, /ROTEIRO — LIGAÇÃO RECEBIDA/);
  assert.doesNotMatch(inb, /SAÍDA \(você ligou/);
});
