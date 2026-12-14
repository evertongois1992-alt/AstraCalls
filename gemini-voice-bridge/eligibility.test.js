// Motor de elegibilidade. Rodar com: node --test eligibility.test.js
import { test } from "node:test";
import assert from "node:assert/strict";
import { classifyOrder, decideEligibility, ORDER_CLASS as C } from "./eligibility.js";

const today = "2026-12-14";
const ord = (extra = {}) => ({ id: "o1", status: "COBRADO", balance: 150, investigation: false, responsibility: false, ...extra });
const cls = (o, promises = []) => classifyOrder(o, { promises, today })?.class;

test("classificação de cada pedido", () => {
  assert.equal(cls(ord()), C.COLLECTIBLE);
  assert.equal(cls(ord({ status: "ABERTURA" })), C.AWAITING_SETTLEMENT);
  assert.equal(cls(ord({ investigation: true })), C.UNDER_INVESTIGATION);
  assert.equal(cls(ord({ responsibility: true })), C.RESPONSIBILITY_REVIEW);
  assert.equal(cls(ord({ status: "FECHADO" })), C.CLOSED_WITH_BALANCE);
  assert.equal(cls(ord({ status: "OUTRO" })), C.UNKNOWN_STATUS);
  assert.equal(classifyOrder(ord({ balance: 0 }), { promises: [], today }), null);
});

test("promessa no prazo segura a cobrança; vencida ou quebrada libera", () => {
  assert.equal(cls(ord(), [{ order_id: "o1", status: "PENDENTE", due_date: "2026-12-20" }]), C.PROMISE_ACTIVE);
  assert.equal(cls(ord(), [{ order_id: "o1", status: "PENDENTE", due_date: today }]), C.PROMISE_ACTIVE); // vence hoje: ainda no prazo
  const late = classifyOrder(ord(), { promises: [{ order_id: "o1", status: "PENDENTE", due_date: "2026-12-10" }], today });
  assert.equal(late.class, C.COLLECTIBLE);
  assert.equal(late.promise_overdue, true);
  assert.equal(cls(ord(), [{ order_id: "o1", status: "QUEBRADA", due_date: "2026-12-01" }]), C.COLLECTIBLE);
  assert.equal(cls(ord(), [{ order_id: "o2", status: "PENDENTE", due_date: "2026-12-20" }]), C.COLLECTIBLE); // promessa de outro pedido
  assert.equal(cls(ord(), [{ order_id: "o1", status: "PAGA", due_date: "2026-12-20" }]), C.COLLECTIBLE);
});

const account = (orders, data = {}) => ({ orders, data_status: { orders: "ok", promises: "ok", ...data } });

test("decisão: consulta que falhou ou veio incompleta bloqueia a ligação", () => {
  const o = [{ ...ord(), eligibility: C.COLLECTIBLE }];
  for (const data of [{ promises: "failed" }, { promises: "incomplete" }, { orders: "failed" }, { orders: "incomplete" }, { promises: undefined }]) {
    const d = decideEligibility(account(o, data));
    assert.equal(d.can_call, false, JSON.stringify(data));
    assert.equal(d.decision, "data_unknown");
  }
  // sem pedidos porque a consulta falhou NÃO é "sem saldo"
  assert.equal(decideEligibility(account([], { orders: "failed" })).decision, "data_unknown");
});

test("decisão: liga só quando há débito real", () => {
  assert.equal(decideEligibility(account([{ eligibility: C.COLLECTIBLE }, { eligibility: C.AWAITING_SETTLEMENT }])).can_call, true);
  assert.equal(decideEligibility(account([])).decision, "nothing_open");
  const d = decideEligibility(account([{ eligibility: C.PROMISE_ACTIVE }, { eligibility: C.AWAITING_SETTLEMENT }, { eligibility: C.CLOSED_WITH_BALANCE }]));
  assert.equal(d.can_call, false);
  assert.equal(d.decision, "nothing_due");
  assert.match(d.reason, /promessa ainda no prazo/);
  assert.match(d.reason, /acerto do vendedor/);
  assert.match(d.reason, /resíduo abaixo de R\$ 1/);
});

test("o que o BagTop mostrou: comprovante aguardando, protesto e acerto atrasado", () => {
  assert.equal(cls(ord({ proof_pending: true })), C.PROOF_PENDING);
  assert.equal(cls(ord({ in_protest: true })), C.IN_PROTEST);
  assert.equal(cls(ord({ status: "ABERTURA", settlement_date: "2026-12-20" })), C.AWAITING_SETTLEMENT);
  assert.equal(cls(ord({ status: "ABERTURA", settlement_date: "2026-12-01" })), C.SETTLEMENT_OVERDUE);
  assert.equal(cls(ord({ status: "ABERTURA" })), C.AWAITING_SETTLEMENT); // sem data: não presume atraso
  const d = decideEligibility(account([{ eligibility: C.PROOF_PENDING }, { eligibility: C.SETTLEMENT_OVERDUE }, { eligibility: C.IN_PROTEST }]));
  assert.equal(d.can_call, false);
  assert.match(d.reason, /comprovante/);
  assert.match(d.reason, /acerto atrasado/);
  assert.match(d.reason, /protesto/);
});
