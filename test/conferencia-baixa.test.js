import test from "node:test";
import assert from "node:assert/strict";
import {
  detectarComandoBaixaDeterministico,
  ehMensagemDoProprioBotNoGrupo,
  executarConferenciaBaixaGrupo,
  extrairValorMonetarioTexto,
} from "../lib/conferencia-baixa.js";
import { getClienteConfig } from "../lib/config.js";
import { montarTimestampBrasilia } from "../lib/followup-relogio.js";

test("extrairValorMonetarioTexto extrai valores em reais e ignora código #id e telefone", () => {
  assert.equal(extrairValorMonetarioTexto("#12 ganho 480"), 480);
  assert.equal(extrairValorMonetarioTexto("Pagou R$ 1.250,50 no pix"), 1250.5);
  assert.equal(extrairValorMonetarioTexto("#5 pago 350 reais"), 350);
  assert.equal(extrairValorMonetarioTexto("#12 ganho (19) 98110-3989"), null);
});

test("detectarComandoBaixaDeterministico aceita APENAS Reply do WhatsApp na mensagem de conferência", () => {
  const lista = [
    { id: 1, nome_cliente: "João Silva" },
    { id: 2, nome_cliente: "Maria Souza" },
  ];

  // Mensagem solta sem Reply (mesmo com #1) é IGNORADA!
  assert.equal(detectarComandoBaixaDeterministico("#1 ganho 480", lista), null);
  assert.equal(detectarComandoBaixaDeterministico("João pagou 480", lista), null);
  assert.equal(detectarComandoBaixaDeterministico("a blz", lista), null);

  // Reply na pergunta #1 -> Ganho com valor
  const r1 = detectarComandoBaixaDeterministico(
    "↩️ Reply message: *CONFERÊNCIA DE BAIXA #1 — SERVIÇO REALIZADO*\n➡️ Message: Sim, já pagou R$ 480 pode dar baixa",
    lista
  );
  assert.equal(r1?.codigo, 1);
  assert.equal(r1?.acao, "ganho");
  assert.equal(r1?.valor, 480);

  // Reply na pergunta #2 -> Perdido
  const r2 = detectarComandoBaixaDeterministico(
    "↩️ Reply message: *CONFERÊNCIA DE BAIXA #2 — SERVIÇO REALIZADO*\n➡️ Message: Cancelou, não fez",
    lista
  );
  assert.equal(r2?.codigo, 2);
  assert.equal(r2?.acao, "perdido");

  // Trava de segurança: Reply dizendo que ainda não pagou -> NÃO dá baixa!
  assert.equal(
    detectarComandoBaixaDeterministico(
      "↩️ Reply message: *CONFERÊNCIA DE BAIXA #1 — SERVIÇO REALIZADO*\n➡️ Message: Ainda não pagou, vou confirmar",
      lista
    ),
    null
  );
  assert.equal(ehMensagemDoProprioBotNoGrupo({ body: "*CONFERÊNCIA DE BAIXA #1*" }), true);
  assert.equal(ehMensagemDoProprioBotNoGrupo({ body: "*Baixa aplicada (#1):* João" }), true);
});

test("executarConferenciaBaixaGrupo aplica baixas ganho/perdido, resolve manual e pergunta sobre cards > 24h", async () => {
  const agoraMs = montarTimestampBrasilia(2027, 1, 5, 10, 0);
  const ha30h = new Date(agoraMs - 30 * 60 * 60 * 1000).toISOString();
  const ha5h = new Date(agoraMs - 5 * 60 * 60 * 1000).toISOString();
  const ha2h = new Date(agoraMs - 2 * 60 * 60 * 1000).toISOString();
  const ha1h = new Date(agoraMs - 1 * 60 * 60 * 1000).toISOString();

  const updatesOpp = [];
  const notas = [];
  const msgsEnviadas = [];
  const resolucoes = [];
  const criadas = [];

  const repoMock = {
    async listarConferenciasAguardando() {
      return [
        { id: 1, opportunity_id: "opp_1", contact_id: "c_1", nome_cliente: "João Silva", valor_atual: 400, enviado_em: ha2h },
        { id: 2, opportunity_id: "opp_2", contact_id: "c_2", nome_cliente: "Maria Souza", valor_atual: 300, enviado_em: ha2h },
        { id: 3, opportunity_id: "opp_3", contact_id: "c_3", nome_cliente: "Pedro Manual", valor_atual: 250, enviado_em: ha2h },
      ];
    },
    async resolverConferenciaBaixa(payload) {
      resolucoes.push(payload);
    },
    async obterConferenciaBaixa(_loc, oid) {
      return oid === "opp_1" ? { id: 1 } : null;
    },
    async criarConferenciaBaixa(payload) {
      const nova = { id: 4, ...payload };
      criadas.push(nova);
      return nova;
    },
    async atualizarMsgPerguntaConferencia() {},
  };

  const ghlMock = {
    locationId: "loc1",
    async getOpportunity(oid) {
      if (oid === "opp_3") return { id: oid, status: "won" }; // já fechado manualmente!
      return { id: oid, status: "open" };
    },
    async getRecentMessages() {
      return {
        messages: [
          { id: "m_bot", direction: "outbound", body: "*CONFERÊNCIA DE BAIXA #1 — SERVIÇO REALIZADO*", dateAdded: ha2h },
          {
            id: "m_ok",
            direction: "outbound",
            body: "↩️ Reply message: *CONFERÊNCIA DE BAIXA #1 — SERVIÇO REALIZADO*\n➡️ Message: Sim já pagou 480",
            dateAdded: ha1h,
          },
          {
            id: "m_nat",
            direction: "inbound",
            body: "5519983684016 Rene:\n\n↩️ Reply message: *CONFERÊNCIA DE BAIXA #2 — SERVIÇO REALIZADO*\n➡️ Message: Acabou não rolando o serviço",
            dateAdded: ha1h,
          },
          { id: "m_solta", direction: "outbound", body: "Maria Souza pagou 999", dateAdded: ha1h },
          { id: "m_noise", direction: "outbound", body: "a blz", dateAdded: ha1h },
        ],
      };
    },
    async updateOpportunity(oid, payload) {
      updatesOpp.push({ oid, payload });
    },
    async createContactNote(cid, texto) {
      notas.push({ cid, texto });
    },
    async sendMessage(payload) {
      msgsEnviadas.push(payload);
      return { messageId: "msg_sent_1" };
    },
    async getOpportunitiesByStage() {
      return [
        { id: "opp_novo_30h", contactId: "c_4", status: "open", name: "Ana Paula", monetaryValue: 550, lastStageChangeAt: ha30h },
        { id: "opp_recente_5h", contactId: "c_5", status: "open", name: "Bruno Recente", monetaryValue: 300, lastStageChangeAt: ha5h },
      ];
    },
    async getContact(cid) {
      return {
        id: cid,
        firstName: cid === "c_4" ? "Ana" : "Bruno",
        lastName: cid === "c_4" ? "Paula" : "Recente",
        phone: "+55 19 99888-1234",
        tags: ["google"],
      };
    },
  };

  const cfgTeste = structuredClone(getClienteConfig());
  cfgTeste.followup.conferenciaBaixa.ativa = true;

  const res = await executarConferenciaBaixaGrupo({
    ghl: ghlMock,
    repo: repoMock,
    config: cfgTeste,
    flags: { followupAtivo: true },
    dryRun: false,
    agora: new Date(agoraMs),
    interpretarIaFn: async ({ conferenciasAguardando }) => {
      // Só Maria (#2) sobra para a IA (João #1 já foi resolvido deterministicamente!)
      assert.equal(conferenciasAguardando.length, 1);
      assert.equal(conferenciasAguardando[0].id, 2);
      return [{ codigo: 2, acao: "perdido", valor: null, msgId: "m_nat", origem: "ia", motivo: "Cancelou" }];
    },
  });

  assert.equal(res.resolvidosManualmente, 1);
  assert.equal(res.baixasGanho, 1);
  assert.equal(res.baixasPerdido, 1);
  assert.equal(res.perguntasEnviadas, 1);

  assert.deepEqual(updatesOpp[0], { oid: "opp_1", payload: { status: "won", monetaryValue: 480 } });
  assert.equal(updatesOpp[1].oid, "opp_2");
  assert.equal(updatesOpp[1].payload.status, "lost");

  // 2 confirmações de baixa + 1 nova pergunta para Ana Paula (Bruno < 24h foi ignorado!)
  assert.equal(msgsEnviadas.length, 3);
  assert.ok(msgsEnviadas[0].message.includes("Baixa aplicada (#1)"));
  assert.ok(msgsEnviadas[0].message.includes("480,00"));
  assert.ok(msgsEnviadas[1].message.includes("Baixa aplicada (#2)"));
  assert.ok(msgsEnviadas[1].message.includes("Perdido"));
  assert.ok(msgsEnviadas[2].message.includes("CONFERÊNCIA DE BAIXA #4"));
  assert.ok(msgsEnviadas[2].message.includes("Ana Paula"));
  assert.ok(msgsEnviadas[2].message.includes("(19) 99888-1234"));
  assert.ok(msgsEnviadas[2].message.includes("https://wa.me/5519998881234"));
});
