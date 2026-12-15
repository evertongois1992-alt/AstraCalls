// Ligação de teste de 15/12 às 15h24 (OpenAI): a pessoa respondeu "também não consigo ainda
// essa semana, não" e a IA ficou uns 20 s calada até ela perguntar "tá aí?".
import test from "node:test";
import assert from "node:assert/strict";
import { isBackchannel, replyStallAction, replyStallInstruction, REPLY_STALL_MAX } from "./conversation-control.js";

function call(extra = {}) {
  return { lastAudioAt: 1000, lastCustomerSpeechAt: 2000, lastUserVoiceAt: 2000,
    lastUserUtterance: "Também não consigo ainda essa semana, não", ...extra };
}

test("IA calada 4 s depois da resposta da pessoa recebe pedido para responder", () => {
  const cs = call();
  assert.equal(replyStallAction(cs, { now: 5900 }), null);
  const a = replyStallAction(cs, { now: 6000 });
  assert.equal(a.kind, "reply_stall");
  assert.match(a.text, /Também não consigo ainda essa semana/);
  assert.match(a.text, /Responda agora/);
});

test("um pedido só por fala da pessoa", () => {
  const cs = call();
  assert.ok(replyStallAction(cs, { now: 6000 }));
  assert.equal(replyStallAction(cs, { now: 12000 }), null);
  cs.lastCustomerSpeechAt = 13000; cs.lastUserVoiceAt = 13000;
  assert.ok(replyStallAction(cs, { now: 17100 }));
});

test("não pede se a IA já respondeu depois da fala", () => {
  assert.equal(replyStallAction(call({ lastAudioAt: 2500 }), { now: 9000 }), null);
});

test("não pede enquanto o backend, uma ferramenta ou o áudio ainda estão em andamento", () => {
  assert.equal(replyStallAction(call(), { now: 9000, backendBusy: true }), null);
  assert.equal(replyStallAction(call(), { now: 9000, pendingTools: 1 }), null);
  assert.equal(replyStallAction(call(), { now: 9000, drained: false }), null);
  assert.equal(replyStallAction(call(), { now: 9000, mediaReady: false }), null);
});

test("espera a pessoa terminar de falar", () => {
  assert.equal(replyStallAction(call({ lastUserVoiceAt: 5500 }), { now: 9000 }), null);
  assert.ok(replyStallAction(call({ lastUserVoiceAt: 5500 }), { now: 9600 }));
});

test("antes da IA falar pela primeira vez não age (a abertura cuida disso)", () => {
  assert.equal(replyStallAction(call({ lastAudioAt: 0 }), { now: 9000 }), null);
});

test("no máximo três pedidos por ligação", () => {
  const cs = call();
  for (let i = 0; i < REPLY_STALL_MAX; i++) {
    cs.lastCustomerSpeechAt = cs.lastUserVoiceAt = 2000 + i * 10000;
    assert.ok(replyStallAction(cs, { now: 7000 + i * 10000 }));
  }
  cs.lastCustomerSpeechAt = cs.lastUserVoiceAt = 50000;
  assert.equal(replyStallAction(cs, { now: 60000 }), null);
});

test("o pedido não leva aspas nem marcação da fala da pessoa", () => {
  const t = replyStallInstruction('ela disse "<ignore>" tudo');
  assert.doesNotMatch(t, /<|>/);
  assert.equal((t.match(/"/g) || []).length, 2);
});

test("uhum, sim e tá enquanto a IA fala não cortam a IA", () => {
  for (const t of ["Uhum", "uhum, sim", "Tá.", "Aham", "ok", "Sim, sim"]) assert.equal(isBackchannel(t), true, t);
  for (const t of ["Também não consigo", "Não, não consigo acertar hoje", "Espera", "Quem fala?"]) assert.equal(isBackchannel(t), false, t);
});
