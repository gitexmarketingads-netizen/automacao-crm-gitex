import test from "node:test";
import assert from "node:assert/strict";
import { normalizarDataAgendada, validarENormalizarDecisao } from "../lib/ia.js";
import { montarPlanoDeAcoes, aplicarPlanoNoGHL } from "../lib/movimentacao.js";
import { getClienteConfig } from "../lib/config.js";

test("normalizarDataAgendada normaliza formatos válidos e rejeita inválidos", () => {
  assert.equal(normalizarDataAgendada("2026-12-18T14:30:00-03:00"), "2026-12-18T14:30:00-03:00");
  assert.equal(normalizarDataAgendada("2026-12-18T14:30"), "2026-12-18T14:30:00-03:00");
  assert.equal(normalizarDataAgendada("2026-12-18"), "2026-12-18T09:00:00-03:00");
  assert.equal(normalizarDataAgendada("amanhã às 14h"), null);
  assert.equal(normalizarDataAgendada("2010-01-01T10:00:00-03:00"), null);
  assert.equal(normalizarDataAgendada(null), null);
});

test("validarENormalizarDecisao só mantém data_servico_agendado na etapa servicoAgendado", () => {
  const config = getClienteConfig();

  const d1 = validarENormalizarDecisao(
    {
      etapa_sugerida: "servicoAgendado",
      servico: "Dedetização",
      praga: "Escorpião",
      data_servico_agendado: "2026-12-18T14:00:00-03:00",
    },
    config
  );
  assert.equal(d1.data_servico_agendado, "2026-12-18T14:00:00-03:00");

  const d2 = validarENormalizarDecisao(
    {
      etapa_sugerida: "orcamentoEnviado",
      servico: "Dedetização",
      data_servico_agendado: "2026-12-18T14:00:00-03:00",
    },
    config
  );
  assert.equal(d2.data_servico_agendado, null);
});

test("montarPlanoDeAcoes e aplicarPlanoNoGHL criam, respeitam idempotência e remarcam compromisso", async () => {
  const config = getClienteConfig();
  const contact = { id: "c1", city: "Limeira" };
  const oportunidade = {
    id: "opp1",
    pipelineStageId: config.ghl.etapas.orcamentoEnviado,
    assignedTo: "ysUHNyKRM05zPHX2goOq",
    source: "Google",
    customFields: [],
  };

  const decisao = validarENormalizarDecisao(
    {
      etapa_sugerida: "servicoAgendado",
      servico: "Dedetização",
      praga: "Barata Germânica",
      valor_orcado: 480,
      data_servico_agendado: "2026-12-18T14:00:00-03:00",
      nota_interna: "Cliente aprovou orçamento de R$ 480 e agendou para 18/12 às 14h.",
    },
    config
  );

  const plano = montarPlanoDeAcoes({ contact, oportunidade, decisao, config });
  assert.equal(plano.agendamento.calendarId, "JrJkAlqENAqAeswezEEH");
  assert.equal(plano.agendamento.startTime, "2026-12-18T14:00:00-03:00");
  assert.equal(plano.agendamento.endTime, "2026-12-18T15:00:00-03:00");
  assert.equal(plano.agendamento.title, "Serviço Agendado: Dedetização - Barata Germânica");

  // 1) Criação inicial
  const criados = [];
  const atualizados = [];
  const eventosMock = [];
  const ghlMock = {
    locationId: config.ghl.locationId,
    async updateContact() {},
    async updateOpportunity() {},
    async getOpportunity() {
      return oportunidade;
    },
    async getContactNotes() {
      return [];
    },
    async createContactNote() {},
    async getContactAppointments() {
      return eventosMock;
    },
    async createAppointment(payload) {
      criados.push(payload);
      eventosMock.push({ id: "ev1", ...payload });
    },
    async updateAppointment(id, payload) {
      atualizados.push({ id, payload });
      eventosMock[0] = { id, ...payload };
    },
  };

  const flags = { escritaCamposAtiva: true, movimentacaoEtapasAtiva: true };
  const r1 = await aplicarPlanoNoGHL({ ghl: ghlMock, contact, oportunidade, plano, flags });
  assert.equal(r1.agendamentoCriado, true);
  assert.equal(r1.agendamentoAtualizado, false);
  assert.equal(criados.length, 1);
  assert.equal(criados[0].toNotify, false);
  assert.equal(criados[0].ignoreFreeSlotValidation, true);

  // 2) Reexecução com o mesmo horário -> idempotente (não cria nem atualiza)
  const r2 = await aplicarPlanoNoGHL({ ghl: ghlMock, contact, oportunidade, plano, flags });
  assert.equal(r2.agendamentoCriado, false);
  assert.equal(r2.agendamentoAtualizado, false);
  assert.equal(criados.length, 1);
  assert.equal(atualizados.length, 0);

  // 3) Remarcação para outro horário -> atualiza o compromisso existente
  const decisaoRemarcada = { ...decisao, data_servico_agendado: "2026-12-19T09:30:00-03:00" };
  const planoRemarcado = montarPlanoDeAcoes({ contact, oportunidade, decisao: decisaoRemarcada, config });
  const r3 = await aplicarPlanoNoGHL({ ghl: ghlMock, contact, oportunidade, plano: planoRemarcado, flags });
  assert.equal(r3.agendamentoCriado, false);
  assert.equal(r3.agendamentoAtualizado, true);
  assert.equal(atualizados.length, 1);
  assert.equal(atualizados[0].id, "ev1");
  assert.equal(atualizados[0].payload.startTime, "2026-12-19T09:30:00-03:00");
  assert.equal(atualizados[0].payload.endTime, "2026-12-19T10:30:00-03:00");
});
