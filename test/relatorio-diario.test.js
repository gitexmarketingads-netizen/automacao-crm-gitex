import assert from "node:assert/strict";
import test from "node:test";
import { getClienteConfig } from "../lib/config.js";
import { normalizarDataAgendada, validarENormalizarDecisao } from "../lib/ia.js";
import { montarPlanoDeAcoes } from "../lib/movimentacao.js";
import {
  estaNoHorarioRelatorioDiario,
  executarRelatorioDiarioGrupo,
  montarMensagemRelatorioDiario,
} from "../lib/relatorio-diario.js";

const config = getClienteConfig();

test("normalizarDataAgendada corrige alucinação de ano passado (2025 -> 2026)", () => {
  const agora28Dez2026 = Date.parse("2026-12-28T15:00:00-03:00");
  const corrigida = normalizarDataAgendada("2025-12-29T09:00:00-03:00", agora28Dez2026);
  assert.equal(corrigida, "2026-12-29T09:00:00-03:00");
});

test("validarENormalizarDecisao rejeita valor < 50 (ex: 3.5) e aceita milhar com ponto ('3.500')", () => {
  const d1 = validarENormalizarDecisao({ etapa_sugerida: "orcamentoEnviado", valor_orcado: 3.5 }, config);
  assert.equal(d1.valor_orcado, null);

  const d2 = validarENormalizarDecisao({ etapa_sugerida: "orcamentoEnviado", valor_orcado: "R$ 3.500" }, config);
  assert.equal(d2.valor_orcado, 3500);

  const d3 = validarENormalizarDecisao({ etapa_sugerida: "orcamentoEnviado", valor_orcado: "1.250,50" }, config);
  assert.equal(d3.valor_orcado, 1250.5);
});

test("montarPlanoDeAcoes bloqueia servicoRealizado se existe agendamento futuro e limpa Status IA", () => {
  const agora = Date.parse("2026-12-28T15:00:00-03:00");
  const plano = montarPlanoDeAcoes({
    contact: { id: "c1", firstName: "Juliana", city: "Piracicaba" },
    oportunidade: {
      id: "opp1",
      name: "Juliana 28Dez 19:30",
      pipelineStageId: config.ghl.etapas.visitaAgendada,
      assignedTo: config.ghl.atendentes.dayane.userId,
      customFields: [
        { id: config.camposComerciais.statusIa.ghlFieldId, fieldValueString: "Follow-up Bia" },
      ],
    },
    decisao: {
      etapa_sugerida: "servicoRealizado",
      execucao_confirmada: true,
      valor_orcado: null,
      servico: "Descupinização",
      praga: "Cupim",
      tipo_imovel: null,
      cidade: "Piracicaba",
      cliente_de_contrato: false,
      motivo_perda: null,
      data_servico_agendado: null,
      atendente_responsavel: "dayane",
      primeiro_nome_sugerido: null,
      sobrenome_sugerido: null,
      nota_interna: "Teste",
    },
    agendamentos: [
      {
        calendarId: config.ghl.calendarios.servicoAgendado.calendarId,
        startTime: "2026-12-28 19:30:00",
        appointmentStatus: "confirmed",
      },
    ],
    agoraMs: agora,
    config,
  });

  // Não pode mover para Serviço Realizado antes das 19:30
  assert.equal(plano.mudarEtapa, false);
  assert.equal(plano.stageIdSugerido, config.ghl.etapas.visitaAgendada);

  // Deve limpar Status IA: Follow-up Bia
  const statusPatch = (plano.oppCamposPatch.customFields || []).find(
    (f) => f.id === config.camposComerciais.statusIa.ghlFieldId
  );
  assert.equal(statusPatch?.field_value, "");
});

test("estaNoHorarioRelatorioDiario aceita seg-sex 17:00-18:30 e bloqueia fora ou fim de semana", () => {
  assert.equal(estaNoHorarioRelatorioDiario(Date.parse("2027-01-04T17:05:00-03:00"), config), true);
  assert.equal(estaNoHorarioRelatorioDiario(Date.parse("2027-01-04T16:50:00-03:00"), config), false);
  assert.equal(estaNoHorarioRelatorioDiario(Date.parse("2027-01-09T17:10:00-03:00"), config), false); // sábado
});

test("executarRelatorioDiarioGrupo respeita recesso e monta mensagem limpa com visitas e realizados", async () => {
  const agoraRecesso = Date.parse("2026-12-28T17:15:00-03:00");
  const resRecesso = await executarRelatorioDiarioGrupo({
    ghl: { locationId: "loc1" },
    repo: {},
    config,
    flags: { followupAtivo: true },
    dryRun: false,
    agoraMs: agoraRecesso,
  });
  assert.equal(resRecesso.motivo, "alertas_pausados_recesso");
  assert.equal(resRecesso.enviado, false);

  const agoraPosRecesso = Date.parse("2027-01-04T17:15:00-03:00");
  let mensagemEnviada = null;
  let registrado = null;

  const ghlMock = {
    locationId: "loc1",
    async getOpportunitiesByStage(_pid, stageId) {
      if (stageId === config.ghl.etapas.visitaAgendada) {
        return [
          {
            id: "v1",
            contactId: "c1",
            name: "Raquel 04Jan 09:00",
            status: "open",
            assignedTo: config.ghl.atendentes.kauany.userId,
            contact: { tags: ["google", "ads"] },
            lastStageChangeAt: "2027-01-02T10:00:00Z",
          },
        ];
      }
      if (stageId === config.ghl.etapas.servicoRealizado) {
        return [
          {
            id: "r1",
            contactId: "c2",
            name: "Beatriz 02Jan 09:00",
            status: "open",
            monetaryValue: 550,
            assignedTo: config.ghl.atendentes.dayane.userId,
            contact: { tags: ["google"] },
            lastStageChangeAt: "2027-01-02T14:00:00Z",
          },
        ];
      }
      return [];
    },
    async getContactAppointments(cid) {
      if (cid === "c1") {
        return [{ calendarId: config.ghl.calendarios.servicoAgendado.calendarId, startTime: "2027-01-04 09:00:00", status: "confirmed" }];
      }
      return [];
    },
    async sendMessage(payload) {
      mensagemEnviada = payload;
      return { messageId: "m-rel-1" };
    },
  };

  const repoMock = {
    async jaEnviouRelatorioDiario() {
      return false;
    },
    async registrarRelatorioDiario(dados) {
      registrado = dados;
    },
  };

  const res = await executarRelatorioDiarioGrupo({
    ghl: ghlMock,
    repo: repoMock,
    config,
    flags: { followupAtivo: true },
    dryRun: false,
    agoraMs: agoraPosRecesso,
  });

  assert.equal(res.enviado, true);
  assert.equal(res.visitasVencidas, 1);
  assert.equal(res.servicosSemBaixa, 1);
  assert.ok(mensagemEnviada?.message.includes("Raquel"));
  assert.ok(mensagemEnviada?.message.includes("Beatriz"));
  assert.equal(registrado?.dataReferencia, "2027-01-04");
});

test("montarMensagemRelatorioDiario formata os blocos corretamente", () => {
  const msg = montarMensagemRelatorioDiario({
    dataLabel: "04/01",
    visitasVencidas: [{ nome: "Raquel", dono: "Kauany", dataAgenda: "04Jan 09:00", horasAtraso: 8 }],
    servicosSemBaixa: [{ nome: "Beatriz", dono: "Dayane", valor: 550, horasAtraso: 48 }],
  });
  assert.ok(msg.includes("RESUMO DO DIA"));
  assert.ok(msg.includes("Visitas já vencidas (1)"));
  assert.ok(msg.includes("Serviços Realizados aguardando baixa (1)"));
});
