// Testes de 15/12 às 15h59 (OpenAI) e 16h01 (Gemini).
import test from "node:test";
import assert from "node:assert/strict";
import { silenceBackupAction, looksLikeOffer, ConversationTurnGate } from "./conversation-control.js";
import { isSilentPcm } from "./openai-live.js";

const ask = "Claro, sem problema. Você consegue acertar ainda nesta semana ou qual dia fica melhor pra você?";

test("OpenAI: trecho de silêncio é reconhecido; voz não", () => {
  assert.equal(isSilentPcm(Buffer.alloc(640)), true);
  const low = Buffer.alloc(640); low.writeInt16LE(40, 10);
  assert.equal(isSilentPcm(low), true);
  const voice = Buffer.alloc(640); voice.writeInt16LE(3000, 10);
  assert.equal(isSilentPcm(voice), false);
});

test("pessoa calada depois da pergunta: a reserva retoma em 6 s se a retomada normal não agiu", () => {
  const cs = { lastAudioAt: 1000, lastCustomerSpeechAt: 500, modelTurnText: ask, modelTurnCount: 4 };
  assert.equal(silenceBackupAction(cs, { now: 6900 }), null);
  const a = silenceBackupAction(cs, { now: 7000 });
  assert.equal(a.kind, "nudge_backup");
  assert.equal(silenceBackupAction(cs, { now: 20000 }), null); // uma vez por fala da IA
});

test("a reserva não age quando a pessoa já respondeu, nem junto com a retomada normal", () => {
  assert.equal(silenceBackupAction({ lastAudioAt: 1000, lastCustomerSpeechAt: 1500, modelTurnText: ask, modelTurnCount: 1 }, { now: 9000 }), null);
  assert.equal(silenceBackupAction({ lastAudioAt: 1000, modelTurnText: ask, modelTurnCount: 1 }, { now: 9000, recentlyNudged: true }), null);
  assert.equal(silenceBackupAction({ lastAudioAt: 1000, modelTurnText: ask, modelTurnCount: 1 }, { now: 9000, backendBusy: true }), null);
  assert.equal(silenceBackupAction({ lastAudioAt: 1000, modelTurnText: ask, modelTurnCount: 1 }, { now: 9000, drained: false }), null);
});

test("Gemini: fala cortada pelo eco é completada em 1,5 s", () => {
  const cs = { lastAudioAt: 1000, lastCustomerSpeechAt: 200, modelTurnCount: 3,
    modelTurnText: "Rosana, aqui é do Grupo Top. É sobre o acerto do pedido de enxoval que você pegou com o Marcos. Ficou um saldo de quatrocentos" };
  assert.equal(silenceBackupAction(cs, { now: 2400 }), null);
  assert.equal(silenceBackupAction(cs, { now: 2500 }).kind, "finish_sentence");
});

test("fala de despedida não pede retomada", () => {
  assert.equal(silenceBackupAction({ lastAudioAt: 1000, modelTurnText: "Agradeço sua atenção e tenha uma boa semana!", modelTurnCount: 9 }, { now: 30000 }), null);
});

test("depois de uma proposta a primeira retomada espera 5 s", () => {
  assert.equal(looksLikeOffer("Dá pra acertar em duas vezes: metade agora e o restante no mês que vem. Fica bom pra você?"), true);
  assert.equal(looksLikeOffer("Você consegue acertar hoje?"), false);
  const g = new ConversationTurnGate({ firstMs: 3000, secondMs: 4500 });
  g.begin(1000); g.observeAudio(1000); g.observeText("Dá pra fazer em três parcelas de cento e trinta e sete reais. Fica bom pra você?", 1000); g.complete(1100);
  assert.equal(g.takeAction({ now: 4200, drained: true }), null);
  assert.equal(g.takeAction({ now: 6200, drained: true }).kind, "nudge");
});
