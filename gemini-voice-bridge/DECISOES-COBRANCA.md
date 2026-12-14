# Decisões do agente de cobrança

Registro das escolhas de caminho do agente de voz, com a fonte de cada regra. Regra comercial não é inventada aqui: quando o BagTop não define, o agente fica do lado seguro (não liga, não promete) e a decisão fica marcada como pendente do dono.

Base: leitura do código do BagTop API, BagTop Web e do gateway MCP em 14/12/2026 (só leitura).

## O que vem do BagTop (regra oficial)

| Tema | O que o sistema faz | Como o agente usa |
|---|---|---|
| Status do pedido | Calculado: sem data de cobrança feita = ABERTURA; feita e saldo ≥ R$ 1 = COBRADO; feita e saldo < R$ 1 = FECHADO | COBRADO é o débito cobrável. FECHADO não é dívida (resíduo). |
| Investigação | Bloqueia qualquer pagamento (trigger no banco e rotas de Pix, boleto, link, promessa) | Não liga e não promete. |
| Protesto | Pedido no protesto não recebe a régua automática | Não liga (para não cobrar em dois lugares). |
| Comprovante aguardando aprovação | Tira o pedido do protesto | Não liga; se a cliente falar, o pagamento está em conferência. |
| Promessas por pedido | No máximo 2 | Mesmo limite no código (PROMISE_LIMIT). |
| Promessa paga | É apagada; CANCELADA nunca é gravada; QUEBRADA só é marcada quando alguém lista | Promessa PENDENTE com data passada é tratada como vencida. |
| Data do acerto | `datacobranca` aparece como "Data do acerto" no PDF | Usada para "nota a vencer" e para saber se o acerto atrasou. |
| Encaminhar ao gerente | `/desk/gerencia/listar` traz gerentes, supervisores e administrativos ativos das unidades da cliente; `/desk/gerencia/enviar` manda para eles | Já é assim. Quem desligou "receber todos os alertas" não recebe push nem sino. |

## Falha de consulta (corrigido nesta etapa)

- Promessas agora são lidas pelo id da cliente, direto na tabela, e não por busca de nome na tela de promessas.
- Pedidos ou promessas que falharam ou vieram cortados: a ligação não sai, a promessa é recusada (PROMISES_UNKNOWN) e a IA não recebe valor nenhum (ACCOUNT_DATA_UNAVAILABLE). Pagamentos ou histórico que falharam não bloqueiam, mas a IA é avisada para não afirmar nada sobre eles.
- A ligação de saída confere a conta de novo logo antes de discar, porque a busca na tela pode ter até 10 minutos.

## Decisões pendentes do dono (o agente fica do lado seguro até lá)

1. **Nota em ABERTURA com data do acerto já passada.** O BagTop conta como dívida e a régua semanal cobra. O agente hoje não liga nesses casos e mostra "acerto atrasado". Decidir: ligar para a cliente, ou primeiro cobrar o acerto do vendedor?
2. **Pedido na responsabilidade.** No BagTop só marca que é responsabilidade do vendedor; não há regra de "não cobrar a cliente". O agente hoje não liga. Decidir: a cliente deve ser cobrada nesses pedidos?
3. **Prazo máximo da promessa.** O BagTop não tem prazo máximo (nem por unidade). Os 30 dias do agente são regra local (variável PROMISE_MAX_DAYS), não do sistema. Valor parcial é permitido no BagTop. Promessas pela ligação continuam desligadas (PROMISES_ENABLED) até o dono definir o prazo.
4. **Promessa no prazo segura a ligação?** No BagTop a promessa pendente só segura o protesto; a régua não olha promessa. O agente não liga para pedido com promessa no prazo, por coerência com o protesto e para não cobrar quem já combinou data.

## Caminhos escolhidos

- **Registro da ligação e das divergências.** O BagTop não tem tabela de registro de ligação nem de divergência (`ocorrenciapedido` abate saldo e não serve para anotar). Caminho escolhido: registrar primeiro no banco do próprio AstraCalls (resultado, motivo, divergência relatada, sem CPF nem valores), sem mexer no BagTop. Levar ao BagTop depois, como proposta ao Patrick, só com o sim do dono.
- **Documenso.** Não entra na ligação. No BagTop ele serve para contrato do pedido, assinatura do acerto e RH; o único reflexo na cobrança é que o protesto exige contrato assinado.
- **Alertas.** Continuar com quem `/desk/gerencia/listar` devolve. Não criar lista própria de destinatários.
- **Fuso.** O BagTop compara a data da promessa em UTC: à noite (horário de MS) uma promessa para o mesmo dia pode ser recusada pelo sistema. O agente usa a data de MS e trata a recusa.
