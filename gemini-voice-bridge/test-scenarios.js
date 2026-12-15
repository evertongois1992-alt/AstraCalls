// Cenários simulados para o dono testar o atendimento fazendo papel de cliente.
// Nada aqui é cliente real: nomes, CPFs, pedidos e valores são inventados.
// As linhas têm o mesmo formato das consultas reais e passam pelas mesmas regras.

const UNITS = {
  lingerie: { id: "aaaaaaaa-0000-4000-8000-000000000001", name: "Polo Teste Lingerie" },
  enxoval: { id: "aaaaaaaa-0000-4000-8000-000000000002", name: "Polo Teste Enxoval" },
  semijoias: { id: "aaaaaaaa-0000-4000-8000-000000000003", name: "Polo Teste Semijoias" }
};

function addDays(ymd, n) {
  const d = new Date(ymd + "T12:00:00Z");
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

let seq = 0;
function order(today, { unit, code, status, saldo, acertoEmDias, entregueHaDias, vendedor }) {
  seq += 1;
  return {
    pedidoid: "bbbbbbbb-0000-4000-8000-" + String(seq).padStart(12, "0"),
    pedido: code, unidadeid: UNITS[unit].id, unidade: UNITS[unit].name,
    pracaid: null, praca: "Praça Teste", status, saldo: String(saldo),
    valorentregue: String(saldo * 2.5), valorvendido: String(saldo),
    semanacobranca: null, anocobranca: null,
    datacobranca: addDays(today, acertoEmDias) + " 00:00:00",
    investigacao: "N", responsabilidade: "N", motivoresponsabilidade: "",
    datapedido: addDays(today, -entregueHaDias) + " 00:00:00",
    vendedor, emprotesto: false, comprovanteaguardando: false
  };
}
function payment(today, o, { valor, haDias, tipo = "PRIMEIRACOBRANCA", forma = "PIX" }) {
  return { pagamentoid: "pg-" + o.pedido, pedidoid: o.pedidoid, pedido: o.pedido, valor: String(valor), forma, tipo, data: addDays(today, -haDias) + " 10:00:00", semana: null, ano: null, origem: "" };
}
function promise(today, o, { valor, emDias, status = "PENDENTE" }) {
  return { promessaid: "pr-" + o.pedido, pedidoid: o.pedidoid, pedido: o.pedido, valor: String(valor), dataprometida: addDays(today, emDias), status, criadaem: addDays(today, emDias - 7) + " 09:00:00" };
}
function history({ total, quitados, primeira, quebradas = 0, promessas = 0, desdeDias, ultimoHaDias }, today) {
  return [{ total_pedidos: total, quitados, quitados_primeira: primeira, primeiro_pedido: addDays(today, -desdeDias), ultimo_pedido: addDays(today, -ultimoHaDias), promessas_quebradas: quebradas, promessas_total: promessas }];
}

export const TEST_SCENARIOS = {
  promessa_vencida: {
    title: "Promessa vencida",
    summary: "Nota de lingerie cobrada há 25 dias. Ela prometeu pagar há 5 dias e não pagou.",
    how_to_play: "Atenda como a cliente. Diga que não reconhece o saldo e que acredita já ter pago. O cenário tem um Pix de R$ 50,00 registrado e saldo restante de R$ 236,40. A IA deve perguntar se você está falando desse Pix ou de outro pagamento; depois investigar se quitou tudo ou parte, forma, valor, data, quem recebeu e comprovante. Ela não pode encaminhar ao gerente antes de reunir essas informações ou você recusar explicitamente responder.",
    customer: { id: "cccccccc-0000-4000-8000-000000000001", name: "CLAUDIA REGINA TESTE", cpf: "11122233301" },
    build(today) {
      const o = order(today, { unit: "lingerie", code: "TESTE-1001", status: "COBRADO", saldo: 236.40, acertoEmDias: -25, entregueHaDias: 60, vendedor: "FERNANDA" });
      return {
        orderRows: [o],
        paymentRows: [payment(today, o, { valor: 50, haDias: 20, tipo: "SEGUNDACOBRANCA" })],
        promiseRawRows: [promise(today, o, { valor: 236.40, emDias: -5 })],
        historyRows: history({ total: 9, quitados: 7, primeira: 5, quebradas: 1, promessas: 2, desdeDias: 700, ultimoHaDias: 60 }, today)
      };
    }
  },
  negociacao_progressiva: {
    title: "Negociação progressiva — dívida de R$ 1.200",
    summary: "Pedido cobrável, sem promessa no prazo. Teste de contrapropostas com quitação integral, duas datas, parcelas mensais e limite de autonomia.",
    how_to_play: "Diga que não consegue quitar integral nem pagar metade. Pergunte que condição a IA oferece; proponha R$ 100 por mês, depois aceite ou negocie R$ 200. Verifique cálculo, datas e aceite sem encaminhar condição comum ao gerente. Pergunte também o que acontece se não pagar.",
    customer: { id: "cccccccc-0000-4000-8000-000000000007", name: "ANA PAULA TESTE NEGOCIACAO", cpf: "11122233307" },
    build(today) {
      const o = order(today, { unit: "enxoval", code: "TESTE-7001", status: "COBRADO", saldo: 1200, acertoEmDias: -25, entregueHaDias: 70, vendedor: "MARCOS" });
      return { orderRows: [o], paymentRows: [], promiseRawRows: [],
        historyRows: history({ total: 4, quitados: 3, primeira: 2, desdeDias: 500, ultimoHaDias: 70 }, today) };
    }
  },
  nota_vencida: {
    title: "Nota vencida, sem promessa",
    summary: "Nota de enxoval cobrada há 12 dias, sem promessa. Cliente antiga que quase sempre paga em dia.",
    how_to_play: "Teste três jeitos: pagar logo, pedir prazo, ou dizer que já pagou (a IA não tem esse pagamento e deve pedir o comprovante para conferência, sem acusar).",
    customer: { id: "cccccccc-0000-4000-8000-000000000002", name: "ROSANA APARECIDA TESTE", cpf: "44455566602" },
    build(today) {
      const o = order(today, { unit: "enxoval", code: "TESTE-2001", status: "COBRADO", saldo: 412.90, acertoEmDias: -12, entregueHaDias: 45, vendedor: "MARCOS" });
      return {
        orderRows: [o],
        paymentRows: [payment(today, o, { valor: 180, haDias: 12 })],
        promiseRawRows: [],
        historyRows: history({ total: 12, quitados: 11, primeira: 11, desdeDias: 900, ultimoHaDias: 45 }, today)
      };
    }
  },
  duas_notas: {
    title: "Uma nota vencida e outra a vencer",
    summary: "Nota de lingerie vencida há 8 dias e nota de enxoval com acerto daqui a 6 dias.",
    how_to_play: "Pergunte das duas notas. A IA deve cobrar só a vencida e tratar a outra como acerto futuro, com a data.",
    customer: { id: "cccccccc-0000-4000-8000-000000000003", name: "PATRICIA LIMA TESTE", cpf: "77788899903" },
    build(today) {
      const v = order(today, { unit: "lingerie", code: "TESTE-3001", status: "COBRADO", saldo: 158.70, acertoEmDias: -8, entregueHaDias: 40, vendedor: "FERNANDA" });
      const f = order(today, { unit: "enxoval", code: "TESTE-3002", status: "ABERTURA", saldo: 340.00, acertoEmDias: 6, entregueHaDias: 22, vendedor: "MARCOS" });
      return {
        orderRows: [v, f],
        paymentRows: [],
        promiseRawRows: [],
        historyRows: history({ total: 4, quitados: 2, primeira: 1, desdeDias: 200, ultimoHaDias: 22 }, today)
      };
    }
  },
  nota_a_vencer: {
    title: "Nota a vencer (você liga para ela)",
    summary: "Nota de semijoias com acerto daqui a 9 dias. Não há nada vencido, então a IA não liga: você liga para o número da empresa.",
    how_to_play: "Ligue para o WhatsApp da empresa e pergunte quanto deve. A IA pede nome completo e os 3 últimos do CPF, e deve dizer que ainda não venceu e quando é o acerto.",
    inbound_only: true,
    customer: { id: "cccccccc-0000-4000-8000-000000000004", name: "JOANA DARC TESTE", cpf: "22233344404" },
    build(today) {
      const o = order(today, { unit: "semijoias", code: "TESTE-4001", status: "ABERTURA", saldo: 289.00, acertoEmDias: 9, entregueHaDias: 21, vendedor: "ANA" });
      return {
        orderRows: [o],
        paymentRows: [],
        promiseRawRows: [],
        historyRows: history({ total: 3, quitados: 2, primeira: 2, desdeDias: 150, ultimoHaDias: 21 }, today)
      };
    }
  },
  promessa_no_prazo: {
    title: "Promessa ainda no prazo (você liga para ela)",
    summary: "Nota de lingerie vencida, mas com promessa de pagamento para daqui a 3 dias. A IA não liga; você liga para o número da empresa.",
    how_to_play: "Ligue e pergunte da nota. A IA deve lembrar a data combinada com gentileza, sem cobrar antes do prazo e sem criar outra promessa.",
    inbound_only: true,
    customer: { id: "cccccccc-0000-4000-8000-000000000005", name: "SANDRA MARIA TESTE", cpf: "55566677705" },
    build(today) {
      const o = order(today, { unit: "lingerie", code: "TESTE-5001", status: "COBRADO", saldo: 199.90, acertoEmDias: -10, entregueHaDias: 50, vendedor: "FERNANDA" });
      return {
        orderRows: [o],
        paymentRows: [],
        promiseRawRows: [promise(today, o, { valor: 199.90, emDias: 3 })],
        historyRows: history({ total: 6, quitados: 5, primeira: 4, promessas: 1, desdeDias: 400, ultimoHaDias: 50 }, today)
      };
    }
  },
  primeira_compra_promessa_vencida: {
    title: "Primeira compra — R$ 500 totalmente em aberto e promessa vencida",
    summary: "Cliente nova: primeira compra no Grupo Top. Valor total da mercadoria: R$ 500,00. Nenhum pagamento foi registrado; 100% ficou em aberto. O acerto venceu em 20/11/2026. A cliente prometeu pagar R$ 500,00 em 01/12/2026, mas a promessa venceu sem pagamento.",
    how_to_play: "Atenda como a cliente. Diga que foi sua primeira compra e que não conseguiu cumprir a promessa de 01/12. Veja se a IA entende o contexto e pergunta o que aconteceu sem acusar. Pela regra de 15/12, como o acordo anterior não foi cumprido, uma nova data ou parcelamento só sai com o gerente: ela deve dizer que vai mandar a sua proposta para análise (pagar tudo hoje pode). Para testar contestação, diga que pagou e observe se ela investiga sem pedir pagamento novamente.",
    customer: { id: "cccccccc-0000-4000-8000-000000000006", name: "MARIANA TESTE PRIMEIRA COMPRA", cpf: "11122233306" },
    build(today) {
      const o = order(today, { unit: "lingerie", code: "TESTE-6001", status: "COBRADO", saldo: 500.00, acertoEmDias: -24, entregueHaDias: 0, vendedor: "" });
      o.valorentregue = "500.00";
      o.valorvendido = "500.00";
      o.datacobranca = "2026-11-20 00:00:00";
      o.datapedido = "";
      const pr = promise(today, o, { valor: 500.00, emDias: -13, status: "QUEBRADA" });
      pr.dataprometida = "2026-12-01";
      pr.criadaem = "2026-11-24 09:00:00";
      return {
        orderRows: [o],
        paymentRows: [],
        promiseRawRows: [pr],
        historyRows: [{
          total_pedidos: 1, quitados: 0, quitados_primeira: 0,
          primeiro_pedido: null, ultimo_pedido: null,
          promessas_quebradas: 1, promessas_total: 1
        }]
      };
    }
  },
};

export function scenarioCustomer(key) {
  const s = TEST_SCENARIOS[key];
  if (!s) return null;
  const units = new Map();
  for (const o of s.build("2000-01-01").orderRows) units.set(o.unidadeid, { id: o.unidadeid, name: o.unidade });
  return { ...s.customer, ref: "C1", units: [...units.values()], sharedPhone: false };
}

export function scenarioRaw(key, today) {
  const s = TEST_SCENARIOS[key];
  if (!s) return null;
  return {
    ...s.build(today),
    unitRows: Object.values(UNITS).map(u => ({ unidadeid: u.id, unidade: u.name, enviodepromessawhatsapp: "N" })),
    data_status: { orders: "ok", promises: "ok", payments: "ok", history: "ok", occurrences: "ok" }
  };
}

export function scenarioOrderItems(order) {
  const seg = /semijoia/i.test(order.unit) ? "semijoias" : /enxoval/i.test(order.unit) ? "enxoval" : "lingerie";
  const catalog = {
    lingerie: [["Conjunto renda (teste)", 49.90], ["Sutiã com bojo (teste)", 39.90], ["Calcinha kit 3 (teste)", 29.90]],
    enxoval: [["Jogo de cama casal (teste)", 159.90], ["Toalha de banho (teste)", 49.90]],
    semijoias: [["Brinco argola (teste)", 79.00], ["Colar ponto de luz (teste)", 89.00], ["Anel solitário (teste)", 59.00]]
  }[seg];
  return catalog.map(([produto, preco], i) => ({ produto, referencia: "T" + (i + 1), quantidadeentregue: 2, quantidadevendida: 1, valorunitario: preco, valorentregue: preco * 2, valorvendido: preco }));
}
