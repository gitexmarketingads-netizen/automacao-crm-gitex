import test from "node:test";
import assert from "node:assert/strict";
import {
  calcularProximoToquePosVendaISO,
  executarRodadaPosVenda,
  extrairSnapshotPosVenda,
  gerarDecisaoPosVenda,
  hasPosVendaIaTag,
  hasPosVendaStage2Tag,
  montarMensagemToquePosVenda,
  tratarRespostaPosVendaAtivo,
} from "../lib/pos-venda-ia.js";
import { getClienteConfig } from "../lib/config.js";

const config = getClienteConfig();

test("hasPosVendaIaTag e hasPosVendaStage2Tag reconhecem tags do fluxo", () => {
  assert.equal(hasPosVendaIaTag(["google", "pos-venda-ia"], config), true);
  assert.equal(hasPosVendaIaTag(["google"], config), false);
  assert.equal(hasPosVendaStage2Tag(["pos-venda-aguardando-agradecimento"], config), true);
});

test("extrairSnapshotPosVenda agrupa mensagens picadas recentes do cliente e detecta link já enviado", () => {
  const url = "https://g.page/r/gitex-teste/review";
  const agora = Date.parse("2026-12-17T14:00:00-03:00");
  const snap = extrairSnapshotPosVenda(
    [
      { direction: "outbound", body: "Deu tudo certo com o serviço?", dateAdded: "2026-12-17T13:00:00-03:00" },
      { direction: "inbound", body: "Oi!", dateAdded: "2026-12-17T13:10:00-03:00" },
      { direction: "inbound", body: "Deu tudo certo sim, técnico excelente", dateAdded: "2026-12-17T13:10:15-03:00" },
    ],
    url,
    agora
  );
  assert.equal(snap.groupedInbound, "Oi!\nDeu tudo certo sim, técnico excelente");
  assert.equal(snap.inboundCount, 2);
  assert.equal(snap.googleLinkAlreadySentRecently, false);

  const snapStage2 = extrairSnapshotPosVenda(
    [
      { direction: "outbound", body: `Avalie no Google:\n${url}`, dateAdded: "2026-12-17T13:20:00-03:00" },
      { direction: "inbound", body: "Pronto, avaliei!", dateAdded: "2026-12-17T13:30:00-03:00" },
    ],
    url,
    agora
  );
  assert.equal(snapStage2.googleLinkAlreadySentRecently, true);
  assert.equal(snapStage2.groupedInbound, "Pronto, avaliei!");
});

test("gerarDecisaoPosVenda envia link no Stage 1 positivo, silencia em crítica e agradece no Stage 2", async () => {
  const url = "https://g.page/r/gitex-teste/review";

  // Stage 1 positivo
  const decPos = await gerarDecisaoPosVenda({
    rawMessage: "Excelente serviço, técnico muito educado!",
    isStage2: false,
    googleReviewUrl: url,
    config,
    classificadorCustom: async () => ({
      classificacao: "positivo",
      confianca: 0.96,
      motivo: "Elogio claro",
      modeloUsado: "mock",
    }),
  });
  assert.equal(decPos.enviarMensagem, true);
  assert.equal(decPos.tagAction, "swap_to_stage_2");
  assert.match(decPos.resposta, /gitex-teste\/review/);

  // Stage 1 crítica / praga voltou -> modo conservador (silêncio)
  const decCritica = await gerarDecisaoPosVenda({
    rawMessage: "Ainda apareceu escorpião hoje na área",
    isStage2: false,
    googleReviewUrl: url,
    config,
    classificadorCustom: async () => ({
      classificacao: "problema_ou_duvida",
      confianca: 0.95,
      motivo: "Praga voltou",
      modeloUsado: "mock",
    }),
  });
  assert.equal(decCritica.enviarMensagem, false);
  assert.equal(decCritica.resposta, null);
  assert.equal(decCritica.tagAction, "remove");

  // Stage 2 agradecimento final (quinta-feira -> ótima semana)
  const decStage2 = await gerarDecisaoPosVenda({
    rawMessage: "Pronto, avaliei 5 estrelas!",
    isStage2: true,
    googleReviewUrl: url,
    config,
    agora: new Date("2026-12-17T14:00:00-03:00"),
    classificadorCustom: async () => ({
      classificacao: "agradecimento_final",
      confianca: 0.97,
      motivo: "Confirmou avaliação",
      modeloUsado: "mock",
    }),
  });
  assert.equal(decStage2.enviarMensagem, true);
  assert.equal(decStage2.tagAction, "remove");
  assert.match(decStage2.resposta, /ótima semana/);
});

test("calcularProximoToquePosVendaISO pula fim de semana e agenda 09:30 Brasília", () => {
  // 2026-12-18 é sexta-feira -> +1 dia útil deve ser segunda 2026-12-21 às 09:30 (-03:00 = 12:30Z)
  const sexta = Date.parse("2026-12-18T14:00:00-03:00");
  assert.equal(calcularProximoToquePosVendaISO(sexta, 1), "2026-12-21T12:30:00.000Z");
});

test("montarMensagemToquePosVenda gera os 3 toques com assinatura *Camila - Pós-Venda:*", () => {
  const t1 = montarMensagemToquePosVenda({ toqueNumero: 1, contact: { firstName: "Carlos" }, config });
  const t2 = montarMensagemToquePosVenda({ toqueNumero: 2, contact: { firstName: "Carlos" }, config });
  const t3 = montarMensagemToquePosVenda({
    toqueNumero: 3,
    contact: { firstName: "Carlos" },
    googleReviewUrl: "https://g.page/r/CcfZi6OTKZm2EAE/review",
    config,
  });

  assert.match(t1, /^\*Camila - Pós-Venda:\*/);
  assert.match(t1, /Camila, do pós-venda da GITEX/);
  assert.match(t2, /^\*Camila - Pós-Venda:\*/);
  assert.match(t3, /https:\/\/g\.page\/r\/CcfZi6OTKZm2EAE\/review/);
});

test("executarRodadaPosVenda envia Toque 1 e Toque 3 com link, e tratarRespostaPosVendaAtivo responde positivo", async () => {
  const enviadas = [];
  const estados = [];

  const ghlMock = {
    locationId: "loc-1",
    async getContact(id) {
      return { id, firstName: "Ana", tags: ["google"] };
    },
    async getRecentMessages() {
      return { messages: [] };
    },
    async sendMessage(p) {
      enviadas.push(p);
      return { messageId: `m-${enviadas.length}` };
    },
    async createContactNote() {},
    async addContactTags() {},
  };

  const repoMock = {
    async expirarPosVendaAntigos() {
      return 0;
    },
    async listarPosVendaProntosParaToque() {
      return [
        { opportunity_id: "opp-t1", contact_id: "c-1", toques_enviados: 0, status: "aguardando_toque_1" },
        { opportunity_id: "opp-t3", contact_id: "c-2", toques_enviados: 2, status: "aguardando_resposta_2", ultimo_toque_em: "2026-12-15T12:00:00Z" },
      ];
    },
    async atualizarPosVendaEstado(loc, oppId, dados) {
      estados.push({ oppId, ...dados });
    },
    async registrarPosVendaLog() {},
    async obterPosVendaAtivoPorContato() {
      return {
        opportunity_id: "opp-t1",
        contact_id: "c-1",
        status: "aguardando_resposta_1",
        toques_enviados: 1,
        mensagens_ia_ids: ["m-1"],
      };
    },
  };

  const quinta10h = Date.parse("2026-12-17T10:00:00-03:00");
  const rodada = await executarRodadaPosVenda({
    ghl: ghlMock,
    repo: repoMock,
    config,
    flags: { googleReviewUrl: "https://g.page/r/CcfZi6OTKZm2EAE/review", posVendaMaxPorRodada: 10 },
    dryRun: false,
    agoraMs: quinta10h,
  });

  assert.equal(rodada.enviados, 2);
  assert.equal(estados.find((e) => e.oppId === "opp-t1")?.status, "aguardando_resposta_1");
  assert.equal(estados.find((e) => e.oppId === "opp-t3")?.status, "link_enviado");

  // Simula cliente respondendo positivamente ao Toque 1
  const resp = await tratarRespostaPosVendaAtivo({
    ghl: ghlMock,
    repo: repoMock,
    contact: { id: "c-1", firstName: "Ana" },
    messages: [
      { id: "m-1", direction: "outbound", body: "*Camila - Pós-Venda:*\nOlá, Ana!", dateAdded: "2026-12-17T10:00:00-03:00" },
      { id: "m-in", direction: "inbound", body: "Foi ótimo, nota 10!", dateAdded: "2026-12-17T10:05:00-03:00" },
    ],
    config,
    flags: { googleReviewUrl: "https://g.page/r/CcfZi6OTKZm2EAE/review", posVendaIaPausada: false },
    classificadorCustom: async () => ({
      classificacao: "positivo",
      confianca: 0.98,
      motivo: "Elogio claro",
      modeloUsado: "mock",
    }),
  });

  assert.equal(resp.tratado, true);
  assert.equal(resp.enviado, true);
  assert.equal(resp.novoStatus, "link_enviado");
});
