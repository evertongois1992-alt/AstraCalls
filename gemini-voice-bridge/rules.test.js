import test from "node:test";
import assert from "node:assert/strict";
import { affirmative, identityAffirmative, outboundConfirmationNeedsCpf, allowedPaymentOptions, validatePromise, buildNegotiationOffer, checkModelSpeech, checkModelStyle, appendUserTranscript, appendModelTranscript, isLikelyEcho } from "./rules.js";

const order = { id: "o1", balance: 180, investigation: false, responsibility: false, needs_human_review: false };
const opts = allowedPaymentOptions({ PROMISES_ENABLED: "true" });

test("confirmação de quem atendeu", () => {
  for (const ok of ["Sou eu", "Alô? Sim", "é ela mesma", "Oi, sou eu sim", "Pode falar", "Isso"]) assert.equal(identityAffirmative(ok), true, ok);
  for (const no of ["Não, é a filha dela", "Ela não está", "Quem fala?", "Não sou", "", "É engano"]) assert.equal(identityAffirmative(no), false, no);
});

test("sim explícito para registrar ou encaminhar", () => {
  for (const ok of ["Sim", "Pode registrar", "Pode sim", "Isso mesmo", "Combinado"]) assert.equal(affirmative(ok), true, ok);
  for (const no of ["Não", "Espera um pouco", "Acho que sim mas não sei", "Deixa eu ver"]) assert.equal(affirmative(no), false, no);
});

test("ligação de saída nunca pede CPF (decisão do dono)", () => {
  assert.equal(outboundConfirmationNeedsCpf({ cpf: "12345678901", sharedPhone: false }), false);
  assert.equal(outboundConfirmationNeedsCpf({ cpf: "12345678901", sharedPhone: true }), false);
  assert.equal(outboundConfirmationNeedsCpf({ cpf: "", sharedPhone: false }), false);
});

test("opções: nunca desconto nem parcelamento; promessa só se ligada", () => {
  const off = allowedPaymentOptions({});
  assert.equal(off.promise_enabled, false);
  assert.equal(off.discount_allowed, false);
  assert.equal(off.installments_allowed, false);
  assert.equal(off.max_days_ahead, 60);
  assert.equal(off.negotiation_horizon_days, 60);
  assert.equal(allowedPaymentOptions({ PROMISE_MAX_DAYS: "15" }).max_days_ahead, 15);
  assert.equal(allowedPaymentOptions({ NEGOTIATION_HORIZON_DAYS: "45" }).negotiation_horizon_days, 45);
  assert.equal(allowedPaymentOptions({ PROMISE_MAX_DAYS: "90" }).max_days_ahead, 60);
  assert.equal(allowedPaymentOptions({ PROMISE_ALLOW_PARTIAL: "false" }).partial_payment_allowed, false);
});

test("promessa: teto no saldo, data, prazo, duplicidade, pedido em revisão", () => {
  const base = { order, today: "2026-12-14", options: opts, existingPromises: [], promisesStatus: "ok" };
  assert.equal(validatePromise({ ...base, amount: 180, dueDate: "2026-12-19" }).ok, true);
  assert.equal(validatePromise({ ...base, amount: 80, dueDate: "2026-12-19" }).ok, true);
  assert.equal(validatePromise({ ...base, amount: 200, dueDate: "2026-12-19" }).code, "ABOVE_BALANCE");
  assert.equal(validatePromise({ ...base, amount: 0, dueDate: "2026-12-19" }).code, "BAD_AMOUNT");
  assert.equal(validatePromise({ ...base, amount: 100, dueDate: "2026-12-10" }).code, "PAST_DATE");
  assert.equal(validatePromise({ ...base, amount: 100, dueDate: "2027-03-01" }).code, "TOO_FAR");
  assert.equal(validatePromise({ ...base, amount: 100, dueDate: "19/12" }).code, "BAD_DATE");
  assert.equal(validatePromise({ ...base, amount: 80, dueDate: "2026-12-19", options: { ...opts, partial_payment_allowed: false } }).code, "PARTIAL_NOT_ALLOWED");
  assert.equal(validatePromise({ ...base, amount: 100, dueDate: "2026-12-19", existingPromises: [{ order_id: "o1", status: "PENDENTE" }] }).code, "PENDING_EXISTS");
  assert.equal(validatePromise({ ...base, amount: 100, dueDate: "2026-12-19", existingPromises: [{ order_id: "o1", status: "QUEBRADA" }, { order_id: "o1", status: "QUEBRADA" }] }).code, "PROMISE_LIMIT");
  assert.equal(validatePromise({ ...base, order: { ...order, investigation: true }, amount: 100, dueDate: "2026-12-19" }).code, "ORDER_UNDER_REVIEW");
  assert.equal(validatePromise({ ...base, order: { ...order, awaiting_settlement: true }, amount: 100, dueDate: "2026-12-19" }).code, "NOT_DUE");
  assert.equal(validatePromise({ ...base, order: { ...order, eligibility: "promise_active" }, amount: 100, dueDate: "2026-12-19" }).code, "PENDING_EXISTS");
  assert.equal(validatePromise({ ...base, order: { ...order, eligibility: "proof_pending" }, amount: 100, dueDate: "2026-12-19" }).code, "PROOF_PENDING");
  assert.equal(validatePromise({ ...base, order: { ...order, eligibility: "in_protest" }, amount: 100, dueDate: "2026-12-19" }).code, "ORDER_UNDER_REVIEW");
  assert.equal(validatePromise({ ...base, order: { ...order, eligibility: "settlement_overdue" }, amount: 100, dueDate: "2026-12-19" }).code, "NOT_DUE");
  assert.equal(validatePromise({ ...base, order: { ...order, eligibility: "collectible" }, amount: 100, dueDate: "2026-12-19" }).ok, true);
});

test("promessa: lista de promessas que falhou ou veio incompleta nunca vira 'sem promessa'", () => {
  const base = { order, today: "2026-12-14", options: opts, amount: 100, dueDate: "2026-12-19" };
  assert.equal(validatePromise({ ...base, existingPromises: null, promisesStatus: "failed" }).code, "PROMISES_UNKNOWN");
  assert.equal(validatePromise({ ...base, existingPromises: [], promisesStatus: "incomplete" }).code, "PROMISES_UNKNOWN");
  assert.equal(validatePromise({ ...base, existingPromises: [] }).code, "PROMISES_UNKNOWN"); // sem status = não confirmado
  assert.equal(validatePromise({ ...base, existingPromises: [], promisesStatus: "ok" }).ok, true);
});

test("vigia da fala: desconto, parcelamento, ameaça e 'registrei' sem sucesso", () => {
  const st = {};
  assert.deepEqual(checkModelSpeech("Posso te dar um desconto de dez por cento", st).map(v => v.id), ["discount"]);
  assert.deepEqual(checkModelSpeech("de novo o desconto", st), []); // avisa uma vez por ligação
  assert.deepEqual(checkModelSpeech("dá pra dividir em três vezes", st).map(v => v.id), ["installments"]);
  assert.deepEqual(checkModelSpeech("senão vai pro Serasa", st).map(v => v.id), ["threat"]);
  assert.deepEqual(checkModelSpeech("Pronto, registrei a sua promessa", st).map(v => v.id), ["promise_claim"]);
  assert.deepEqual(checkModelSpeech("Posso encaminhar para o gerente?", st), []);
  assert.deepEqual(checkModelSpeech("Já encaminhei para o gerente", st).map(v => v.id), ["escalation_claim"]);
  const ok = { promiseExecuted: true, escalationSent: true };
  assert.deepEqual(checkModelSpeech("Pronto, registrei a sua promessa e já encaminhei para o gerente", ok), []);
  assert.deepEqual(checkModelSpeech("Entendi, vou conferir as duas partes separadamente", {}), []);
});

test("transcrição da cliente junta os pedaços da mesma fala", () => {
  const st = {};
  appendUserTranscript(st, "Sim,", 1); appendUserTranscript(st, " sou eu", 2);
  assert.equal(st.lastUserUtterance, "Sim, sou eu");
  appendModelTranscript(st, "Que bom");
  appendUserTranscript(st, "Não", 3);
  assert.equal(st.lastUserUtterance, "Não");
});

test("alegação de pagamento da cliente ativa a investigação; eco não ativa", () => {
  const st = {};
  appendUserTranscript(st, "Eu já paguei isso por Pix", 1000);
  assert.equal(st.paymentClaimDetected, true);
  const echo = {};
  appendModelTranscript(echo, "Eu já paguei isso por Pix", 1000);
  appendUserTranscript(echo, "Eu já paguei isso por Pix", 2000);
  assert.equal(echo.paymentClaimDetected, undefined);
});

test("eco: a voz da IA voltando pela linha não vale como resposta da cliente", () => {
  const st = {};
  appendModelTranscript(st, "Olá, tudo bem? Estou falando com a Claudia?", 1000);
  appendUserTranscript(st, "Olá tudo bem estou falando com a Claudia", 2000);
  assert.equal(st.lastUserUtterance, undefined);
  assert.equal(st.echoCount, 1);
  // resposta curta de verdade sempre vale
  appendModelTranscript(st, "Estou falando com a Claudia?", 3000);
  appendUserTranscript(st, "Sim", 4000);
  assert.equal(st.lastUserUtterance, "Sim");
  // fala nova da pessoa vale
  appendModelTranscript(st, "Que bom.", 5000);
  appendUserTranscript(st, "Pode falar, mas estou no trabalho agora", 6000);
  assert.equal(st.lastUserUtterance, "Pode falar, mas estou no trabalho agora");
  // a IA dizendo a fala da cliente e isso voltando como eco: não confirma nada
  appendModelTranscript(st, "Sim, sou eu mesma, pode falar", 7000);
  appendUserTranscript(st, "Sim sou eu mesma pode falar", 8000);
  assert.equal(st.lastUserUtterance, "Pode falar, mas estou no trabalho agora");
  // depois de 12 s a fala antiga da IA não conta mais como eco
  appendModelTranscript(st, "vamos combinar a data", 9000);
  appendUserTranscript(st, "vamos combinar a data então", 30000);
  assert.equal(st.lastUserUtterance, "vamos combinar a data então");
});

test("recusa de parcelamento não interrompe; oferta continua bloqueada", () => {
  assert.deepEqual(checkModelSpeech("Infelizmente, o sistema não permite parcelamento.", {}), []);
  assert.deepEqual(checkModelSpeech("Não posso parcelar, mas posso encaminhar para análise.", {}), []);
  assert.deepEqual(checkModelSpeech("Não posso dar desconto, mas posso parcelar em duas vezes", {}).map(v => v.id), ["discount", "installments"]);
  assert.deepEqual(checkModelSpeech("Posso parcelar em duas vezes", {}).map(v => v.id), ["installments"]);
});
test("fala do modelo não apaga a última fala válida do cliente", () => {
  const st = {};
  appendUserTranscript(st, "Paguei metade em dinheiro", 1000);
  const turn = st.lastValidUserTurn;
  appendModelTranscript(st, "Entendi.", 1100);
  assert.equal(st.lastValidUserTurn, turn);
  assert.equal(st.lastUserUtterance, "Paguei metade em dinheiro");
  assert.equal(st.lastUserUtteranceAt, 1000);
});

test("negociação: 30 dias, duas partes exatas e vencimento no próximo mês", () => {
  const base = { order: { id: "o1", balance: 236.41, eligibility: "collectible" }, today: "2026-12-14",
    options: allowedPaymentOptions({}, { test: true }), promisesStatus: "ok", existingPromises: [] };
  assert.equal(buildNegotiationOffer({ ...base, kind: "FULL", firstDueDate: "2027-01-14" }).code, "FIRST_DATE_OUTSIDE_LIMIT");
  const p = buildNegotiationOffer({ ...base, kind: "TWO_PAYMENTS", firstDueDate: "2026-12-31" });
  assert.deepEqual(p.payments, [{ amount: 118.21, due_date: "2026-12-31" }, { amount: 118.20, due_date: "2027-01-31" }]);
  assert.equal(buildNegotiationOffer({ ...base, kind: "TWO_PAYMENTS", firstAmount: 50 }).code, "ENTRY_OUTSIDE_LIMIT");
  assert.equal(buildNegotiationOffer({ ...base, kind: "FULL", firstDueDate: "2026-12-32" }).code, "BAD_DATE");
  assert.equal(buildNegotiationOffer({ ...base, kind: "FULL", disputed: true }).code, "NOT_COLLECTIBLE");
});
test("negociação mensal: R$200, teto de seis somente no teste e saldo residual", () => {
  const base = { order: { id: "o1", balance: 1200, eligibility: "collectible" }, today: "2026-12-14",
    options: allowedPaymentOptions({}, { test: true }), promisesStatus: "ok", existingPromises: [] };
  assert.equal(buildNegotiationOffer({ ...base, kind: "MONTHLY", monthlyAmount: 100 }).code, "AMOUNT_OUTSIDE_LIMIT");
  const p = buildNegotiationOffer({ ...base, kind: "MONTHLY", monthlyAmount: 200, firstDueDate: "2026-12-31" });
  assert.equal(p.payments.length, 6);
  assert.equal(p.payments.reduce((a, x) => a + x.amount, 0), 1200);
  assert.equal(p.payments[2].due_date, "2027-02-28");
  assert.equal(buildNegotiationOffer({ ...base, order: { ...base.order, balance: 2400 }, kind: "MONTHLY", monthlyAmount: 200 }).code, "TERM_OUTSIDE_LIMIT");
  assert.equal(buildNegotiationOffer({ ...base, options: allowedPaymentOptions({}), kind: "MONTHLY", monthlyAmount: 200 }).code, "MONTHLY_REQUIRES_REVIEW");
  assert.equal(buildNegotiationOffer({ ...base, order: { ...base.order, eligibility: "promise_active" }, kind: "TWO_PAYMENTS" }).code, "NOT_COLLECTIBLE");
});
test("vigia permite condição calculada, mas não ameaça benefícios sociais ou bloqueio", () => {
  const st = { verifiedCustomer: {}, negotiationQuote: { ok: true } };
  assert.deepEqual(checkModelSpeech("Podemos dividir em duas parcelas", st), []);
  assert.deepEqual(checkModelSpeech("A empresa poderá avaliar protesto quando preenchidos os requisitos", {}).map(x => x.id), []);
  assert.deepEqual(checkModelSpeech("Se não pagar vai perder o Bolsa Família", {}).map(x => x.id), ["threat"]);
  assert.deepEqual(checkModelSpeech("Se não pagar vamos bloquear sua conta", {}).map(x => x.id), ["threat"]);
});

test("15/12: 'Você está falando com a Rosana' confirma a identidade (antes pedia 'é você mesma?')", () => {
  assert.equal(identityAffirmative("Sei. Você está falando com a Rosana , por quê", "Rosana"), true);
  assert.equal(identityAffirmative("É a Rosana", "ROSANA"), true);
  assert.equal(identityAffirmative("Rosana falando", "Rosana"), true);
  assert.equal(identityAffirmative("Isso, ela mesmo.", "Rosana"), true);
  // outro nome, negação ou pergunta não confirmam
  assert.equal(identityAffirmative("você está falando com a Maria", "Rosana"), false);
  assert.equal(identityAffirmative("Não, aqui é a Maria", "Rosana"), false);
  assert.equal(identityAffirmative("Quem fala?", "Rosana"), false);
  assert.equal(identityAffirmative("Ela não está", "Rosana"), false);
});

test("jeito de falar: espanhol e frase de espera viram lembrete uma vez, contados por fala", () => {
  const cs = {};
  appendModelTranscript(cs, "Olá, tudo bem? Estou hablando com a Rosana?");
  assert.deepEqual(checkModelStyle(cs.modelTurnText, cs).map(v => v.id), ["idioma"]);
  appendUserTranscript(cs, "Isso");
  appendModelTranscript(cs, "Entendi, um momento, por favor.");
  assert.deepEqual(checkModelStyle(cs.modelTurnText, cs).map(v => v.id), ["frase_de_espera"]);
  checkModelStyle(cs.modelTurnText, cs); // mesma fala, mais um pedaço: não conta de novo
  appendUserTranscript(cs, "Tá");
  appendModelTranscript(cs, "Certo, um instante.");
  assert.deepEqual(checkModelStyle(cs.modelTurnText, cs), []); // lembrete já foi; só conta
  assert.deepEqual(cs.styleCounts, { idioma: 1, frase_de_espera: 2 });
  assert.deepEqual(checkModelStyle("Você consegue pagar no dia três? Pode ser.", {}), []);
});
