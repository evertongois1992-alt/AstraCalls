import { classifyOrder, decideEligibility, ORDER_CLASS } from "./eligibility.js";
import { scenarioCustomer, scenarioRaw, scenarioOrderItems } from "./test-scenarios.js";
import { randomUUID } from "node:crypto";
import { callMcpTool, getMcpUnits, mcpConnected } from "./mcp-client.js";
import { CALL_OUTCOMES } from "./call-script.js";
import { affirmative, identityAffirmative, outboundConfirmationNeedsCpf, allowedPaymentOptions, validatePromise, buildNegotiationOffer } from "./rules.js";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const digits = (v) => String(v || "").replace(/\D/g, "");
const norm = (v) => String(v || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9 ]/g, " ").replace(/\s+/g, " ").trim();
const sqlQ = (v) => "'" + String(v).replace(/'/g, "''") + "'";
const isFlag = (v) => ["S","SIM","TRUE","1","YES"].includes(String(v ?? "").trim().toUpperCase());

function textFrom(value) {
  if (typeof value === "string") {
    try { return JSON.parse(value); } catch { return value; }
  }
  return value;
}
function rowsFrom(value) {
  const v = textFrom(value);
  if (Array.isArray(v)) return v;
  if (Array.isArray(v?.linhas)) return v.linhas;
  if (Array.isArray(v?.rows)) return v.rows;
  if (Array.isArray(v?.result)) return v.result;
  if (Array.isArray(v?.data)) return v.data;
  return [];
}
async function sqlRows(sql, limite = 100) {
  const r = await callMcpTool("consultar_sql", { sql, limite });
  return rowsFrom(r);
}
// Igual a sqlRows, mas diz se a resposta veio inteira. Erro continua sendo erro (quem chama decide).
async function sqlRowsChecked(sql, limite = 100) {
  const r = textFrom(await callMcpTool("consultar_sql", { sql, limite }));
  const rows = rowsFrom(r);
  const truncated = Boolean(r?.truncado) || rows.length >= limite;
  return { rows, truncated };
}
async function settle(promise) {
  try { return { ok: true, value: await promise }; } catch (error) { return { ok: false, error }; }
}
function unwrapApi(value) {
  const v = textFrom(value);
  if (v?.resposta) return textFrom(v.resposta);
  if (v?.result && !Array.isArray(v.result)) return textFrom(v.result);
  return v;
}
function todayLocal() {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/Campo_Grande", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
}
function getUnitsArray(units) {
  return (units?.unidades || []).map(u => ({ id: u.id || u.unidadeid, name: u.nome || u.nomefantasia || "", segmento: u.segmento || [] }))
    .filter(u => UUID_RE.test(String(u.id || "")));
}
function segmentOf(unit) {
  const u = norm(unit);
  if (/semi|joia/.test(u)) return "semijoias";
  if (/enx/.test(u)) return "enxoval";
  if (/ling|moda|vest/.test(u)) return "lingerie e roupas";
  return "";
}
function displayFirst(n) {
  const w = String(n || "").trim().toLowerCase();
  return w ? w.charAt(0).toUpperCase() + w.slice(1) : "";
}
// Resumo do histórico para a conversa. O perfil é só uma pista de tom, nunca motivo para pressionar.
export function summarizeHistory(row) {
  if (!row) return null;
  const n = (v) => Number(v || 0);
  const total = n(row.total_pedidos), settled = n(row.quitados), firstVisit = n(row.quitados_primeira);
  const broken = n(row.promessas_quebradas), promises = n(row.promessas_total);
  let profile = "sem_historico";
  if (total <= 1 && settled === 0) profile = "cliente_nova";
  else if (settled >= 3 && firstVisit / settled >= 0.8 && broken === 0) profile = "boa_pagadora";
  else if (broken >= 2 || (settled > 0 && firstVisit / settled < 0.5)) profile = "precisa_de_cuidado";
  else if (settled > 0) profile = "regular";
  return {
    orders_total: total, orders_settled: settled, settled_at_first_visit: firstVisit,
    customer_since: row.primeiro_pedido || "", last_order: row.ultimo_pedido || "",
    promises_total: promises, promises_broken: broken, profile,
    how_to_use: "Use para personalizar com respeito (ex.: reconhecer que ela sempre acertou certinho). Nunca use para envergonhar ou pressionar. Não leia os números como relatório."
  };
}
export function isCollectible(o) {
  if (o.eligibility) return o.eligibility === ORDER_CLASS.COLLECTIBLE;
  return !o.investigation && !o.responsibility && !o.needs_human_review && !o.awaiting_settlement && o.balance > 0;
}
function formatMoney(n) {
  return Number(n || 0).toLocaleString("pt-BR", { style: "currency", currency: "BRL" });
}
function isTrue(v) { return v === true || v === "t" || v === "true" || v === 1; }
function asArray(v) { return Array.isArray(v) ? v : []; }

export async function findCustomersByPhone(rawPhone) {
  const phone = digits(rawPhone);
  if (phone.length < 10) return { ok: false, code: "NO_CALLER_NUMBER", candidates: [] };
  const units = getUnitsArray(await getMcpUnits());
  const unitIds = [...new Set(units.map(u => u.id))];
  if (!unitIds.length) return { ok: false, code: "NO_UNIT_SCOPE", candidates: [] };
  const last = phone.slice(-11);
  const sql = `
    SELECT DISTINCT c.id::text AS clienteid, c.nomecompleto AS nome, c.cpf AS cpf,
           p.unidadeid::text AS unidadeid, COALESCE(u.nomefantasia,'') AS unidade
    FROM contatocliente cc
    JOIN cliente c ON c.id = cc.clienteid
    JOIN pedido p ON p.clienteid = c.id
    LEFT JOIN unidade u ON u.id = p.unidadeid
    WHERE regexp_replace(COALESCE(cc.contato,''), '[^0-9]', '', 'g') LIKE '%${last}'
      AND p.unidadeid IN (${unitIds.map(sqlQ).join(",")})
    ORDER BY c.nomecompleto
    LIMIT 50
  `;
  const rows = await sqlRows(sql, 50);
  const grouped = new Map();
  for (const row of rows) {
    const id = String(row.clienteid || "");
    if (!UUID_RE.test(id)) continue;
    if (!grouped.has(id)) grouped.set(id, { id, name: row.nome || "", cpf: digits(row.cpf), units: [] });
    const entry = grouped.get(id);
    if (row.unidadeid && !entry.units.some(u => u.id === row.unidadeid)) entry.units.push({ id: row.unidadeid, name: row.unidade || "" });
  }
  return { ok: true, candidates: [...grouped.values()].map((x, i) => ({ ...x, ref: "C" + (i + 1) })) };
}

export async function loadCustomerAccount(customer) {
  const units = getUnitsArray(await getMcpUnits());
  const unitIds = [...new Set(units.map(u => u.id))];
  if (!unitIds.length) throw new Error("Nenhuma unidade autorizada para consulta.");
  const inUnits = unitIds.map(sqlQ).join(",");
  const customerId = customer.id;
  const ordersSql = `
    SELECT p.id::text AS pedidoid, p.pedidocodigointerno AS pedido,
           p.unidadeid::text AS unidadeid, COALESCE(u.nomefantasia,'') AS unidade,
           p.pracaid::text AS pracaid, COALESCE(pr.nome,'') AS praca,
           p.status::text AS status, COALESCE(p.saldo::numeric,0) AS saldo,
           COALESCE(p.valorentregue::numeric,0) AS valorentregue,
           COALESCE(p.valorvendido::numeric,0) AS valorvendido,
           p.semanacobranca, p.anocobranca, p.datacobranca::text AS datacobranca,
           COALESCE(p.pedidoinvestigacao::text,'N') AS investigacao,
           COALESCE(p.pedidoresponsabilidade::text,'N') AS responsabilidade,
           COALESCE(p.motivoresponsabilidade,'') AS motivoresponsabilidade,
           p.datapedido::text AS datapedido,
           p.funcionarioid::text AS vendedorid,
           split_part(COALESCE(f.nomecompleto,''), ' ', 1) AS vendedor,
           EXISTS (SELECT 1 FROM protestopedido pt WHERE pt.pedidoid = p.id) AS emprotesto,
           EXISTS (SELECT 1 FROM pagamentopedido pg JOIN comprovantepraca cp ON cp.pagamentopedidoid = pg.id
                   WHERE pg.pedidoid = p.id AND cp.status::text = 'AGUARDANDO') AS comprovanteaguardando
    FROM pedido p
    LEFT JOIN unidade u ON u.id = p.unidadeid
    LEFT JOIN praca pr ON pr.id = p.pracaid
    LEFT JOIN funcionario f ON f.id = p.funcionarioid
    WHERE p.clienteid = ${sqlQ(customerId)}
      AND p.unidadeid IN (${inUnits})
      AND COALESCE(p.saldo::numeric,0) > 0
    ORDER BY p.datacobranca DESC NULLS LAST
    LIMIT 100
  `;
  const paymentsSql = `
    SELECT pg.id::text AS pagamentoid, pg.pedidoid::text AS pedidoid,
           p.pedidocodigointerno AS pedido, COALESCE(pg.valorpago::numeric,0) AS valor,
           pg.formapagamento::text AS forma, pg.tipopagamento::text AS tipo,
           pg.datacadastro::text AS data, pg.semanatrabalho AS semana, pg.anotrabalho AS ano,
           COALESCE(pg.origem::text,'') AS origem
    FROM pagamentopedido pg
    JOIN pedido p ON p.id = pg.pedidoid
    WHERE p.clienteid = ${sqlQ(customerId)}
      AND p.unidadeid IN (${inUnits})
    ORDER BY pg.datacadastro DESC
    LIMIT 30
  `;
  // Histórico da cliente (todas as notas nas unidades autorizadas, inclusive as já quitadas).
  const historySql = `
    SELECT count(*) AS total_pedidos,
           count(*) FILTER (WHERE p.status::text IN ('COBRADO','FECHADO') AND COALESCE(p.saldo::numeric,0) <= 0) AS quitados,
           count(*) FILTER (WHERE p.status::text IN ('COBRADO','FECHADO') AND COALESCE(p.saldo::numeric,0) <= 0
             AND NOT EXISTS (SELECT 1 FROM pagamentopedido pg WHERE pg.pedidoid = p.id AND pg.tipopagamento::text = 'SEGUNDACOBRANCA')) AS quitados_primeira,
           min(p.datapedido)::date::text AS primeiro_pedido,
           max(p.datapedido)::date::text AS ultimo_pedido,
           (SELECT count(*) FROM promessapagamento pp WHERE pp.clienteid = ${sqlQ(customerId)} AND pp.unidadeid IN (${inUnits}) AND pp.status::text = 'QUEBRADA') AS promessas_quebradas,
           (SELECT count(*) FROM promessapagamento pp WHERE pp.clienteid = ${sqlQ(customerId)} AND pp.unidadeid IN (${inUnits})) AS promessas_total
    FROM pedido p
    WHERE p.clienteid = ${sqlQ(customerId)}
      AND p.unidadeid IN (${inUnits})
  `;
  // Promessas pelo id da cliente (exato). Antes era busca por nome na tela de promessas,
  // e uma falha virava "sem promessa": isso podia cobrar quem já tinha prometido.
  const promisesSql = `
    SELECT pp.id::text AS promessaid, pp.pedidoid::text AS pedidoid, p.pedidocodigointerno AS pedido,
           COALESCE(pp.valor::numeric,0) AS valor, pp.dataprometida::text AS dataprometida,
           pp.status::text AS status, pp.datacadastro::text AS criadaem
    FROM promessapagamento pp
    LEFT JOIN pedido p ON p.id = pp.pedidoid
    WHERE pp.clienteid = ${sqlQ(customerId)}
      AND pp.unidadeid IN (${inUnits})
    ORDER BY pp.datacadastro DESC
    LIMIT 200
  `;
  const occurrencesSql = `
    SELECT o.id::text AS ocorrenciaid,
           CASE WHEN o.pedidoid IN (SELECT p2.id FROM pedido p2 WHERE p2.clienteid = ${sqlQ(customerId)} AND p2.unidadeid IN (${inUnits}))
                THEN o.pedidoid::text ELSE NULL END AS pedidoid,
           CASE WHEN o.pedidoid IN (SELECT p2.id FROM pedido p2 WHERE p2.clienteid = ${sqlQ(customerId)} AND p2.unidadeid IN (${inUnits}))
                THEN COALESCE(p.pedidocodigointerno,'') ELSE '' END AS pedido,
           o.funcionarioidinfrator::text AS funcionarioidinfrator,
           COALESCE(fi.nomecompleto,'') AS funcionarioenvolvido,
           (o.pedidoid IN (SELECT p2.id FROM pedido p2 WHERE p2.clienteid = ${sqlQ(customerId)} AND p2.unidadeid IN (${inUnits}))) AS related_to_customer_order,
           o.semanatrabalho, o.anotrabalho,
           CASE WHEN o.pedidoid IN (SELECT p2.id FROM pedido p2 WHERE p2.clienteid = ${sqlQ(customerId)} AND p2.unidadeid IN (${inUnits}))
                THEN COALESCE(o.descricao,'') ELSE '' END AS descricao,
           COALESCE(o.valor::numeric,0) AS valor, o.datacadastro::text AS data
    FROM ocorrenciapedido o
    LEFT JOIN pedido p ON p.id = o.pedidoid
    LEFT JOIN funcionario fi ON fi.id = o.funcionarioidinfrator
    WHERE o.unidadeid IN (${inUnits})
      AND (
        o.pedidoid IN (SELECT p2.id FROM pedido p2 WHERE p2.clienteid = ${sqlQ(customerId)} AND p2.unidadeid IN (${inUnits}))
        OR o.funcionarioidinfrator IN (
          SELECT DISTINCT p3.funcionarioid FROM pedido p3
          WHERE p3.clienteid = ${sqlQ(customerId)} AND p3.unidadeid IN (${inUnits}) AND p3.funcionarioid IS NOT NULL
        )
      )
    ORDER BY o.datacadastro DESC
    LIMIT 50
  `;
  const [ordersRes, paymentsRes, unitsRes, historyRes, promisesRes, occurrencesRes] = await Promise.all([
    settle(sqlRowsChecked(ordersSql, 100)), settle(sqlRows(paymentsSql, 30)),
    settle(sqlRows(`SELECT id::text AS unidadeid, nomefantasia AS unidade, COALESCE(enviodepromessawhatsapp::text,'N') AS enviodepromessawhatsapp FROM unidade WHERE id IN (${inUnits})`, 50)),
    settle(sqlRows(historySql, 1)), settle(sqlRowsChecked(promisesSql, 200)),
    settle(sqlRowsChecked(occurrencesSql, 50))
  ]);
  const statusOf = r => !r.ok ? "failed" : (r.value?.truncated ? "incomplete" : "ok");
  const data_status = {
    orders: statusOf(ordersRes),
    promises: statusOf(promisesRes),
    payments: paymentsRes.ok ? "ok" : "failed",
    history: historyRes.ok ? "ok" : "failed",
    occurrences: !occurrencesRes.ok ? "failed" : (occurrencesRes.value?.truncated ? "incomplete" : "ok")
  };
  for (const [k, r] of Object.entries({ orders: ordersRes, promises: promisesRes, payments: paymentsRes, history: historyRes, occurrences: occurrencesRes, units: unitsRes })) {
    if (!r.ok) console.warn("Consulta da conta falhou:", k, String(r.error?.message || r.error).slice(0, 200));
  }
  return buildAccountSummary({
    customer, data_status, today: todayLocal(),
    orderRows: ordersRes.ok ? ordersRes.value.rows : [],
    paymentRows: paymentsRes.ok ? paymentsRes.value : [],
    unitRows: unitsRes.ok ? unitsRes.value : [],
    historyRows: historyRes.ok ? historyRes.value : [],
    promiseRawRows: promisesRes.ok ? promisesRes.value.rows : [],
    occurrenceRows: occurrencesRes.ok ? occurrencesRes.value.rows : []
  });
}

// Monta a conta a partir das linhas cruas. O modo de teste usa este mesmo caminho,
// para que o cenário simulado passe pelas mesmas regras de uma cliente real.
export function buildAccountSummary({ customer, data_status, today, orderRows, paymentRows, unitRows, historyRows, promiseRawRows, occurrenceRows = [] }) {
  const promiseRows = promiseRawRows.map(p => ({
    promise_id: p.promessaid, order_id: p.pedidoid, order_code: p.pedido,
    amount: Number(p.valor || 0), due_date: String(p.dataprometida || "").slice(0, 10),
    status: String(p.status || "").toUpperCase(), created_at: p.criadaem
  }));
  const orders = orderRows.map((o, i) => ({
    ref: "P" + (i + 1), id: o.pedidoid, code: o.pedido || "Pedido sem código",
    unit_id: o.unidadeid, unit: o.unidade, plaza: o.praca,
    seller_id: o.vendedorid || null,
    status: o.status, balance: Number(o.saldo || 0),
    week: o.semanacobranca, year: o.anocobranca, collection_date: o.datacobranca,
    settlement_date: String(o.datacobranca || "").slice(0, 10),
    investigation: isFlag(o.investigacao), responsibility: isFlag(o.responsabilidade),
    needs_human_review: String(o.status || "").toUpperCase() === "FECHADO",
    // ABERTURA = mercadoria entregue e acerto ainda não feito pelo vendedor: NÃO é débito.
    awaiting_settlement: String(o.status || "").toUpperCase() === "ABERTURA",
    responsibility_reason: o.motivoresponsabilidade || "",
    segment: segmentOf(o.unidade),
    seller_first_name: displayFirst(o.vendedor),
    delivered_on: String(o.datapedido || "").slice(0, 10),
    in_protest: isTrue(o.emprotesto),
    proof_pending: isTrue(o.comprovanteaguardando)
  }));
  for (const o of orders) {
    const c = classifyOrder(o, { promises: data_status.promises === "ok" ? promiseRows : [], today });
    o.eligibility = c?.class || null;
    if (c?.promise_due) o.promise_due = c.promise_due;
    if (c?.promise_overdue) { o.promise_overdue = true; o.promise_overdue_since = c.promise_overdue_since; }
  }
  const investigationBalance = orders.filter(o => o.investigation).reduce((a,o)=>a+o.balance,0);
  const responsibilityBalance = orders.filter(o => !o.investigation && o.responsibility).reduce((a,o)=>a+o.balance,0);
  const collectible = orders.filter(isCollectible).reduce((a,o)=>a+o.balance,0);
  const promisedActive = orders.filter(o => o.eligibility === ORDER_CLASS.PROMISE_ACTIVE).reduce((a,o)=>a+o.balance,0);
  const awaiting = orders.filter(o => o.awaiting_settlement).reduce((a,o)=>a+o.balance,0);
  const summary = {
    customer_name: customer.name,
    total_collectible: Number(collectible.toFixed(2)),
    total_in_investigation: Number(investigationBalance.toFixed(2)),
    total_in_responsibility_review: Number(responsibilityBalance.toFixed(2)),
    total_awaiting_settlement: Number(awaiting.toFixed(2)),
    total_with_active_promise: Number(promisedActive.toFixed(2)),
    data_status,
    data_warnings: dataWarnings(data_status),
    note: "Pedidos com awaiting_settlement=true ainda esperam o acerto do vendedor: não são débito e não se cobra. Cobrável é só total_collectible.",
    upcoming_settlements: orders.filter(o => o.awaiting_settlement).map(o => ({ order_ref: o.ref, segment: o.segment, seller_first_name: o.seller_first_name, settlement_date: o.settlement_date })),
    history: data_status.history === "ok" ? summarizeHistory(historyRows[0]) : null,
    seller_occurrences: data_status.occurrences === "ok" ? occurrenceRows.map(o => ({
      date: o.data, week: o.semanatrabalho, year: o.anotrabalho,
      scope: o.related_to_customer_order ? "pedido_da_cliente" : "historico_do_vendedor",
      order_code: o.related_to_customer_order ? (o.pedido || null) : null,
      employee_name: o.funcionarioenvolvido || "",
      employee_mentioned: Boolean(o.funcionarioidinfrator),
      description: o.related_to_customer_order ? String(o.descricao || "").slice(0, 500) : "",
      category: o.related_to_customer_order ? "ocorrencia_do_pedido" : "ocorrencia_anterior_do_vendedor",
      amount: Number(o.valor || 0)
    })) : null,
    orders,
    recent_payments: paymentRows.map(p => ({
      order_code: p.pedido, amount: Number(p.valor || 0), form: p.forma,
      type: p.tipo, date: p.data, week: p.semana, year: p.ano, origin: p.origem
    })),
    promises: data_status.promises === "ok" ? promiseRows : null,
    promise_delivery_by_unit: unitRows.map(u => ({ unit: u.unidade, automatic_whatsapp: isFlag(u.enviodepromessawhatsapp) }))
  };
  summary.eligibility = decideEligibility(summary);
  return summary;
}

// Condições que o código já calculou para a cliente confirmada, em português falado.
// Vai junto da conta (os dois provedores) e, na OpenAI, também para a voz, que assim
// explica as condições sem esperar o backend. Nada aqui é registro: é só o que pode ser oferecido.
const brl = v => "R$ " + Number(v).toFixed(2).replace(".", ",");
const dm = ymd => { const [, m, d] = String(ymd).split("-"); return d + "/" + m; };
export function negotiationMenu(callState) {
  const acc = callState.accountSummary;
  if (!acc || !callState.verifiedCustomer || callState.paymentClaimDetected) return null;
  const options = allowedPaymentOptions(process.env, { test: Boolean(callState.test) });
  const today = todayLocal();
  const orders = (acc.orders || []).filter(isCollectible).slice(0, 3);
  if (!orders.length) return null;
  const lines = [];
  for (const o of orders) {
    const base = { order: o, today, options, promisesStatus: acc.data_status?.promises, existingPromises: acc.promises };
    const label = "Pedido " + o.ref + (o.segment ? " (" + o.segment + (o.seller_first_name ? ", vendedor " + o.seller_first_name : "") + ")" : "") + ", saldo " + brl(o.balance);
    const full = buildNegotiationOffer({ ...base, kind: "FULL" });
    if (!full.ok) { lines.push("- " + label + ": não negociar pela ligação (" + full.message + ")"); continue; }
    const fullLimit = new Date(today + "T12:00:00Z"); fullLimit.setUTCDate(fullLimit.getUTCDate() + options.full_payment_max_days);
    lines.push("- " + label + ".");
    lines.push("  - Tudo de uma vez: hoje ou até " + dm(fullLimit.toISOString().slice(0, 10)) + ".");
    const two = buildNegotiationOffer({ ...base, kind: "TWO_PAYMENTS" });
    if (two.ok) {
      const remLimit = new Date(today + "T12:00:00Z"); remLimit.setUTCDate(remLimit.getUTCDate() + options.partial_remainder_max_days);
      lines.push("  - Em duas partes: a metade (" + brl(two.payments[0].amount) + ") até " + dm(fullLimit.toISOString().slice(0, 10)) + " e o resto até " + dm(remLimit.toISOString().slice(0, 10)) + ". Se ela não conseguir a metade, a entrada pode descer até " + brl(two.min_entry) + ".");
    } else lines.push("  - Em duas partes: não (" + two.message + ")");
    const monthly = buildNegotiationOffer({ ...base, kind: "MONTHLY" });
    if (monthly.ok) {
      const firstLimit = new Date(today + "T12:00:00Z"); firstLimit.setUTCDate(firstLimit.getUTCDate() + options.monthly_first_max_days);
      lines.push("  - Parcelado: " + monthly.payments.length + " vezes sem juros de cerca de " + brl(monthly.payments[monthly.payments.length - 1].amount) + ", a primeira até " + dm(firstLimit.toISOString().slice(0, 10)) + " (no parcelado a primeira é em até " + options.monthly_first_max_days + " dias; se ela só puder começar depois, ofereça as duas partes).");
    } else if (monthly.code !== "USE_TWO_PAYMENTS") lines.push("  - Parcelado: não (" + monthly.message + ")");
  }
  lines.push("- Fora disso (tudo depois de " + options.full_payment_max_days + " dias, entrada abaixo do mínimo, mais de " + options.monthly_max_payments + " parcelas): diga que vai mandar a proposta para análise da equipe.");
  return "CONDIÇÕES QUE O SISTEMA JÁ CALCULOU PARA ESTA CLIENTE (use na conversa; não leia tudo de uma vez):\n" + lines.join("\n");
}

// Pedidos não vieram inteiros: a IA não pode falar de valores (nem de "zero").
function accountUnavailable() {
  return {
    code: "ACCOUNT_DATA_UNAVAILABLE",
    finish_call: "other",
    message: "Não consulte de novo nem mencione pedido ou valores. Avise uma única vez: 'Não consegui acessar o sistema agora. Obrigado pela atenção e até logo.' Não prometa retorno ou encaminhamento."
  };
}

function dataWarnings(st) {
  const w = [];
  if (st.orders !== "ok") w.push("A lista de pedidos não veio inteira. Não diga valores totais nem que a cliente não deve nada; diga que o sistema não respondeu e ofereça retorno ou o gerente.");
  if (st.promises !== "ok") w.push("As promessas de pagamento não vieram. Não diga que ela não tem promessa e não registre promessa nova.");
  if (st.payments !== "ok") w.push("Os pagamentos recentes não vieram. Não diga que ela não pagou; se disser que pagou, siga o fluxo de 'já paguei' e ofereça conferência.");
  if (st.history !== "ok") w.push("O histórico não veio. Não comente o histórico dela.");
  if (st.occurrences !== "ok") w.push("As ocorrências operacionais relacionadas aos pedidos/vendedores não vieram completas. Não afirme que não existem ocorrências.");
  return w;
}

export function getVoiceFunctionDeclarations() {
  return [
    {
      name: "find_customer_for_this_call",
      description: "Ligação RECEBIDA: localiza possíveis cadastros pelo telefone de quem ligou, quando o assunto for pedido, saldo ou pagamento. Na ligação de SAÍDA o cliente já está definido e esta ferramenta só devolve ele. Retorna somente nomes e referências temporárias; não revela saldo.",
      behavior: "NON_BLOCKING",
      parameters: { type: "OBJECT", properties: {}, required: [] }
    },
    {
      name: "confirm_called_person",
      description: "Ligação feita pelo Grupo Top: use logo depois que a pessoa responder que é a cliente procurada (ex.: 'sou eu', 'é ela', 'sim'). Enquanto confere, se precisar falar, diga só que é do Grupo Top; diga o motivo da ligação só depois da resposta do sistema. O sistema confere a fala e, se confirmar, já devolve a conta. Não peça CPF nesta ligação.",
      behavior: "BLOCKING",
      parameters: { type: "OBJECT", properties: {}, required: [] }
    },
    {
      name: "verify_customer_identity",
      description: "Confirmação segura pelo CPF. Só para ligação RECEBIDA: envie candidate_ref, full_name e cpf_last3. Na ligação FEITA pelo Grupo Top não use: lá a confirmação é pelo nome (confirm_called_person). Só depois de sucesso você pode consultar ou revelar valores. Duas falhas bloqueiam a consulta nesta ligação.",
      behavior: "BLOCKING",
      parameters: { type: "OBJECT", properties: {
        candidate_ref: { type: "STRING", description: "Referência retornada por find_customer_for_this_call. Na ligação de saída pode ficar vazia." },
        full_name: { type: "STRING", description: "Nome completo informado pela pessoa (só na ligação recebida)." },
        cpf_last3: { type: "STRING", description: "Somente os três últimos dígitos do CPF, informados pela pessoa." }
      }, required: ["cpf_last3"] }
    },
    {
      name: "get_customer_account",
      description: "Depois da identidade confirmada, disponibiliza o contexto preparado da conta: pedidos, saldos, pagamentos recentes, promessas, histórico e ocorrências operacionais relacionadas aos pedidos e vendedores. O saldo correto é a soma dos saldos positivos dos pedidos, separado por unidade e por pedidos em investigação/responsabilidade.",
      behavior: "NON_BLOCKING",
      parameters: { type: "OBJECT", properties: {}, required: [] }
    },
    {
      name: "get_order_detail",
      description: "Consulta os detalhes de um pedido já listado na conta confirmada.",
      behavior: "NON_BLOCKING",
      parameters: { type: "OBJECT", properties: {
        order_ref: { type: "STRING", description: "Referência temporária do pedido, por exemplo P1." }
      }, required: ["order_ref"] }
    },
    {
      name: "update_payment_investigation",
      description: "Use OBRIGATORIAMENTE quando a cliente disser que já pagou, pagou uma parte ou que o saldo não considera um pagamento. Chame ANTES de formular a próxima pergunta, uma única vez por resposta real da cliente. Aguarde o resultado. Se já falou uma pergunta, não repita ao receber o resultado. A ferramenta conduz uma pergunta por vez: compara pagamentos já registrados para o pedido e pergunta se é aquele ou outro; depois coleta se quitou tudo ou parte, forma, valores, data aproximada, quem recebeu/beneficiário e comprovante. Informe somente o que a cliente realmente disse. Se ela não souber, use unknown_fields; se recusar responder, use client_refused=true. Siga next_question até ready_for_review=true. NÃO encaminhe ao gerente antes disso, salvo recusa explícita da cliente.",
      behavior: "NON_BLOCKING",
      parameters: { type: "OBJECT", properties: {
        order_ref: { type: "STRING", description: "Referência do pedido em discussão, por exemplo P1." },
        registered_payment_relation: { type: "STRING", enum: ["MESMO", "ADICIONAL", "OUTRO", "NAO_LEMBRA"], description: "Se o pagamento já encontrado no sistema é o que a cliente está mencionando, se ela fez outro além dele ou se não lembra." },
        claim_scope: { type: "STRING", enum: ["TOTAL", "PARCIAL", "NAO_SABE"], description: "Se a cliente afirma que quitou tudo ou fez apenas parte do pagamento." },
        payment_method: { type: "STRING", enum: ["PIX", "DINHEIRO", "AMBOS", "OUTRO", "NAO_LEMBRA"], description: "Forma de pagamento relatada pela cliente." },
        payment_amount: { type: "NUMBER", description: "Valor total que a cliente afirma ter pago, quando foi uma forma só ou quando sabe apenas o total." },
        pix_amount: { type: "NUMBER", description: "Valor que a cliente afirma ter pago por Pix, se houver." },
        cash_amount: { type: "NUMBER", description: "Valor que a cliente afirma ter entregue em dinheiro, se houver." },
        payment_date: { type: "STRING", description: "Data ou período aproximado informado pela cliente. Preserve expressões como 'na semana passada' se não souber o dia." },
        payment_recipient: { type: "STRING", description: "Nome do vendedor que recebeu o dinheiro ou nome que apareceu como recebedor do Pix, conforme informado." },
        proof_status: { type: "STRING", enum: ["TEM", "PODE_ENVIAR", "NAO_TEM", "NAO_SABE", "RECUSOU"], description: "Se tem comprovante/recibo e se consegue encaminhar pelo canal oficial." },
        unknown_fields: { type: "ARRAY", items: { type: "STRING", enum: ["pagamento_registrado", "escopo", "forma", "valor", "divisao", "data", "recebedor", "comprovante"] }, description: "Campos que a cliente explicitamente disse não lembrar ou não saber. Não use para campos que ainda não foram perguntados." },
        client_refused: { type: "BOOLEAN", description: "Marque true somente se a cliente explicitamente recusar continuar respondendo às perguntas da investigação." },
        details: { type: "STRING", description: "Outro detalhe relevante dito pela cliente, sem inferir fatos." }
      }, required: ["order_ref"] }
    },
    {
      name: "prepare_negotiation_offer",
      description: "Calcula uma condição concreta para um único pedido confirmado e cobrável, sem gravar nada; o código valida os limites. FULL: tudo numa data em até 30 dias. TWO_PAYMENTS: entrada (sem first_amount começa pela metade; mínimo = o maior entre 30% do saldo e R$ 100, devolvido em min_entry) em até 30 dias e o restante em até 60 dias (second_due_date = data que a cliente quer para o restante; sem ela, um mês depois). MONTHLY: até 3 parcelas mensais sem juros, de pelo menos R$ 100, a primeira em até 7 dias e tudo em até 90 dias. Um acordo por cliente; acordo anterior não cumprido = só com o gerente. Busque o maior valor no menor prazo: FULL, depois TWO_PAYMENTS pela metade, só então entrada menor, depois MONTHLY. Não leia todas as opções: UMA contraproposta por vez.",
      behavior: "BLOCKING",
      parameters: { type: "OBJECT", properties: {
        order_ref: { type: "STRING", description: "Referência do pedido confirmado." },
        kind: { type: "STRING", enum: ["FULL", "TWO_PAYMENTS", "MONTHLY"] },
        first_due_date: { type: "STRING", description: "Primeira data escolhida pela cliente, YYYY-MM-DD; omita se ainda não sabe." },
        second_due_date: { type: "STRING", description: "Só TWO_PAYMENTS: a data do restante (YYYY-MM-DD), até 60 dias. Se ela quer pagar tudo numa data além de 30 dias, mande essa data aqui: sem first_due_date, a entrada fica um mês antes." },
        first_amount: { type: "NUMBER", description: "Entrada que a cliente disse que consegue. Omitir para começar pela metade (TWO_PAYMENTS) ou parcelas iguais (MONTHLY)." },
        monthly_amount: { type: "NUMBER", description: "MONTHLY: valor mensal que a cliente disse que cabe; o sistema calcula quantas parcelas (até 3). Omitir para o menor número de parcelas." }
      }, required: ["order_ref", "kind"] }
    },
    {
      name: "confirm_negotiation_offer",
      description: "Confirma uma proposta já calculada com datas exatas, somente depois de repetir valor, datas e pedir um SIM claro da cliente. No teste registra apenas o aceite simulado na memória da ligação, sem ERP/Pix. Para clientes reais retorna que falta formalização operacional, nunca afirma acordo registrado. Não use se cliente contestou o saldo.",
      behavior: "BLOCKING",
      parameters: { type: "OBJECT", properties: {}, required: [] }
    },
    {
      name: "prepare_payment_promise",
      description: "Prepara, mas NÃO registra, uma promessa para um pedido aberto. Só use depois que a cliente disser quanto e para qual data quer pagar. O sistema pode gerar uma cobrança Pix real. Depois de apresentar valor, data e geração do Pix, pergunte se ela autoriza; só então use confirm_payment_promise.",
      behavior: "NON_BLOCKING",
      parameters: { type: "OBJECT", properties: {
        order_ref: { type: "STRING", description: "Referência temporária do pedido." },
        amount: { type: "NUMBER", description: "Valor exato que a cliente concordou em pagar." },
        due_date: { type: "STRING", description: "Data prometida no formato YYYY-MM-DD." }
      }, required: ["order_ref", "amount", "due_date"] }
    },
    {
      name: "confirm_payment_promise",
      description: "Executa a promessa e gera o Pix. Só chame DEPOIS de perguntar claramente à cliente se autoriza registrar o valor e a data e gerar o Pix, e receber um SIM explícito. O servidor também valida a última fala da cliente.",
      behavior: "BLOCKING",
      parameters: { type: "OBJECT", properties: {}, required: [] }
    },
    {
      name: "prepare_human_escalation",
      description: "Prepara encaminhamento ao gerente, sem enviar ainda. Use para divergências, solicitação humana, exceção comercial após tentar uma contraproposta concreta ou formalização operacional de proposta aceita que o ERP ainda não registra. Diferencie EXCEÇÃO PARA AVALIAÇÃO de CONDIÇÃO NEGOCIADA PENDENTE DE FORMALIZAÇÃO. Registre os valores, datas e proposta real, sem afirmar aprovação ou retorno já agendado. Pergunte se autoriza encaminhar.",
      behavior: "NON_BLOCKING",
      parameters: { type: "OBJECT", properties: {
        order_ref: { type: "STRING", description: "Referência do pedido relacionado, se houver." },
        reason: { type: "STRING", description: "Motivo curto: pagamento não localizado, não reconhece compra, divergência, pedido em investigação, renegociação ou atendimento humano." },
        summary: { type: "STRING", description: "Resumo factual e curto do que a cliente relatou, sem inventar." },
        proposal_total_amount: { type: "NUMBER", description: "Valor total que a cliente propõe pagar, se informou." },
        proposal_entry_amount: { type: "NUMBER", description: "Valor de entrada que a cliente consegue pagar, se informou." },
        proposal_installment_amount: { type: "NUMBER", description: "Valor por parcela proposto pela cliente, por exemplo 200. Não significa aprovação." },
        proposal_installments_count: { type: "NUMBER", description: "Quantidade de parcelas proposta pela cliente, se informou." },
        proposal_frequency: { type: "STRING", description: "Frequência proposta: semanal, quinzenal, mensal ou outra." },
        proposal_first_payment_date: { type: "STRING", description: "Data do primeiro pagamento proposta pela cliente, se informou." },
        proposal_final_payment_date: { type: "STRING", description: "Data em que a cliente acredita que consegue quitar tudo, se informou." },
        proposal_payment_method: { type: "STRING", description: "Forma de pagamento que a cliente prefere, se informou." }
      }, required: ["reason", "summary"] }
    },
    {
      name: "confirm_human_escalation",
      description: "Envia o encaminhamento interno preparado. Só chame depois de perguntar se a cliente autoriza e receber SIM explícito. O servidor valida a última fala.",
      behavior: "BLOCKING",
      parameters: { type: "OBJECT", properties: {}, required: [] }
    },
    {
      name: "end_call",
      description: "Encerra a ligação depois que você já se despediu. Registra o resultado no log do serviço. Use sempre no fim da conversa, inclusive quando quem atendeu não é o cliente ou é número errado.",
      behavior: "BLOCKING",
      parameters: { type: "OBJECT", properties: {
        outcome: { type: "STRING", enum: CALL_OUTCOMES, description: "Resultado da ligação." },
        callback_time: { type: "STRING", description: "Quando o cliente pediu retorno, nas palavras dele (só se outcome = callback)." },
        note: { type: "STRING", description: "Resumo curto e factual, sem CPF nem valores." }
      }, required: ["outcome"] }
    }
  ];
}

// Modo de teste: cliente simulada, nenhuma consulta nem gravação no BagTop.
async function accountFor(customer, callState) {
  if (callState.test) {
    const today = todayLocal();
    return buildAccountSummary({ customer, today, ...scenarioRaw(callState.test.scenario, today) });
  }
  return loadCustomerAccount(customer);
}
// Uma única consulta por chamada e cadastro, inclusive se o modelo chamar
// novamente antes da primeira terminar ou se a consulta falhar.
async function checkedAccount(customer, callState) {
  if (callState.preloadedAccount && callState.preloadedAccountCustomerId === customer.id
      && Date.now() <= Number(callState.preloadedAccountExpiresAt || 0)
      && callState.preloadedAccount?.data_status?.orders === "ok") {
    callState.accountSummary = callState.preloadedAccount;
    return callState.accountSummary;
  }
  // Se a preparação falhou ou expirou, faça uma consulta excepcional em vez de usar dados incompletos.
  if (callState.accountLookup?.customer !== customer) {
    callState.accountLookup = {
      customer,
      pending: Promise.resolve().then(() => accountFor(customer, callState)).catch(() => null)
    };
  }
  const summary = await callState.accountLookup.pending;
  if (callState.verifiedCustomer !== customer) return null;
  callState.accountSummary = summary?.data_status.orders === "ok" ? summary : null;
  return callState.accountSummary;
}
function promisesOn(callState) {
  return callState.test ? Boolean(callState.test.promisesEnabled) : process.env.PROMISES_ENABLED === "true";
}
// Prévia e execução no sistema. No teste, devolve sucesso simulado e não chama o BagTop.
async function systemPreview(callState, args) {
  if (callState.test) return { ok: true, codigo_de_confirmacao: "TESTE" };
  return unwrapApi(await callMcpTool("sistema_api_previa", args));
}
async function systemExecute(callState, args) {
  if (callState.test) { console.log("[TESTE] Nada gravado no BagTop:", args.caminho); return { executado: true, resposta: { result: {} } }; }
  return callMcpTool("sistema_api_alterar", args);
}

function paymentInvestigationNext(state) {
  const unknown = new Set(state.unknownFields || []);
  if (state.registeredPayments?.length && !state.registeredPaymentRelation && !unknown.has("pagamento_registrado")) {
    const list = state.registeredPayments.map(p => formatMoney(p.amount) + " por " + (p.form || "forma não identificada") + (p.date ? " em " + String(p.date).slice(0, 10) : "")).join("; ");
    return { field: "registered_payment_relation", question: "Encontrei no sistema " + list + ". Você está falando desse pagamento ou fez outro além dele?" };
  }
  if (!state.claimScope && !unknown.has("escopo")) {
    return { field: "claim_scope", question: "Só pra eu entender direitinho: você está dizendo que quitou o valor todo ou que fez um pagamento parcial?" };
  }
  if (!state.paymentMethod && !unknown.has("forma")) {
    return { field: "payment_method", question: "Você lembra se pagou por Pix, em dinheiro para a vendedora, ou dividiu entre os dois?" };
  }
  if (state.paymentMethod === "AMBOS") {
    const hasPix = Number.isFinite(state.pixAmount) && state.pixAmount > 0;
    const hasCash = Number.isFinite(state.cashAmount) && state.cashAmount > 0;
    if ((!hasPix || !hasCash) && !unknown.has("divisao")) {
      return { field: "split_amounts", question: "Você lembra mais ou menos quanto foi no Pix e quanto entregou em dinheiro?" };
    }
  } else if (!(Number.isFinite(state.paymentAmount) && state.paymentAmount > 0) && !unknown.has("valor")) {
    return { field: "payment_amount", question: "Lembra mais ou menos quanto pagou?" };
  }
  if (!state.paymentDate && !unknown.has("data")) {
    return { field: "payment_date", question: "E em que dia, ou mais ou menos em que semana, você fez esse pagamento?" };
  }
  if (!state.paymentRecipient && !unknown.has("recebedor")) {
    const q = state.paymentMethod === "PIX"
      ? "Você lembra qual nome apareceu como recebedor do Pix?"
      : state.paymentMethod === "DINHEIRO"
        ? "Para qual vendedor você entregou o dinheiro?"
        : "No Pix, qual nome apareceu como recebedor? E a parte em dinheiro, para qual vendedor você entregou?";
    return { field: "payment_recipient", question: q };
  }
  if (!state.proofStatus && !unknown.has("comprovante")) {
    return { field: "proof_status", question: "Você tem o comprovante do Pix ou algum recibo? Se tiver, consegue encaminhar pelo WhatsApp oficial do Grupo Top?" };
  }
  return null;
}
function paymentInvestigationStatus(state) {
  if (state.clientRefused) return "CUSTOMER_DECLINED";
  return paymentInvestigationNext(state) ? "COLLECTING" : "READY";
}

export async function executeVoiceFunction(name, args, callState, services = {}) {
  if (name !== "update_payment_investigation" && !callState.test && callState.mcpConnected !== true && !(await mcpConnected())) {
    if (name === "get_customer_account" || name === "confirm_called_person") return { ok: false, ...accountUnavailable() };
    return { ok: false, code: "MCP_NOT_CONNECTED", message: "O acesso ao sistema ainda não foi autorizado. Não consulte nem revele valores; ofereça encaminhamento humano." };
  }
  switch (name) {
    case "find_customer_for_this_call": {
      // Ligação de saída: o cliente já foi escolhido antes de discar. Não procure de novo.
      if (callState.target) {
        callState.candidates = [callState.target];
        return { ok: true, found: true, outbound_target: true, matches: [{ candidate_ref: callState.target.ref, name: callState.target.name, units: callState.target.units.map(u => u.name) }], message: "Cliente desta ligação já definido. Pergunte se está falando com ela e, se confirmar, use confirm_called_person. Não peça CPF." };
      }
      if (callState.test) {
        const c = scenarioCustomer(callState.test.scenario);
        callState.candidates = [c];
        callState.verifiedCustomer = null;
        callState.accountSummary = null;
        return { ok: true, found: true, matches: [{ candidate_ref: c.ref, name: c.name, units: c.units.map(u => u.name) }] };
      }
      const found = await findCustomersByPhone(callState.meta?.phone);
      if (found.code === "NO_CALLER_NUMBER") return { ok: false, code: "NO_CALLER_NUMBER", message: "Não consegui identificar o número de origem. Peça nome e encaminhe para atendimento humano; não procure por aproximação." };
      if (found.code === "NO_UNIT_SCOPE") return { ok: false, code: "NO_UNIT_SCOPE", message: "Nenhuma unidade autorizada para consulta." };
      callState.candidates = found.candidates;
      callState.verifiedCustomer = null;
      callState.accountSummary = null;
      if (!callState.candidates.length) return { ok: true, found: false, matches: [], message: "Nenhum cadastro correspondente ao telefone nas unidades autorizadas. Não tente adivinhar. Encaminhe para humano." };
      return { ok: true, found: true, matches: callState.candidates.map(c => ({ candidate_ref: c.ref, name: c.name, units: c.units.map(u => u.name) })) };
    }
    case "confirm_called_person": {
      const target = callState.target;
      if (!target) return { ok: false, message: "Só vale para ligação feita pelo Grupo Top. Na ligação recebida use verify_customer_identity." };
      if (callState.verifiedCustomer) {
        const account = await checkedAccount(callState.verifiedCustomer, callState);
        if (!account) return { ok: false, verified: true, ...accountUnavailable() };
        return { ok: true, verified: true, code: "IDENTITY_ALREADY_VERIFIED", message: "Identidade já confirmada. Não reinicie a apresentação nem consulte novamente." };
      }
      // Julga apenas fala da pessoa, nunca a confirmação alegada pelo modelo ou um eco.
      const calledFirstName = String(target.name || "").trim().split(/\s+/)[0] || "";
      if (callState.userTurnEcho || !identityAffirmative(callState.lastUserUtterance, calledFirstName)) {
        const turn = callState.userTurn ?? callState.lastUserUtteranceAt ?? 0;
        const reply = norm(callState.lastUserUtterance);
        if (!callState.userTurnEcho && /^(?:nao\b|ela nao\b|ele nao\b|numero errado\b|engano\b)/.test(reply)) {
          callState.identityClarification = null;
          return { ok: false, verified: false, code: "IDENTITY_REQUIRED", message: "A pessoa negou a identidade. Siga o caminho de terceiro, sem mencionar o motivo, pedido ou valores." };
        }
        const pending = callState.identityClarification;
        if (!pending) {
          callState.identityClarification = { turn };
          const ask = calledFirstName ? "Desculpa, é a " + calledFirstName.charAt(0).toUpperCase() + calledFirstName.slice(1).toLowerCase() + " mesmo?" : "Desculpa, é você mesma?";
          return { ok: false, verified: false, code: "IDENTITY_CLARIFY_ONCE", message: "A resposta não deixou claro quem está falando. Pergunte uma única vez, com naturalidade: '" + ask + "' Aguarde uma resposta nova. Não consulte a conta." };
        }
        if (pending.turn === turn || callState.userTurnEcho) {
          return { ok: false, verified: false, code: "IDENTITY_WAIT_FOR_REPLY", message: "Aguarde a resposta da pessoa em silêncio. Não repita a pergunta nem consulte o sistema." };
        }
        return { ok: false, verified: false, code: "IDENTITY_UNCONFIRMED", finish_call: "identity_not_confirmed", message: "Não confirme nem tente novamente. Agradeça em uma frase e encerre, sem mencionar o motivo." };
      }
      callState.calledPersonConfirmed = true;
      if (outboundConfirmationNeedsCpf(target)) {
        return { ok: true, verified: false, needs_secure_check: true, message: "Este telefone aparece em mais de um cadastro. Apresente-se, diga o motivo de forma geral e, antes de qualquer valor, peça os três últimos números do CPF para confirmar (verify_customer_identity)." };
      }
      callState.verifiedCustomer = { id: target.id, name: target.name, units: target.units };
      callState.verifiedHow = "confirmed_by_name";
      // Já devolve a conta para evitar uma segunda consulta (e mais uma pausa) na conversa.
      callState.identityClarification = null;
      const account = await checkedAccount(callState.verifiedCustomer, callState);
      if (!account) return { ok: false, verified: true, ...accountUnavailable() };
      const menu = negotiationMenu(callState);
      return { ok: true, verified: true, account, ...(menu ? { negotiation_menu: menu } : {}), message: "Identidade confirmada. Diga o motivo de forma natural, com base na conta abaixo. Não leia a lista: fale do que importa. As condições já calculadas estão em negotiation_menu: use-as para explicar e oferecer sem calcular de novo; só chame prepare_negotiation_offer quando a cliente escolher uma condição ou disser uma data." };
    }
    case "get_allowed_payment_options": {
      return { ok: true, ...allowedPaymentOptions(process.env, { test: Boolean(callState.test) }), message: "Distinga oferta comercial de registro financeiro. Calcule com prepare_negotiation_offer." };
    }
    case "verify_customer_identity": {
      if ((callState.identityFailures || 0) >= 2) return { ok: true, verified: false, locked: true, message: "Duas tentativas sem confirmar. Não tente de novo nesta ligação. Não revele nada; diga que a equipe da unidade vai entrar em contato e encerre." };
      const outbound = !!callState.target;
      const c = outbound ? callState.target : (callState.candidates || []).find(x => x.ref === String(args.candidate_ref || ""));
      if (!c) return { ok: false, verified: false, message: "Referência de cliente inválida. Repita a identificação ou encaminhe para humano." };
      // Na saída a pessoa já confirmou o nome ao atender ("Estou falando com Maria?"); o CPF é a prova.
      const nameOk = outbound || norm(c.name) === norm(args.full_name);
      const last3 = digits(args.cpf_last3).slice(-3);
      const cpfOk = c.cpf.length >= 3 && last3.length === 3 && c.cpf.slice(-3) === last3;
      if (!nameOk || !cpfOk) {
        callState.identityFailures = (callState.identityFailures || 0) + 1;
        return { ok: true, verified: false, attempts: callState.identityFailures, message: callState.identityFailures >= 2
          ? "Identidade não confirmada pela segunda vez. Não revele nada; diga que a equipe da unidade vai entrar em contato e encerre com end_call (identity_not_confirmed)."
          : "Identidade não confirmada. Não informe dívida, saldo, pedidos ou promessas. Peça para a pessoa repetir os três últimos números do CPF com calma." };
      }
      callState.verifiedCustomer = { id: c.id, name: c.name, units: c.units };
      callState.verifiedHow = "cpf";
      callState.identityFailures = 0;
      return { ok: true, verified: true, customer_name: c.name, units: c.units.map(u => u.name), message: "Identidade confirmada. Agora consulte get_customer_account e explique o que está em aberto." };
    }
    case "get_customer_account": {
      const customer = callState.verifiedCustomer;
      if (!customer) return { ok: false, verified: false, code: "IDENTITY_REQUIRED", message: "Não consulte a conta sem verified:true. Aguarde a confirmação da pessoa." };
      const summary = await checkedAccount(customer, callState);
      if (!summary) return { ok: false, verified: true, ...accountUnavailable() };
      return { ok: true, verified: true, ...summary };
    }
    case "get_order_detail": {
      if (!callState.verifiedCustomer || !callState.accountSummary) return { ok: false, message: "Confirme a identidade e consulte a conta primeiro." };
      const order = callState.accountSummary.orders.find(o => o.ref === String(args.order_ref || ""));
      if (!order) return { ok: false, message: "Pedido não encontrado na conta consultada." };
      if (callState.test) return { order_code: order.code, unit: order.unit, plaza: order.plaza, balance: order.balance, items: scenarioOrderItems(order) };
      const id = order.id;
      const sql = `
        SELECT pr.id::text AS produtoid, COALESCE(pr.titulo,'') AS produto,
               pr.referencia, pp.quantidadeentregue, pp.quantidadevendida,
               COALESCE(pp.valorunitario::numeric,0) AS valorunitario,
               COALESCE(pp.valorentregue::numeric,0) AS valorentregue,
               COALESCE(pp.valorvendido::numeric,0) AS valorvendido
        FROM produtopedido pp
        JOIN sku sk ON sk.id = pp.skuid
        JOIN produto pr ON pr.id = sk.produtoid
        WHERE pp.pedidoid = ${sqlQ(id)}
        LIMIT 100
      `;
      const rows = await sqlRows(sql, 100);
      return { order_code: order.code, unit: order.unit, plaza: order.plaza, balance: order.balance, items: rows };
    }
    case "update_payment_investigation": {
      if (!callState.verifiedCustomer || !callState.accountSummary) return { ok: false, code: "IDENTITY_REQUIRED", message: "Confirme a identidade e carregue a conta antes de investigar um pagamento." };
      const order = callState.accountSummary.orders.find(o => o.ref === String(args.order_ref || ""));
      if (!order) return { ok: false, message: "Pedido não encontrado na conta confirmada. Não investigue nem encaminhe outro pedido por aproximação." };
      const evidenceAt = Number(callState.lastUserUtteranceAt || 0);
      const evidenceTurn = Number.isInteger(callState.lastValidUserTurn) ? callState.lastValidUserTurn : null;
      // Transcription and model generation have independent ordering. Keep
      // the last accepted non-echo customer evidence, even during model speech.
      if (callState.userTurnEcho || !String(callState.lastUserUtterance || "").trim()
          || !Number.isFinite(evidenceAt) || evidenceAt <= 0 || Date.now() - evidenceAt > 45000) {
        return { ok: false, code: "CUSTOMER_ANSWER_REQUIRED", message: "Aguarde uma resposta real da cliente antes de registrar qualquer informação." };
      }
      callState.paymentInvestigations = callState.paymentInvestigations || {};
      const state = callState.paymentInvestigations[order.ref] || {
        orderRef: order.ref, orderCode: order.code, startedAt: Date.now(),
        registeredPayments: callState.accountSummary.data_status?.payments === "ok"
          ? (callState.accountSummary.recent_payments || []).filter(p => p.order_code === order.code)
          : [],
        paymentsStatus: callState.accountSummary.data_status?.payments || "unknown",
        registeredPaymentRelation: null, claimScope: null, paymentMethod: null,
        paymentAmount: null, pixAmount: null, cashAmount: null, paymentDate: null,
        paymentRecipient: null, proofStatus: null, unknownFields: [],
        evidence: [], clientRefused: false, lastCapturedAt: 0, lastCapturedTurn: null
      };
      if (evidenceAt <= Number(state.lastCapturedAt || 0)
          || (evidenceTurn !== null && state.lastCapturedTurn === evidenceTurn)) {
        const next = paymentInvestigationNext(state);
        return { ok: false, code: "NO_NEW_CUSTOMER_ANSWER", status: state.status, next_question: next?.question || null, message: "Ainda não houve uma nova resposta da cliente desde a última pergunta. Não repita a ferramenta nem avance; aguarde a cliente." };
      }
      const unknown = new Set(state.unknownFields || []);
      for (const field of Array.isArray(args.unknown_fields) ? args.unknown_fields : []) unknown.add(String(field));
      if (args.registered_payment_relation) state.registeredPaymentRelation = String(args.registered_payment_relation).toUpperCase();
      if (args.claim_scope) state.claimScope = String(args.claim_scope).toUpperCase();
      if (args.payment_method) state.paymentMethod = String(args.payment_method).toUpperCase();
      if (Number.isFinite(Number(args.payment_amount)) && Number(args.payment_amount) > 0) state.paymentAmount = Number(args.payment_amount);
      if (Number.isFinite(Number(args.pix_amount)) && Number(args.pix_amount) > 0) state.pixAmount = Number(args.pix_amount);
      if (Number.isFinite(Number(args.cash_amount)) && Number(args.cash_amount) > 0) state.cashAmount = Number(args.cash_amount);
      if (args.payment_date) state.paymentDate = String(args.payment_date).replace(/[\r\n]+/g, " ").slice(0, 80);
      if (args.payment_recipient) state.paymentRecipient = String(args.payment_recipient).replace(/[\r\n]+/g, " ").slice(0, 120);
      if (args.proof_status) state.proofStatus = String(args.proof_status).toUpperCase();
      if (args.details) state.details = String(args.details).replace(/[\r\n]+/g, " ").slice(0, 300);
      if (args.client_refused === true) {
        state.clientRefused = true;
        for (const field of ["pagamento_registrado", "escopo", "forma", "valor", "divisao", "data", "recebedor", "comprovante"]) unknown.add(field);
      }
      state.unknownFields = [...unknown];
      if (state.paymentMethod === "AMBOS" && state.pixAmount && state.cashAmount && !state.paymentAmount) state.paymentAmount = Number((state.pixAmount + state.cashAmount).toFixed(2));
      state.lastCapturedAt = evidenceAt;
      state.lastCapturedTurn = evidenceTurn;
      const quote = String(callState.lastUserUtterance || "").slice(0, 300);
      if (quote && state.evidence[state.evidence.length - 1]?.quote !== quote) {
        state.evidence.push({ quote, at: new Date(state.lastCapturedAt).toISOString() });
        state.evidence = state.evidence.slice(-8);
      }
      state.status = paymentInvestigationStatus(state);
      state.nextQuestion = paymentInvestigationNext(state)?.question || null;
      callState.paymentInvestigations[order.ref] = state;
      callState.paymentInvestigation = state;
      callState.paymentClaimDetected = true;
      const registered = state.registeredPayments.map(p => ({ amount: formatMoney(p.amount), form: p.form, date: p.date }));
      return {
        ok: true, order_code: order.code, status: state.status,
        ready_for_review: state.status !== "COLLECTING",
        registered_payments_status: state.paymentsStatus,
        registered_payments: registered,
        missing_fields: state.nextQuestion ? [paymentInvestigationNext(state).field] : [],
        next_question: state.nextQuestion,
        payment_investigation: {
          claim_scope: state.claimScope, payment_method: state.paymentMethod,
          payment_amount: state.paymentAmount, pix_amount: state.pixAmount,
          cash_amount: state.cashAmount, payment_date: state.paymentDate,
          payment_recipient: state.paymentRecipient, proof_status: state.proofStatus,
          customer_refused: state.clientRefused
        },
        message: state.status === "READY"
          ? "A investigação inicial está completa. Explique o que foi relatado, não conclua que o pagamento ocorreu sem comprovante/conciliação e, se a divergência continuar, prepare o encaminhamento ao gerente com todos os dados."
          : state.status === "CUSTOMER_DECLINED"
            ? "A cliente recusou informar mais detalhes. Não pressione. Registre o que foi informado e, se ela autorizar, encaminhe para análise humana indicando claramente os campos não informados."
            : "Continue a investigação com UMA pergunta por vez. Faça agora a pergunta indicada em next_question. Não encaminhe ao gerente ainda e não peça novo pagamento."
      };
    }
    case "prepare_negotiation_offer": {
      callState.negotiationQuote = null;
      if (!callState.verifiedCustomer || !callState.accountSummary) return { ok: false, code: "IDENTITY_REQUIRED", message: "Confirme a identidade e a conta." };
      const account = callState.accountSummary;
      if (account.data_status?.orders !== "ok") return { ok: false, code: "ACCOUNT_DATA_UNAVAILABLE", message: "Não negocie sem saldo confirmado." };
      const order = account.orders.find(o => o.ref === String(args.order_ref || ""));
      const offer = buildNegotiationOffer({
        order, today: todayLocal(), kind: args.kind, firstDueDate: args.first_due_date, secondDueDate: args.second_due_date,
        firstAmount: args.first_amount, monthlyAmount: args.monthly_amount,
        options: allowedPaymentOptions(process.env, { test: Boolean(callState.test) }),
        promisesStatus: account.data_status?.promises, existingPromises: account.promises,
        disputed: Boolean(callState.paymentClaimDetected || callState.paymentInvestigations?.[order?.ref]),
        acceptedOrderId: callState.negotiationAccepted ? (account.orders.find(o => o.ref === callState.negotiationAccepted.quote?.orderRef)?.id || null) : null
      });
      if (!offer.ok) return offer;
      callState.negotiationQuote = { ...offer, orderRef: order.ref, createdAt: Date.now(),
        evidenceTurn: callState.lastValidUserTurn ?? null };
      return { ...offer, order_code: order.code, message: offer.dates_confirmed
        ? "Apresente a condição concreta, com os valores e datas calculados. Pergunte se fica viável; não diga que registrou. Se houver aceite claro, use confirm_negotiation_offer."
        : "Use apenas os valores como contraproposta. A primeira data ainda não foi escolhida; pergunte o dia mais próximo que fica viável para a primeira parte e recalcule antes de confirmar." };
    }
    case "confirm_negotiation_offer": {
      const q = callState.negotiationQuote;
      if (!callState.verifiedCustomer || callState.paymentClaimDetected || !q || !q.dates_confirmed || Date.now() - q.createdAt > 300000) {
        return { ok: false, code: "NO_VALID_OFFER", message: "Não há proposta com datas válidas para confirmar. Não afirme acordo." };
      }
      if (callState.userTurnEcho || Number(callState.lastUserUtteranceAt || 0) <= q.createdAt ||
          (q.evidenceTurn !== null && Number.isInteger(callState.lastValidUserTurn) && callState.lastValidUserTurn <= q.evidenceTurn) ||
          !affirmative(callState.lastUserUtterance)) {
        return { ok: false, code: "EXPLICIT_CONSENT_REQUIRED", message: "Ainda não há um sim explícito após apresentar a condição. Não confirme; ouça a cliente." };
      }
      if (callState.negotiationAccepted?.quote === q) {
        return { ok: true, already_confirmed: true, registered: false, message: "Aceite já reconhecido nesta conversa; não repita a confirmação." };
      }
      callState.negotiationAccepted = { quote: q, at: Date.now() };
      if (callState.test) {
        console.log("[TESTE] Aceite de proposta simulada:", JSON.stringify({ kind: q.kind, payments: q.payments }));
        return { ok: true, simulated: true, registered: false, payments: q.payments,
          message: "Aceite confirmado apenas na simulação. Termine naturalmente: 'Combinado, então ficou assim: ...'. Não diga que registrou no sistema, gerou Pix ou enviou mensagem. Não encaminhe ao gerente uma condição comum do teste." };
      }
      return { ok: true, registered: false, requires_formalization: true, payments: q.payments,
        message: "A cliente aceitou a proposta na conversa. Não há registro de acordo no ERP. Se for pagamento único e a promessa estiver habilitada, use o fluxo normal de promessa/Pix com confirmação. Caso contrário explique que falta formalizar e peça autorização para encaminhar à equipe para registro, não para renegociar uma condição dentro da política." };
    }
    case "prepare_payment_promise": {
      if (callState.paymentClaimDetected) return { ok: false, code: "PAYMENT_INVESTIGATION_REQUIRED", message: "Existe alegação de pagamento. Investigue antes de negociar ou registrar." };
      if (!callState.verifiedCustomer || !callState.accountSummary) return { ok: false, message: "Confirme a identidade e consulte a conta primeiro." };
      if (!promisesOn(callState)) return { ok: false, disabled: true, message: "O registro automático de promessa está desligado neste piloto. Não diga que registrou. Repita o valor e a data que a pessoa propôs e pergunte se pode passar ao gerente da unidade para registrar (prepare_human_escalation com reason \"promessa de pagamento\" e o valor e a data no resumo)." };
      const order = callState.accountSummary.orders.find(o => o.ref === String(args.order_ref || ""));
      const amount = Number(args.amount);
      const due = String(args.due_date || "");
      const check = validatePromise({ order, amount, dueDate: due, today: todayLocal(), existingPromises: callState.accountSummary.promises, promisesStatus: callState.accountSummary.data_status?.promises, options: allowedPaymentOptions(process.env) });
      if (!check.ok) return { ok: false, code: check.code, message: check.message };
      const unitSetting = callState.accountSummary.promise_delivery_by_unit.find(u => u.unit === order.unit);
      const body = {
        clienteid: callState.verifiedCustomer.id, pedidoid: order.id, unidadeid: order.unit_id,
        valor: Number(amount.toFixed(2)), dataprometida: due, gerarpix: true,
        observacao: "Promessa registrada em ligação de voz com assistente virtual do Grupo Top; cliente confirmou valor e data."
      };
      const p = await systemPreview(callState, {
        metodo: "POST", caminho: "/desk/promessa/criar", corpo: body,
        entendimento: "A cliente confirmou que pretende pagar o valor e a data informados. A assistente está preparando a prévia; ainda não executou a promessa.",
        confianca: 95, duvidas: []
      });
      if (!p?.ok || !p?.codigo_de_confirmacao) return { ok: false, preview: p, message: "O sistema não aprovou a prévia. Não prometa que foi registrado." };
      callState.pendingPromise = { body, code: p.codigo_de_confirmacao, orderRef: order.ref, amount, due, unit: order.unit, unitAutoWhatsApp: !!unitSetting?.automatic_whatsapp, createdAt: Date.now() };
      return {
        ok: true, prepared_only: true, order_code: order.code, amount: formatMoney(amount), due_date: due,
        pix_will_be_generated: true, automatic_whatsapp_confirmation: !!unitSetting?.automatic_whatsapp,
        message_to_customer: "A promessa ainda NÃO foi registrada. Leia o valor e a data e pergunte: 'Posso registrar essa promessa e gerar o Pix para você?'"
      };
    }
    case "confirm_payment_promise": {
      const pending = callState.pendingPromise;
      if (!pending || Date.now() - pending.createdAt > 5 * 60 * 1000) return { ok: false, message: "Não há prévia válida. Prepare novamente e peça confirmação." };
      if (callState.lastUserUtteranceAt < pending.createdAt || !affirmative(callState.lastUserUtterance)) {
        return { ok: false, message: "Não detectei um SIM explícito depois da pergunta de confirmação. Não executei nada. Pergunte novamente e aguarde a resposta." };
      }
      const altered = await systemExecute(callState, {
        metodo: "POST", caminho: "/desk/promessa/criar", corpo: pending.body, confirmacao: pending.code
      });
      if (altered?.executado !== true) return { ok: false, executed: altered?.executado ?? false, result: altered, message: "O sistema não confirmou a criação. Não diga que a promessa foi registrada." };
      const r = unwrapApi(altered.resposta || altered.result || altered);
      const pix = r?.result || r?.resposta?.result || r;
      callState.pendingPromise = null;
      callState.promiseExecuted = true;
      let messageSent = false;
      let delivery = pending.unitAutoWhatsApp ? "sistema_whatsapp" : "pending";
      const checkout = pix?.linkcheckout || pix?.checkoutUrl || pix?.url || "";
      const copy = pix?.copiaecola || pix?.copyPaste || "";
      if (!callState.test && !pending.unitAutoWhatsApp && (checkout || copy) && callState.meta?.phone && services.sendWhatsAppText) {
        const text = [
          "Grupo Top: conforme nossa ligação, sua promessa foi registrada.",
          "Pedido: " + (callState.accountSummary?.orders.find(o => o.ref === pending.orderRef)?.code || ""),
          "Valor: " + formatMoney(pending.amount),
          "Data combinada: " + pending.due,
          checkout ? "Link para pagamento Pix: " + checkout : "",
          !checkout && copy ? "Pix copia e cola: " + copy : ""
        ].filter(Boolean).join("\n");
        try {
          await services.sendWhatsAppText(callState.meta.phone, text);
          messageSent = true; delivery = "astracalls_whatsapp";
        } catch (e) { delivery = "send_failed"; }
      }
      return {
        ok: true, executed: true, order_code: callState.accountSummary?.orders.find(o => o.ref === pending.orderRef)?.code,
        amount: formatMoney(pending.amount), due_date: pending.due, pix_generated: true,
        whatsapp_confirmation: pending.unitAutoWhatsApp ? "delegated_to_unit_configuration" : (messageSent ? "sent_by_astracalls" : delivery),
        message: pending.unitAutoWhatsApp
          ? "Promessa registrada. A confirmação segue a configuração de WhatsApp da unidade; não afirme que a mensagem chegou."
          : (messageSent ? "Promessa registrada e instruções Pix enviadas pelo WhatsApp conectado." : "Promessa registrada, mas a entrega do Pix por WhatsApp não foi confirmada. Encaminhe para um atendente enviar as instruções.")
      };
    }
    case "prepare_human_escalation": {
      const customer = callState.verifiedCustomer;
      if (!customer) return { ok: false, message: "Confirme a identidade antes de encaminhar dados do cadastro." };
      const order = args.order_ref ? callState.accountSummary?.orders.find(o => o.ref === args.order_ref) : null;
      if (callState.paymentClaimDetected) {
        const investigation = order ? callState.paymentInvestigations?.[order.ref] : null;
        if (!investigation || !["READY", "CUSTOMER_DECLINED"].includes(investigation.status)) {
          const next = investigation?.nextQuestion || "Comece chamando update_payment_investigation para este pedido. Ela vai comparar os pagamentos já registrados e devolver a próxima pergunta.";
          return { ok: false, code: "PAYMENT_INVESTIGATION_REQUIRED", next_question: next, message: "A cliente afirmou que já pagou. É obrigatório investigar antes de encaminhar. NÃO prepare o envio ao gerente ainda. Chame update_payment_investigation e siga uma pergunta por vez." };
        }
      }
      const paymentInvestigation = order ? callState.paymentInvestigations?.[order.ref] : null;
      const unitId = order?.unit_id || customer.units?.[0]?.id;
      if (!unitId) return { ok: false, message: "Não consegui identificar a unidade responsável. Encaminhe manualmente." };
      const managerResult = callState.test ? { result: [{ id: "dddddddd-0000-4000-8000-000000000001" }] } : await callMcpTool("sistema_api_consultar", {
        caminho: "/desk/gerencia/listar", metodo: "POST", corpo: { clienteid: customer.id, unidadeid: unitId }
      });
      const managers = asArray(unwrapApi(managerResult)?.result);
      const ids = managers.map(x => x.id).filter(id => UUID_RE.test(String(id || "")));
      if (!ids.length) return { ok: false, message: "Não encontrei gerente autorizado para esta cliente/unidade. Encaminhe manualmente." };
      const cleanProposalText = (value, max = 80) => String(value ?? "").replace(/[\r\n]+/g, " ").trim().slice(0, max);
      const proposalLines = [];
      const proposalMoney = (label, value) => {
        const n = Number(value);
        if (value !== undefined && value !== null && Number.isFinite(n) && n > 0) {
          proposalLines.push(label + ": " + new Intl.NumberFormat("pt-BR", { style: "currency", currency: "BRL" }).format(n));
        }
      };
      proposalMoney("Valor total proposto", args.proposal_total_amount);
      proposalMoney("Entrada proposta", args.proposal_entry_amount);
      proposalMoney("Valor por parcela proposto (não aprovado)", args.proposal_installment_amount);
      const installmentCount = Number(args.proposal_installments_count);
      if (Number.isInteger(installmentCount) && installmentCount > 0 && installmentCount <= 120) proposalLines.push("Quantidade de parcelas proposta: " + installmentCount);
      if (args.proposal_frequency) proposalLines.push("Frequência proposta: " + cleanProposalText(args.proposal_frequency, 40));
      if (args.proposal_first_payment_date) proposalLines.push("Primeiro pagamento proposto: " + cleanProposalText(args.proposal_first_payment_date, 30));
      if (args.proposal_final_payment_date) proposalLines.push("Quitação total pretendida: " + cleanProposalText(args.proposal_final_payment_date, 30));
      if (args.proposal_payment_method) proposalLines.push("Forma de pagamento preferida: " + cleanProposalText(args.proposal_payment_method, 40));
      const paymentLines = [];
      if (paymentInvestigation) {
        const pi = paymentInvestigation;
        paymentLines.push("INVESTIGAÇÃO DE PAGAMENTO — relato da cliente, ainda não é comprovação:");
        paymentLines.push("Situação da alegação: " + (pi.status === "CUSTOMER_DECLINED" ? "cliente recusou informar os demais detalhes" : "dados iniciais coletados; requer conciliação"));
        if (pi.registeredPayments?.length) paymentLines.push("Pagamentos já registrados no pedido: " + pi.registeredPayments.map(p => formatMoney(p.amount) + " / " + (p.form || "forma não identificada") + (p.date ? " / " + String(p.date).slice(0, 10) : "")).join("; "));
        else if (pi.paymentsStatus !== "ok") paymentLines.push("Consulta de pagamentos: indisponível/incompleta; não foi possível confirmar a lista.");
        if (pi.registeredPaymentRelation) paymentLines.push("Relação com pagamento já registrado: " + pi.registeredPaymentRelation);
        if (pi.claimScope) paymentLines.push("A cliente afirma: " + pi.claimScope);
        if (pi.paymentMethod) paymentLines.push("Forma informada: " + pi.paymentMethod);
        if (pi.paymentAmount) paymentLines.push("Valor total informado: " + formatMoney(pi.paymentAmount));
        if (pi.pixAmount) paymentLines.push("Valor Pix informado: " + formatMoney(pi.pixAmount));
        if (pi.cashAmount) paymentLines.push("Valor em dinheiro informado: " + formatMoney(pi.cashAmount));
        if (pi.paymentDate) paymentLines.push("Data/período informado: " + pi.paymentDate);
        if (pi.paymentRecipient) paymentLines.push("Recebedor informado: " + cleanProposalText(pi.paymentRecipient, 120));
        if (pi.proofStatus) paymentLines.push("Comprovante/recibo: " + pi.proofStatus);
        if (pi.details) paymentLines.push("Detalhes adicionais: " + cleanProposalText(pi.details, 300));
        if (pi.unknownFields?.length) paymentLines.push("Informações não lembradas/não informadas: " + pi.unknownFields.join(", "));
        if (pi.evidence?.length) paymentLines.push("Falas relevantes da cliente: " + pi.evidence.map(e => cleanProposalText(e.quote, 180)).join(" | ").slice(0, 700));
      }
      const accepted = callState.negotiationAccepted?.quote;
      const formalization = Boolean(accepted && order && accepted.orderRef === order.ref && !callState.paymentClaimDetected);
      const message = [
        "ATENDIMENTO POR VOZ - Grupo Top",
        "Cliente: " + customer.name,
        order ? "Pedido: " + order.code + " | Unidade: " + order.unit + " | Praça: " + order.plaza : "Unidade: " + (customer.units?.find(u => u.id === unitId)?.name || ""),
        "Motivo: " + String(args.reason || "").slice(0, 150),
        "Relato da cliente: " + String(args.summary || "").slice(0, 650),
        formalization ? "CONDIÇÃO ACEITA NA CONVERSA — PENDENTE DE FORMALIZAÇÃO NO ERP:" : (proposalLines.length ? "PROPOSTA DA CLIENTE — NÃO APROVADA; requer avaliação humana:" : ""),
        ...(formalization ? accepted.payments.map(p => formatMoney(p.amount) + " em " + p.due_date) : proposalLines),
        ...paymentLines,
        paymentInvestigation ? "Solicitação: conferir os pagamentos e evidências antes de retomar a cobrança. Não considerar quitação sem conciliação." : "Solicitação: avaliar ou formalizar a condição conforme descrito e retornar à cliente com a decisão e instruções de pagamento; não afirmar registro até confirmação."
      ].filter(Boolean).join("\n");
      const body = { clienteid: customer.id, unidadeid: unitId, funcionarioids: ids, mensagem: message, abrirchat: true, mostrarchatexterno: false, prioridade: "NORMAL" };
      const p = await systemPreview(callState, {
        metodo: "POST", caminho: "/desk/gerencia/enviar", corpo: body,
        entendimento: "Preparar encaminhamento interno para gerente avaliar o relato e, se houver, a proposta de pagamento da cliente; a proposta ainda não está aprovada e nada deve ser registrado como acordo.",
        confianca: 95, duvidas: []
      });
      if (!p?.ok || !p?.codigo_de_confirmacao) return { ok: false, preview: p, message: "Não foi possível preparar o encaminhamento." };
      callState.pendingEscalation = { body, code: p.codigo_de_confirmacao, createdAt: Date.now() };
      return { ok: true, prepared_only: true, manager_count: ids.length, reason: args.reason, message: "Encaminhamento preparado, mas ainda não enviado. Pergunte à cliente se autoriza encaminhar ao gerente." };
    }
    case "confirm_human_escalation": {
      const pending = callState.pendingEscalation;
      if (!pending || Date.now() - pending.createdAt > 5 * 60 * 1000) return { ok: false, message: "Não há encaminhamento válido. Prepare novamente." };
      if (callState.lastUserUtteranceAt < pending.createdAt || !affirmative(callState.lastUserUtterance)) return { ok: false, message: "Não detectei SIM explícito após a pergunta de autorização. Nenhum encaminhamento foi enviado." };
      const altered = await systemExecute(callState, {
        metodo: "POST", caminho: "/desk/gerencia/enviar", corpo: pending.body, confirmacao: pending.code
      });
      callState.pendingEscalation = null;
      if (altered?.executado === true) callState.escalationSent = true;
      return altered?.executado === true
        ? { ok: true, forwarded: true, message: "Encaminhamento interno confirmado pelo sistema." }
        : { ok: false, forwarded: false, result: altered, message: "O sistema não confirmou o encaminhamento." };
    }
    default:
      return { ok: false, message: "Ferramenta não reconhecida." };
  }
}
