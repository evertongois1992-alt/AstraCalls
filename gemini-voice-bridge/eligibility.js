// Motor de elegibilidade: decide, pelo código, o que pode ser cobrado e se a ligação pode sair.
// Regra de ouro: falha ou consulta incompleta NUNCA vira "sem saldo", "sem pagamento" ou "sem promessa".
// Quando um dado essencial não veio inteiro, a resposta é "não sei", e a ligação não sai.

export const ORDER_CLASS = Object.freeze({
  COLLECTIBLE: "collectible",                 // débito real, pode cobrar
  AWAITING_SETTLEMENT: "awaiting_settlement", // ABERTURA: acerto do vendedor ainda não feito; não é débito
  PROMISE_ACTIVE: "promise_active",           // promessa pendente dentro do prazo; não cobrar antes da data
  UNDER_INVESTIGATION: "under_investigation", // pedido em investigação
  RESPONSIBILITY_REVIEW: "responsibility_review", // pedido em análise de responsabilidade
  CLOSED_WITH_BALANCE: "closed_with_balance", // FECHADO com saldo: vai para o gerente
  UNKNOWN_STATUS: "unknown_status"            // status que o código não conhece: não cobra, revisar
});

const KNOWN_STATUS = new Set(["ABERTURA", "COBRADO", "FECHADO"]);

const ymd = v => String(v || "").slice(0, 10);

// Promessas do pedido que ainda valem: pendente e com data igual ou depois de hoje.
function activePromiseFor(order, promises, today) {
  return promises.find(p => p.order_id === order.id && p.status === "PENDENTE" && ymd(p.due_date) >= today) || null;
}
function overduePromiseFor(order, promises, today) {
  return promises.find(p => p.order_id === order.id && (p.status === "QUEBRADA" || (p.status === "PENDENTE" && ymd(p.due_date) < today))) || null;
}

export function classifyOrder(order, { promises = [], today }) {
  const status = String(order.status || "").toUpperCase();
  if (!(Number(order.balance) > 0)) return null; // sem saldo não entra na lista
  if (!KNOWN_STATUS.has(status)) return { class: ORDER_CLASS.UNKNOWN_STATUS };
  if (status === "ABERTURA") return { class: ORDER_CLASS.AWAITING_SETTLEMENT };
  if (order.investigation) return { class: ORDER_CLASS.UNDER_INVESTIGATION };
  if (order.responsibility) return { class: ORDER_CLASS.RESPONSIBILITY_REVIEW };
  if (status === "FECHADO") return { class: ORDER_CLASS.CLOSED_WITH_BALANCE };
  const active = activePromiseFor(order, promises, today);
  if (active) return { class: ORDER_CLASS.PROMISE_ACTIVE, promise_due: ymd(active.due_date) };
  const overdue = overduePromiseFor(order, promises, today);
  return { class: ORDER_CLASS.COLLECTIBLE, promise_overdue: Boolean(overdue), promise_overdue_since: overdue ? ymd(overdue.due_date) : null };
}

const DATA_LABEL = {
  orders: "a lista de pedidos",
  promises: "as promessas de pagamento"
};

// Decisão da cliente inteira. data_status: { orders, promises, history } com "ok" | "incomplete" | "failed".
export function decideEligibility(account) {
  const data = account.data_status || {};
  const missing = ["orders", "promises"].filter(k => data[k] !== "ok");
  const orders = account.orders || [];
  const count = c => orders.filter(o => o.eligibility === c).length;
  const counts = Object.fromEntries(Object.values(ORDER_CLASS).map(c => [c, count(c)]));
  if (missing.length) {
    return {
      can_call: false, decision: "data_unknown", counts,
      reason: "Não consegui ler por inteiro " + missing.map(k => DATA_LABEL[k]).join(" e ") + ". Sem esse dado não dá para saber o que é devido, então não vou ligar agora. Tente de novo em alguns minutos."
    };
  }
  if (counts.collectible > 0) return { can_call: true, decision: "call", counts, reason: "" };
  if (!orders.length) return { can_call: false, decision: "nothing_open", counts, reason: "Esse cliente não tem saldo em aberto. Não vou ligar." };
  const parts = [];
  if (counts.promise_active) parts.push(counts.promise_active + " com promessa ainda no prazo");
  if (counts.awaiting_settlement) parts.push(counts.awaiting_settlement + " esperando o acerto do vendedor (ainda não é débito)");
  const manager = counts.under_investigation + counts.responsibility_review + counts.closed_with_balance;
  if (manager) parts.push(manager + " em investigação, responsabilidade ou fechado com saldo (vai para o gerente)");
  if (counts.unknown_status) parts.push(counts.unknown_status + " com situação que eu não reconheço (precisa de revisão)");
  return {
    can_call: false, decision: "nothing_due", counts,
    reason: "Nada para cobrar agora: " + parts.join("; ") + ". Não vou ligar."
  };
}
