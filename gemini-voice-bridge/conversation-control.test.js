import test from "node:test";
import assert from "node:assert/strict";
import { pcmLooksLikeSpeech, expectsCustomerReply, silenceNudgeInstruction, ConversationTurnGate, investigationScheduling, inboundMediaReady } from "./conversation-control.js";

function pcm(values) {
  const b = Buffer.alloc(values.length * 2);
  values.forEach((v, i) => b.writeInt16LE(v, i * 2));
  return b;
}

test("silence is not classified as speech", () => {
  assert.equal(pcmLooksLikeSpeech(pcm(Array(160).fill(0))), false);
});

test("clear voice energy is classified as speech", () => {
  const values = Array.from({ length: 320 }, (_, i) => i % 2 ? 1100 : -1100);
  assert.equal(pcmLooksLikeSpeech(pcm(values)), true);
});

test("question turns request a customer reply", () => {
  assert.equal(expectsCustomerReply("O que aconteceu para você não conseguir pagar?"), true);
  assert.equal(expectsCustomerReply("Você consegue me ouvir"), true);
});

test("farewell turns do not request a customer reply", () => {
  assert.equal(expectsCustomerReply("Tenha uma boa tarde! Até logo."), false);
});

test("silence prompts are distinct and never answer for the customer", () => {
  assert.match(silenceNudgeInstruction(1), /Não responda pela pessoa/);
  assert.match(silenceNudgeInstruction(2), /última frase/);
});

function question(gate, at = 1000) {
  gate.begin(at);
  gate.observeAudio(at);
  gate.observeText("Consegue me dizer como pagou?", at);
  gate.complete(at + 100);
}
function tick(gate, now, extra = {}) {
  return gate.takeAction({ now, drained: true, ...extra });
}
test("aguarda fim do turno e esvaziamento real do áudio", () => {
  const gate = new ConversationTurnGate();
  gate.begin(1000);
  gate.observeAudio(1100);
  gate.observeText("Como pagou?", 1200);
  assert.equal(tick(gate, 9000), null);
  gate.complete(9500);
  assert.equal(tick(gate, 11000, { drained: false }), null);
  assert.equal(tick(gate, 11000, { lastPlaybackAt: 10500 }), null);
  assert.equal(tick(gate, 11700, { lastPlaybackAt: 10500 }).number, 1);
  assert.equal(tick(gate, 15000), null);
});
test("ruído e fim de turno duplicado não reiniciam contador", () => {
  const gate = new ConversationTurnGate();
  question(gate);
  assert.equal(tick(gate, 2300).number, 1);
  gate.observeAudio(2400);
  gate.observeText("Pode falar.", 2500);
  gate.observeActivity(2600);
  gate.complete(2700);
  assert.equal(gate.complete(2750), null);
  assert.equal(tick(gate, 4899), null);
  assert.equal(tick(gate, 4900).number, 2);
  gate.observeAudio(5000);
  gate.observeText("Alô, está comigo?", 5100);
  gate.observeActivity(5200);
  gate.complete(5300);
  assert.equal(tick(gate, 20000), null);
});
test("interrupção não rearma lembrete", () => {
  const gate = new ConversationTurnGate();
  question(gate);
  assert.equal(tick(gate, 2300).number, 1);
  gate.observeAudio(2400);
  gate.interrupt();
  gate.complete(2500);
  assert.equal(tick(gate, 9000), null);
  assert.equal(gate.nudges, 1);
});
test("fala válida cancela espera antiga e renova orçamento uma vez", () => {
  const gate = new ConversationTurnGate();
  question(gate);
  assert.equal(tick(gate, 2300).number, 1);
  gate.observeAudio(2400);
  gate.complete(2500);
  gate.observeCustomerTurn(1, 2600);
  assert.equal(gate.nudges, 0);
  assert.equal(tick(gate, 8000), null);
  question(gate, 12000);
  assert.equal(tick(gate, 13300).number, 1);
  gate.observeCustomerTurn(1, 13400);
  assert.equal(gate.nudges, 1);
});
test("rajada de transcrições não permite mais de dois lembretes em oito segundos", () => {
  const gate = new ConversationTurnGate();
  question(gate);
  assert.equal(tick(gate, 2300).number, 1);
  gate.observeCustomerTurn(1, 2400);
  gate.observeAudio(2450);
  gate.observeText("Pode falar?", 2460);
  gate.complete(2500);
  assert.equal(tick(gate, 3700).number, 1);
  gate.observeCustomerTurn(2, 3800);
  gate.observeAudio(3850);
  gate.observeText("Está me ouvindo?", 3860);
  gate.complete(3900);
  assert.equal(tick(gate, 5100), null);
});
test("correção espera fim da fala e ferramentas; não é injetada duas vezes", () => {
  const gate = new ConversationTurnGate();
  gate.begin(1000);
  gate.observeAudio(1100);
  gate.queueCorrection("a", "Corrija A.");
  gate.queueCorrection("a", "Corrija A duplicada.");
  gate.queueCorrection("b", "Corrija B.");
  assert.equal(tick(gate, 3000), null);
  gate.complete(3100);
  gate.pendingTools = 1;
  assert.equal(tick(gate, 4000), null);
  gate.pendingTools = 0;
  assert.equal(tick(gate, 4000, { drained: false }), null);
  const action = tick(gate, 4000);
  assert.equal(action.kind, "correction");
  assert.match(action.text, /Corrija A.*Corrija B/);
  assert.doesNotMatch(action.text, /duplicada/);
  assert.equal(tick(gate, 7000), null);
  gate.close();
  assert.equal(tick(gate, 9000), null);
});
test("investigação após fala usa SILENT; turno sem áudio usa WHEN_IDLE", () => {
  const gate = new ConversationTurnGate();
  const t = gate.begin(1000);
  gate.complete(1100);
  assert.equal(investigationScheduling(t, t, undefined), "WHEN_IDLE");
  assert.equal(investigationScheduling(t, t, "NO_NEW_CUSTOMER_ANSWER"), "SILENT");
  assert.equal(investigationScheduling(t, t, "CUSTOMER_ANSWER_REQUIRED"), "SILENT");
  t.hadAudio = true;
  assert.equal(investigationScheduling(t, t, undefined), "SILENT");
  t.hadAudio = false;
  t.interrupted = true;
  assert.equal(investigationScheduling(t, t, undefined), "SILENT");
  assert.equal(investigationScheduling(t, gate.begin(2000), undefined), "SILENT");
});

test("ausência de mídia não gera retomadas nem correções faladas", () => {
  const gate = new ConversationTurnGate();
  question(gate);
  assert.equal(inboundMediaReady({ inboundPcmFrames: 0, lastInboundPcmAt: 0 }, 2300), false);
  assert.equal(tick(gate, 2300, { mediaReady: false }), null);
  assert.equal(gate.nudges, 0);
  assert.equal(inboundMediaReady({ inboundPcmFrames: 1, lastInboundPcmAt: 2000 }, 2300), true);
  assert.equal(inboundMediaReady({ inboundPcmFrames: 1, lastInboundPcmAt: 2000 }, 10001), false);
  assert.equal(tick(gate, 2300, { mediaReady: true }).number, 1);
});
