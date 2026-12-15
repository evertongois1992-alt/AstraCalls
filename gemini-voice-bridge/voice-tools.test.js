// Ferramentas de voz com o sistema (MCP) simulado: as regras rígidas valem no código.
// Rodar com: node --experimental-test-module-mocks --test voice-tools.test.js
import { test, mock } from "node:test";
import assert from "node:assert/strict";

const UNIT = "11111111-1111-1111-1111-111111111111";
const CLIENT = "22222222-2222-2222-2222-222222222222";
const ORDER = "33333333-3333-3333-3333-333333333333";
const calls = [];
const fail = { promises: false, orders: false, history: false };
let promiseRows = [];
mock.module(new URL("./mcp-client.js", import.meta.url).href, { namedExports: {
  mcpConnected: async () => true,
  getMcpUnits: async () => ({ unidades: [{ id: UNIT, nome: "Polo Teste" }] }),
  callMcpTool: async (name, args) => {
    calls.push({ name, args });
    const sql = String(args.sql || "");
    if (sql.includes("FROM promessapagamento pp\n")) {
      if (fail.promises) throw new Error("tempo esgotado");
      return { linhas: promiseRows, truncado: false };
    }
    if (sql.includes("total_pedidos") && fail.history) throw new Error("tempo esgotado");
    if (sql.includes("FROM pedido p") && !sql.includes("total_pedidos") && fail.orders) throw new Error("tempo esgotado");
    if (sql.includes("total_pedidos")) return { linhas: [{ total_pedidos: 6, quitados: 5, quitados_primeira: 5, primeiro_pedido: "2025-03-10", ultimo_pedido: "2026-11-20", promessas_quebradas: 0, promessas_total: 1 }] };
    if (sql.includes("FROM contatocliente")) return { linhas: [{ clienteid: CLIENT, nome: "MARIA TESTE", cpf: "111.222.333-44", unidadeid: UNIT, unidade: "Polo Teste" }] };
    if (sql.includes("FROM pedido p")) return { linhas: [
      { pedidoid: ORDER, pedido: "PD-TESTE", unidadeid: UNIT, unidade: "Polo Teste Enxoval", saldo: "180.00", status: "COBRADO", investigacao: "N", responsabilidade: "N", vendedor: "CARLOS", datapedido: "2026-09-01 00:00:00" },
      { pedidoid: "44444444-4444-4444-4444-444444444444", pedido: "PD-ABERTO", unidadeid: UNIT, unidade: "Polo Teste Semijoias", saldo: "90.00", status: "ABERTURA", investigacao: "N", responsabilidade: "N", vendedor: "ANA", datapedido: "2026-11-20 00:00:00", datacobranca: "2027-01-15 00:00:00" }
    ] };
    if (name === "sistema_api_previa") return { ok: true, codigo_de_confirmacao: "ABC" };
    if (name === "sistema_api_alterar") return { executado: true, resposta: { result: {} } };
    return { linhas: [] };
  }
}});
process.env.PROMISES_ENABLED = "true";
const vt = await import("./voice-tools.js");

const target = { id: CLIENT, ref: "C1", name: "MARIA TESTE", cpf: "11122233344", units: [{ id: UNIT, name: "Polo Teste" }], sharedPhone: false };
const outbound = (extra = {}) => ({ meta: { direction: "outbound", phone: "5567900000000" }, target: { ...target, ...extra }, candidates: [target] });
const say = (st, text) => { st.lastUserUtterance = text; st.lastUserUtteranceAt = Math.max(Date.now(), (st.lastUserUtteranceAt || 0) + 1); st.lastSpeaker = "user"; };

test("saída: nada de valores antes de a pessoa confirmar quem é", async () => {
  const st = outbound();
  assert.equal((await vt.executeVoiceFunction("get_customer_account", {}, st)).code, "IDENTITY_REQUIRED");
  say(st, "Não, aqui é a filha dela");
  assert.equal((await vt.executeVoiceFunction("confirm_called_person", {}, st)).verified, false);
  assert.equal((await vt.executeVoiceFunction("get_customer_account", {}, st)).code, "IDENTITY_REQUIRED");
});

test("saída: 'sou eu' confirma sem CPF quando o telefone é de um cadastro só", async () => {
  const st = outbound();
  say(st, "Sou eu sim");
  const r = await vt.executeVoiceFunction("confirm_called_person", {}, st);
  assert.equal(r.verified, true);
  assert.equal(r.account.total_collectible, 180); // já vem junto, sem segunda consulta
  assert.equal((await vt.executeVoiceFunction("get_customer_account", {}, st)).total_collectible, 180);
});

test("saída: telefone compartilhado também confirma só pelo nome, sem CPF", async () => {
  const st = outbound({ sharedPhone: true });
  say(st, "Sou eu");
  const r = await vt.executeVoiceFunction("confirm_called_person", {}, st);
  assert.equal(r.verified, true);
  assert.equal(r.needs_secure_check, undefined);
  assert.equal((await vt.executeVoiceFunction("get_customer_account", {}, st)).total_collectible, 180);
});

test("saída: 'não, é a irmã dela' não libera nada", async () => {
  const st = outbound();
  say(st, "Não, aqui é a irmã dela");
  assert.equal((await vt.executeVoiceFunction("confirm_called_person", {}, st)).verified, false);
  assert.equal((await vt.executeVoiceFunction("get_customer_account", {}, st)).code, "IDENTITY_REQUIRED");
});

test("entrada: nome completo e CPF, trava em 2 erros", async () => {
  const st = { meta: { direction: "inbound", phone: "5567900000000" } };
  await vt.executeVoiceFunction("find_customer_for_this_call", {}, st);
  assert.equal((await vt.executeVoiceFunction("verify_customer_identity", { candidate_ref: "C1", full_name: "Maria Teste", cpf_last3: "000" }, st)).verified, false);
  assert.equal((await vt.executeVoiceFunction("verify_customer_identity", { candidate_ref: "C1", full_name: "Outra Pessoa", cpf_last3: "344" }, st)).verified, false);
  assert.equal((await vt.executeVoiceFunction("verify_customer_identity", { candidate_ref: "C1", full_name: "Maria Teste", cpf_last3: "344" }, st)).locked, true);
});

test("promessa: acima do saldo e prazo longo são recusados no código; sem 'sim' nada é gravado", async () => {
  const st = outbound();
  say(st, "Sou eu");
  await vt.executeVoiceFunction("confirm_called_person", {}, st);
  await vt.executeVoiceFunction("get_customer_account", {}, st);
  assert.equal((await vt.executeVoiceFunction("prepare_payment_promise", { order_ref: "P1", amount: 500, due_date: "2099-01-01" }, st)).code, "ABOVE_BALANCE");
  assert.equal((await vt.executeVoiceFunction("prepare_payment_promise", { order_ref: "P1", amount: 100, due_date: "2099-01-01" }, st)).code, "TOO_FAR");
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Campo_Grande" }).format(new Date());
  const prep = await vt.executeVoiceFunction("prepare_payment_promise", { order_ref: "P1", amount: 100, due_date: today }, st);
  assert.equal(prep.prepared_only, true);
  const before = calls.filter(c => c.name === "sistema_api_alterar").length;
  say(st, "Espera, deixa eu ver");
  assert.equal((await vt.executeVoiceFunction("confirm_payment_promise", {}, st)).ok, false);
  assert.equal(calls.filter(c => c.name === "sistema_api_alterar").length, before);
  say(st, "Pode registrar");
  assert.equal((await vt.executeVoiceFunction("confirm_payment_promise", {}, st)).executed, true);
  assert.equal(st.promiseExecuted, true);
});

test("promessa desligada: recusa e manda passar ao gerente", async () => {
  process.env.PROMISES_ENABLED = "false";
  const st = outbound();
  say(st, "Sou eu");
  await vt.executeVoiceFunction("confirm_called_person", {}, st);
  await vt.executeVoiceFunction("get_customer_account", {}, st);
  const r = await vt.executeVoiceFunction("prepare_payment_promise", { order_ref: "P1", amount: 100, due_date: "2099-01-01" }, st);
  assert.equal(r.disabled, true);
  const o = await vt.executeVoiceFunction("get_allowed_payment_options", {}, st);
  assert.equal(o.promise_enabled, false);
  assert.equal(o.discount_allowed, false);
  process.env.PROMISES_ENABLED = "true";
});

test("nota esperando acerto do vendedor não é débito", async () => {
  const st = outbound();
  say(st, "Sou eu");
  await vt.executeVoiceFunction("confirm_called_person", {}, st);
  const acc = await vt.executeVoiceFunction("get_customer_account", {}, st);
  assert.equal(acc.total_collectible, 180);
  assert.equal(acc.total_awaiting_settlement, 90);
  const aberto = acc.orders.find(o => o.code === "PD-ABERTO");
  assert.equal(aberto.awaiting_settlement, true);
  assert.equal(aberto.segment, "semijoias");
  assert.equal(acc.orders.find(o => o.code === "PD-TESTE").seller_first_name, "Carlos");
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Campo_Grande" }).format(new Date());
  assert.equal((await vt.executeVoiceFunction("prepare_payment_promise", { order_ref: aberto.ref, amount: 50, due_date: today }, st)).code, "NOT_DUE");
});

test("histórico e data do acerto chegam só depois da identidade", async () => {
  const st = outbound();
  assert.equal((await vt.executeVoiceFunction("get_customer_account", {}, st)).code, "IDENTITY_REQUIRED");
  say(st, "Sou eu");
  const r = await vt.executeVoiceFunction("confirm_called_person", {}, st);
  assert.equal(r.account.history.profile, "boa_pagadora");
  assert.equal(r.account.history.customer_since, "2025-03-10");
  assert.deepEqual(r.account.upcoming_settlements.map(u => u.settlement_date), ["2027-01-15"]);
  assert.equal(r.account.upcoming_settlements[0].segment, "semijoias");
});

test("perfil do histórico", () => {
  assert.equal(vt.summarizeHistory({ total_pedidos: 1, quitados: 0 }).profile, "cliente_nova");
  assert.equal(vt.summarizeHistory({ total_pedidos: 8, quitados: 6, quitados_primeira: 6 }).profile, "boa_pagadora");
  assert.equal(vt.summarizeHistory({ total_pedidos: 8, quitados: 6, quitados_primeira: 6, promessas_quebradas: 2 }).profile, "precisa_de_cuidado");
  assert.equal(vt.summarizeHistory({ total_pedidos: 4, quitados: 2, quitados_primeira: 1 }).profile, "regular");
  assert.equal(vt.summarizeHistory(null), null);
});

const today = () => new Intl.DateTimeFormat("en-CA", { timeZone: "America/Campo_Grande" }).format(new Date());
async function confirmed() {
  const st = outbound();
  say(st, "Sou eu");
  const r = await vt.executeVoiceFunction("confirm_called_person", {}, st);
  return { st, r };
}

test("promessas que não vieram: nada de 'sem promessa', nada de promessa nova", async () => {
  fail.promises = true;
  try {
    const { st, r } = await confirmed();
    assert.equal(r.account.data_status.promises, "failed");
    assert.equal(r.account.promises, null); // desconhecido, não lista vazia
    assert.equal(r.account.eligibility.can_call, false);
    assert.ok(r.account.data_warnings.some(w => /não diga que ela não tem promessa/i.test(w)));
    const p = await vt.executeVoiceFunction("prepare_payment_promise", { order_ref: "P1", amount: 100, due_date: today() }, st);
    assert.equal(p.code, "PROMISES_UNKNOWN");
  } finally { fail.promises = false; }
});

test("pedidos que não vieram: a IA não recebe valor nenhum (nem zero)", async () => {
  fail.orders = true;
  try {
    const { st, r } = await confirmed();
    assert.equal(r.code, "ACCOUNT_DATA_UNAVAILABLE");
    assert.equal(r.account, undefined);
    const g = await vt.executeVoiceFunction("get_customer_account", {}, st);
    assert.equal(g.code, "ACCOUNT_DATA_UNAVAILABLE");
    assert.equal(g.total_collectible, undefined);
  } finally { fail.orders = false; }
});

test("histórico que não veio não derruba a conta, mas some da conversa", async () => {
  fail.history = true;
  try {
    const { r } = await confirmed();
    assert.equal(r.account.history, null);
    assert.equal(r.account.eligibility.can_call, true);
    assert.ok(r.account.data_warnings.some(w => /histórico/.test(w)));
  } finally { fail.history = false; }
});

test("promessa no prazo: pedido não é cobrável e a ligação não sairia", async () => {
  promiseRows = [{ promessaid: "p1", pedidoid: ORDER, pedido: "PD-TESTE", valor: "180", dataprometida: "2099-01-01", status: "PENDENTE" }];
  try {
    const { st, r } = await confirmed();
    const o = r.account.orders.find(x => x.code === "PD-TESTE");
    assert.equal(o.eligibility, "promise_active");
    assert.equal(o.promise_due, "2099-01-01");
    assert.equal(r.account.total_collectible, 0);
    assert.equal(r.account.total_with_active_promise, 180);
    assert.equal(r.account.eligibility.can_call, false);
    assert.equal((await vt.executeVoiceFunction("prepare_payment_promise", { order_ref: o.ref, amount: 100, due_date: today() }, st)).code, "PENDING_EXISTS");
  } finally { promiseRows = []; }
});

// ---------- Modo de teste (cliente simulada) ----------
const tm = await import("./test-mode.js");

test("modo de teste: número de teste com e sem o 9, e com ou sem 55", () => {
  const phones = tm.parseTestPhones("5567911112222, lixo, 12");
  assert.deepEqual(phones, ["5567911112222"]);
  assert.equal(tm.isTestPhone("556711112222", phones), true);   // WhatsApp sem o 9
  assert.equal(tm.isTestPhone("67911112222", phones), true);
  assert.equal(tm.isTestPhone("5567911113333", phones), false);
  assert.equal(tm.isTestPhone("5511911112222", phones), false); // outro DDD
  assert.equal(tm.maskPhone("5567911112222"), "(67) *****-2222");
});

test("modo de teste: cada cenário passa pelas regras reais", () => {
  const today = "2026-12-14";
  const pv = tm.testAccount("promessa_vencida", today);
  assert.equal(pv.eligibility.can_call, true);
  assert.equal(pv.orders[0].promise_overdue, true);
  const nv = tm.testAccount("nota_vencida", today);
  assert.equal(nv.total_collectible, 412.9);
  const dn = tm.testAccount("duas_notas", today);
  assert.equal(dn.total_collectible, 158.7);
  assert.equal(dn.total_awaiting_settlement, 340);
  const av = tm.testAccount("nota_a_vencer", today);
  assert.equal(av.eligibility.can_call, false);
  assert.equal(av.upcoming_settlements[0].settlement_date, "2026-12-23");
  const pp = tm.testAccount("promessa_no_prazo", today);
  assert.equal(pp.orders[0].eligibility, "promise_active");
  assert.equal(pp.eligibility.can_call, false);
});

test("modo de teste: só liga para o número de teste, e não liga onde a cliente real não receberia ligação", () => {
  const phones = ["5567911112222"];
  const plan = tm.planTestOutbound({ scenario: "nota_vencida", phones, today: "2026-12-14" });
  assert.equal(plan.phone, "5567911112222");
  assert.equal(plan.target.test.scenario, "nota_vencida");
  assert.equal(plan.target.test.promisesEnabled, false);
  assert.throws(() => tm.planTestOutbound({ scenario: "nota_a_vencer", phones, today: "2026-12-14" }), /não ligaria/);
  assert.throws(() => tm.planTestOutbound({ scenario: "promessa_no_prazo", phones, today: "2026-12-14" }), /não ligaria/);
  assert.throws(() => tm.planTestOutbound({ scenario: "nota_vencida", phones: [], today: "2026-12-14" }), /desligado/);
  assert.throws(() => tm.planTestOutbound({ scenario: "nao_existe", phones, today: "2026-12-14" }), /não encontrado/);
});

test("modo de teste: atendimento inteiro sem nenhuma consulta nem gravação no BagTop", async () => {
  const before = calls.length;
  const st = { meta: { direction: "inbound", phone: "5567911112222" }, test: { scenario: "nota_vencida", promisesEnabled: true } };
  const f = await vt.executeVoiceFunction("find_customer_for_this_call", {}, st);
  assert.equal(f.matches[0].name, "ROSANA APARECIDA TESTE");
  assert.equal((await vt.executeVoiceFunction("verify_customer_identity", { candidate_ref: "C1", full_name: "Rosana Aparecida Teste", cpf_last3: "602" }, st)).verified, true);
  const acc = await vt.executeVoiceFunction("get_customer_account", {}, st);
  assert.equal(acc.total_collectible, 412.9);
  assert.equal((await vt.executeVoiceFunction("get_order_detail", { order_ref: "P1" }, st)).items.length > 0, true);
  const prep = await vt.executeVoiceFunction("prepare_payment_promise", { order_ref: "P1", amount: 412.9, due_date: today() }, st);
  assert.equal(prep.prepared_only, true);
  say(st, "Pode registrar");
  assert.equal((await vt.executeVoiceFunction("confirm_payment_promise", {}, st)).executed, true);
  const escalation = await vt.executeVoiceFunction("prepare_human_escalation", {
    order_ref: "P1", reason: "renegociacao_fora_de_60_dias",
    summary: "Cliente propõe entrada de R$ 50 e duas parcelas mensais.",
    proposal_total_amount: 450,
    proposal_entry_amount: 50,
    proposal_installment_amount: 200,
    proposal_installments_count: 2,
    proposal_frequency: "mensal",
    proposal_first_payment_date: "2026-12-20",
    proposal_final_payment_date: "2027-02-20",
    proposal_payment_method: "Pix"
  }, st);
  assert.equal(escalation.prepared_only, true);
  assert.match(st.pendingEscalation.body.mensagem, /PROPOSTA DA CLIENTE/);
  assert.match(st.pendingEscalation.body.mensagem, /não aprovado/i);
  assert.match(st.pendingEscalation.body.mensagem, /200,00/);
  assert.match(st.pendingEscalation.body.mensagem, /Duas parcelas mensais|Quantidade de parcelas proposta: 2/);
  say(st, "Sim, pode");
  assert.equal((await vt.executeVoiceFunction("confirm_human_escalation", {}, st)).forwarded, true);
  assert.equal(calls.length, before, "nenhuma chamada ao sistema");
});

test("alegação de pagamento: bloqueia encaminhamento até investigar forma, valor, data, recebedor e comprovante", async () => {
  const st = outbound();
  st.test = { scenario: "promessa_vencida", promisesEnabled: false };
  st.verifiedCustomer = { id: CLIENT, name: target.name, units: target.units };
  st.accountSummary = {
    orders: [{ ref: "P1", id: ORDER, code: "PD-TESTE", unit_id: UNIT, unit: "Polo Teste", plaza: "Praça Teste" }],
    data_status: { payments: "ok" },
    recent_payments: [{ order_code: "PD-TESTE", amount: 50, form: "PIX", date: "2026-11-24" }]
  };
  st.paymentClaimDetected = true;
  say(st, "Eu já paguei essa nota");
  let blocked = await vt.executeVoiceFunction("prepare_human_escalation", { order_ref: "P1", reason: "pagamento não localizado", summary: "Cliente afirma que já pagou." }, st);
  assert.equal(blocked.code, "PAYMENT_INVESTIGATION_REQUIRED");
  st.lastSpeaker = "model";
  st.lastValidUserTurn = 1;
  let r = await vt.executeVoiceFunction("update_payment_investigation", { order_ref: "P1", claim_scope: "TOTAL" }, st);
  assert.equal(r.ok, true);
  const duplicate = await vt.executeVoiceFunction("update_payment_investigation", { order_ref: "P1", claim_scope: "PARCIAL" }, st);
  assert.equal(duplicate.code, "NO_NEW_CUSTOMER_ANSWER");
  assert.equal(st.paymentInvestigations.P1.claimScope, "TOTAL");
  delete st.lastValidUserTurn;
  assert.match(r.next_question, /50,00/);
  say(st, "Esse Pix de 50 foi um pagamento, mas fiz outro em dinheiro");
  r = await vt.executeVoiceFunction("update_payment_investigation", { order_ref: "P1", registered_payment_relation: "ADICIONAL", payment_method: "AMBOS", pix_amount: 50, cash_amount: 130 }, st);
  assert.match(r.next_question, /dia|semana/);
  say(st, "Foi na semana passada");
  r = await vt.executeVoiceFunction("update_payment_investigation", { order_ref: "P1", payment_date: "na semana passada" }, st);
  assert.match(r.next_question, /vendedor/);
  say(st, "Entreguei para o Carlos");
  r = await vt.executeVoiceFunction("update_payment_investigation", { order_ref: "P1", payment_recipient: "Carlos" }, st);
  assert.match(r.next_question, /comprovante|recibo/);
  say(st, "Tenho o comprovante do Pix e posso enviar");
  r = await vt.executeVoiceFunction("update_payment_investigation", { order_ref: "P1", proof_status: "PODE_ENVIAR" }, st);
  assert.equal(r.status, "READY");
  assert.equal(r.ready_for_review, true);
  const escalation = await vt.executeVoiceFunction("prepare_human_escalation", {
    order_ref: "P1", reason: "pagamento não localizado",
    summary: "Cliente afirma quitação integral; relata Pix e dinheiro."
  }, st);
  assert.equal(escalation.prepared_only, true);
  assert.match(st.pendingEscalation.body.mensagem, /INVESTIGAÇÃO DE PAGAMENTO/);
  assert.match(st.pendingEscalation.body.mensagem, /Carlos/);
  assert.match(st.pendingEscalation.body.mensagem, /na semana passada/);
  assert.match(st.pendingEscalation.body.mensagem, /PODE_ENVIAR/);
});

test("alegação de pagamento: permite encaminhar sem detalhes adicionais somente se a cliente recusar responder", async () => {
  const st = outbound();
  st.test = { scenario: "promessa_vencida", promisesEnabled: false };
  st.verifiedCustomer = { id: CLIENT, name: target.name, units: target.units };
  st.accountSummary = { orders: [{ ref: "P1", id: ORDER, code: "PD-TESTE", unit_id: UNIT, unit: "Polo Teste" }], data_status: { payments: "ok" }, recent_payments: [] };
  st.paymentClaimDetected = true;
  say(st, "Não quero responder mais perguntas");
  const r = await vt.executeVoiceFunction("update_payment_investigation", { order_ref: "P1", client_refused: true }, st);
  assert.equal(r.status, "CUSTOMER_DECLINED");
  const escalation = await vt.executeVoiceFunction("prepare_human_escalation", { order_ref: "P1", reason: "pagamento contestado", summary: "Cliente recusou informar detalhes." }, st);
  assert.equal(escalation.prepared_only, true);
  assert.match(st.pendingEscalation.body.mensagem, /recusou informar/);
});
test("modo de teste: promessa segue desligada se você não marcar a opção", async () => {
  const st = { meta: { direction: "inbound", phone: "5567911112222" }, test: { scenario: "nota_vencida", promisesEnabled: false } };
  await vt.executeVoiceFunction("find_customer_for_this_call", {}, st);
  await vt.executeVoiceFunction("verify_customer_identity", { candidate_ref: "C1", full_name: "Rosana Aparecida Teste", cpf_last3: "602" }, st);
  await vt.executeVoiceFunction("get_customer_account", {}, st);
  assert.equal((await vt.executeVoiceFunction("prepare_payment_promise", { order_ref: "P1", amount: 100, due_date: today() }, st)).disabled, true);
});

test("modo de teste: dois números de teste, cada um reconhecido e escolhido pelo índice", () => {
  const phones = tm.parseTestPhones("5522997549353,5569999689392");
  assert.equal(phones.length, 2);
  assert.equal(tm.isTestPhone("556999689392", phones), true);
  assert.equal(tm.isTestPhone("5522997549353", phones), true);
  assert.equal(tm.planTestOutbound({ scenario: "nota_vencida", phones, phoneIndex: 1, today: "2026-12-14" }).phone, "5569999689392");
  assert.equal(tm.planTestOutbound({ scenario: "nota_vencida", phones, today: "2026-12-14" }).phone, "5522997549353");
});

test("regressão DDD 22: cumprimento e 'tá, tá sim' na mesma fala confirmam sem segunda consulta", async () => {
  const st = outbound();
  say(st, "Tudo bem.Tá, tá sim.");
  const before = calls.length;
  const result = await vt.executeVoiceFunction("confirm_called_person", {}, st);
  assert.equal(result.verified, true);
  assert.equal(result.account.total_collectible, 180);
  const after = calls.length;
  assert.ok(after > before);
  for (let i = 0; i < 8; i++) {
    assert.equal((await vt.executeVoiceFunction("get_customer_account", {}, st)).verified, true);
  }
  assert.equal(calls.length, after);
});

test("ambiguidade: pede uma vez, ignora repetições da ferramenta e encerra na segunda resposta ambígua", async () => {
  const st = outbound();
  const before = calls.length;
  say(st, "Tudo bem");
  st.userTurn = 1;
  let r = await vt.executeVoiceFunction("confirm_called_person", {}, st);
  assert.equal(r.ok, false);
  assert.equal(r.code, "IDENTITY_CLARIFY_ONCE");
  for (let i = 0; i < 8; i++) {
    assert.equal((await vt.executeVoiceFunction("confirm_called_person", {}, st)).code, "IDENTITY_WAIT_FOR_REPLY");
    assert.equal((await vt.executeVoiceFunction("get_customer_account", {}, st)).code, "IDENTITY_REQUIRED");
  }
  assert.equal(calls.length, before);
  st.userTurn = 2;
  say(st, "Tudo bem");
  r = await vt.executeVoiceFunction("confirm_called_person", {}, st);
  assert.equal(r.finish_call, "identity_not_confirmed");
  assert.equal(r.verified, false);
  assert.equal(st.verifiedCustomer, undefined);
});

test("eco não confirma; uma resposta nova e clara pode confirmar", async () => {
  const st = outbound();
  st.userTurn = 1;
  st.userTurnEcho = true;
  say(st, "Sou eu");
  assert.equal((await vt.executeVoiceFunction("confirm_called_person", {}, st)).verified, false);
  st.userTurn = 2;
  st.userTurnEcho = false;
  say(st, "Sou eu");
  assert.equal((await vt.executeVoiceFunction("confirm_called_person", {}, st)).verified, true);
});

test("consulta indisponível: chamadas concorrentes compartilham uma consulta e não podem repetir após a falha", async () => {
  fail.orders = true;
  try {
    const st = outbound();
    say(st, "Sou eu");
    const before = calls.length;
    const results = await Promise.all([
      vt.executeVoiceFunction("confirm_called_person", {}, st),
      vt.executeVoiceFunction("confirm_called_person", {}, st),
      vt.executeVoiceFunction("get_customer_account", {}, st),
    ]);
    assert.ok(results.every(r => r.ok === false && r.verified === true && r.code === "ACCOUNT_DATA_UNAVAILABLE" && r.finish_call === "other"));
    const after = calls.length;
    assert.equal(calls.slice(before, after).filter(x => String(x.args.sql).includes("FROM pedido p") && !String(x.args.sql).includes("total_pedidos") && !String(x.args.sql).includes("FROM ocorrenciapedido")).length, 1);
    for (let i = 0; i < 8; i++) {
      assert.equal((await vt.executeVoiceFunction("get_customer_account", {}, st)).code, "ACCOUNT_DATA_UNAVAILABLE");
    }
    assert.equal(calls.length, after);
    assert.equal(st.accountSummary, null);
  } finally { fail.orders = false; }
});

test("saída: contexto preparado antes da ligação evita nova consulta ao MCP após a confirmação", async () => {
  const preparedAccount = {
    data_status: { orders: "ok", promises: "ok", payments: "ok", history: "ok", occurrences: "ok" },
    total_collectible: 180,
    orders: [{ id: ORDER, code: "PD-TESTE", balance: 180 }]
  };
  const preparedAt = Date.now();
  const st = outbound({ preparedAccount, preparedAt });
  st.preloadedAccount = preparedAccount;
  st.preloadedAccountCustomerId = CLIENT;
  st.preloadedAccountExpiresAt = preparedAt + 10 * 60 * 1000;
  st.mcpConnected = true;
  say(st, "Sou eu");
  const before = calls.length;
  const confirmed = await vt.executeVoiceFunction("confirm_called_person", {}, st);
  assert.equal(confirmed.verified, true);
  assert.equal(confirmed.account, preparedAccount);
  const account = await vt.executeVoiceFunction("get_customer_account", {}, st);
  assert.equal(account.total_collectible, 180);
  assert.equal(calls.length, before, "a conta preparada deve ser reutilizada sem nova consulta SQL");
});

test("investigação recusa eco e fala antiga, aceita fala válida durante resposta do modelo", async () => {
  const st = outbound();
  st.test = { scenario: "promessa_vencida", promisesEnabled: false };
  st.verifiedCustomer = { id: CLIENT, name: target.name, units: target.units };
  st.accountSummary = { orders: [{ ref: "P1", id: ORDER, code: "PD-TESTE", unit_id: UNIT, unit: "Polo Teste" }], data_status: { payments: "ok" }, recent_payments: [] };
  say(st, "Paguei tudo por Pix");
  st.userTurnEcho = true;
  assert.equal((await vt.executeVoiceFunction("update_payment_investigation", { order_ref: "P1" }, st)).code, "CUSTOMER_ANSWER_REQUIRED");
  st.userTurnEcho = false;
  st.lastUserUtteranceAt = Date.now() - 60000;
  assert.equal((await vt.executeVoiceFunction("update_payment_investigation", { order_ref: "P1" }, st)).code, "CUSTOMER_ANSWER_REQUIRED");
  say(st, "Paguei tudo por Pix");
  st.lastValidUserTurn = 2;
  st.lastSpeaker = "model";
  const result = await vt.executeVoiceFunction("update_payment_investigation", { order_ref: "P1", claim_scope: "TOTAL", payment_method: "PIX" }, st);
  assert.equal(result.ok, true);
  assert.equal(result.payment_investigation.payment_method, "PIX");
  st.lastUserUtteranceAt += 100;
  assert.equal((await vt.executeVoiceFunction("update_payment_investigation", { order_ref: "P1", payment_method: "DINHEIRO" }, st)).code, "NO_NEW_CUSTOMER_ANSWER");
});

test("negociação simulada calcula e confirma sem gravar no BagTop", async () => {
  const st = outbound();
  st.test = { scenario: "negociacao_progressiva", promisesEnabled: false };
  const before = calls.length;
  assert.equal((await vt.executeVoiceFunction("prepare_negotiation_offer", { order_ref: "P1", kind: "FULL" }, st)).code, "IDENTITY_REQUIRED");
  say(st, "Sou eu");
  const verified = await vt.executeVoiceFunction("confirm_called_person", {}, st);
  assert.equal(verified.account.total_collectible, 1200);
  const date = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Campo_Grande", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
  const half = await vt.executeVoiceFunction("prepare_negotiation_offer", { order_ref: "P1", kind: "TWO_PAYMENTS", first_due_date: date }, st);
  assert.equal(half.payments[0].amount, 600);
  const bad = await vt.executeVoiceFunction("prepare_negotiation_offer", { order_ref: "P1", kind: "MONTHLY", monthly_amount: 99, first_due_date: date }, st);
  assert.equal(bad.code, "AMOUNT_OUTSIDE_LIMIT");
  // regra de 15/12: até 3 parcelas (R$ 200 por mês seriam 6)
  assert.equal((await vt.executeVoiceFunction("prepare_negotiation_offer", { order_ref: "P1", kind: "MONTHLY", monthly_amount: 200, first_due_date: date }, st)).code, "TERM_OUTSIDE_LIMIT");
  const quote = await vt.executeVoiceFunction("prepare_negotiation_offer", { order_ref: "P1", kind: "MONTHLY", monthly_amount: 400, first_due_date: date }, st);
  assert.equal(quote.payments.length, 3);
  assert.equal((await vt.executeVoiceFunction("confirm_negotiation_offer", {}, st)).code, "EXPLICIT_CONSENT_REQUIRED");
  say(st, "Combinado");
  st.lastUserUtteranceAt = Math.max(st.lastUserUtteranceAt, st.negotiationQuote.createdAt + 1);
  const confirmed = await vt.executeVoiceFunction("confirm_negotiation_offer", {}, st);
  assert.equal(confirmed.simulated, true);
  assert.equal(confirmed.registered, false);
  assert.equal(calls.length, before);
  st.paymentClaimDetected = true;
  assert.equal((await vt.executeVoiceFunction("prepare_negotiation_offer", { order_ref: "P1", kind: "FULL" }, st)).code, "NOT_COLLECTIBLE");
});

test("15/12 Rosana: 'Você está falando com a Rosana' confirma de primeira, sem 'é você mesma?'", async () => {
  const st = outbound({ name: "ROSANA TESTE" });
  say(st, "Sei. Você está falando com a Rosana , por quê");
  const r = await vt.executeVoiceFunction("confirm_called_person", {}, st);
  assert.equal(r.verified, true);
  assert.equal(r.code, undefined);
});

test("resposta ambígua pede esclarecimento uma vez, pelo nome", async () => {
  const st = outbound({ name: "ROSANA TESTE" });
  say(st, "Quem quer falar?");
  const r = await vt.executeVoiceFunction("confirm_called_person", {}, st);
  assert.equal(r.code, "IDENTITY_CLARIFY_ONCE");
  assert.match(r.message, /Desculpa, é a Rosana mesmo\?/);
});

test("12h09: com a identidade confirmada, as condições já vêm calculadas (sem rodada extra do backend)", async () => {
  const st = outbound();
  st.test = { scenario: "nota_vencida", promisesEnabled: false };
  say(st, "Isso, ela mesmo");
  const r = await vt.executeVoiceFunction("confirm_called_person", {}, st);
  assert.equal(r.verified, true);
  assert.match(r.negotiation_menu, /CONDIÇÕES QUE O SISTEMA JÁ CALCULOU/);
  assert.match(r.negotiation_menu, /Em duas partes: a metade \(R\$ 206,45\)/);
  assert.match(r.negotiation_menu, /pode descer até R\$ 123,87/);
  assert.match(r.negotiation_menu, /Parcelado: 3 vezes sem juros/);
  assert.match(r.negotiation_menu, /no parcelado a primeira é em até 7 dias/);
  assert.equal(vt.negotiationMenu({ ...st, paymentClaimDetected: true }), null); // contestação: nada de oferta
});
