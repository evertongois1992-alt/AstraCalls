import test from "node:test";
import assert from "node:assert/strict";
import { assistantName, isFarewell, outcomeWithoutEndCall, identityRule } from "./voice-style.js";

test("nome da assistente vem do ASSISTANT_NAME, sem caracteres estranhos", () => {
  assert.equal(assistantName({}), "");
  assert.equal(assistantName({ ASSISTANT_NAME: " Ana " }), "Ana");
  assert.equal(assistantName({ ASSISTANT_NAME: "Ana<script>" }), "Anascript");
  assert.match(identityRule("Ana"), /Sou a Ana, do Grupo Top/);
});

test("despedida é reconhecida; pergunta não é", () => {
  assert.equal(isFarewell("Perfeito, então agradeço pela atenção e, assim que tivermos retorno, a equipe te avisa. Tenha um bom dia."), true);
  assert.equal(isFarewell("Tchau, Rosana!"), true);
  assert.equal(isFarewell("Que dia fica melhor pra você?"), false);
});

test("15/12 OpenAI: encaminhou ao gerente e se despediu, mas a pessoa desligou antes do end_call -> 'escalated', não 'hung_up_without_close'", () => {
  const cs = { escalationSent: true, modelTurnText: "Perfeito, então agradeço pela atenção e, assim que tivermos retorno, a equipe te avisa. Tenha um bom dia.", lastUserUtterance: "Não" };
  assert.deepEqual(outcomeWithoutEndCall(cs), { outcome: "escalated", ended_by: "cliente_desligou_apos_despedida" });
});

test("aceite simulado ou promessa -> 'promise'; despedida sem fato -> 'other'; conversa cortada no meio -> sem resultado inventado", () => {
  assert.equal(outcomeWithoutEndCall({ negotiationAccepted: { at: 1 }, modelTurnText: "Combinado. Tchau!" }).outcome, "promise");
  assert.deepEqual(outcomeWithoutEndCall({ modelTurnText: "Tudo bem, tchau!" }), { outcome: "other", ended_by: "cliente_desligou_apos_despedida" });
  assert.equal(outcomeWithoutEndCall({ modelTurnText: "Oi, Rosana! Tudo bem? Aqui é do Grupo Top. Vi aqui" }), null);
});
