import test from "node:test";
import assert from "node:assert/strict";
import {
  formatarDataHoraCurtaBrasilia,
  extrairNomeBaseOportunidade,
  montarPlanoDeAcoes,
} from "../lib/movimentacao.js";

test("formatarDataHoraCurtaBrasilia formata DD Mes - HH:mm em America/Sao_Paulo", () => {
  assert.equal(formatarDataHoraCurtaBrasilia("2026-12-18T09:00:00-03:00"), "18 Dez - 09:00");
  assert.equal(formatarDataHoraCurtaBrasilia("2026-01-05T17:30:00.000Z"), "05 Jan - 14:30");
  assert.equal(formatarDataHoraCurtaBrasilia("invalida"), null);
});

test("extrairNomeBaseOportunidade remove sufixo antigo (DD/MM ou DD Mes) sem duplicar", () => {
  assert.equal(extrairNomeBaseOportunidade("Gustavo Mattos - 18/12 - 09:00"), "Gustavo Mattos");
  assert.equal(extrairNomeBaseOportunidade("Gustavo Mattos - 18 Dez - 09:00"), "Gustavo Mattos");
  assert.equal(extrairNomeBaseOportunidade("Ana Paula"), "Ana Paula");
});

test("montarPlanoDeAcoes adiciona data/hora no titulo em servicoAgendado/visitaAgendada e atualiza em remarcacao", () => {
  const contact = { id: "c1", firstName: "Gustavo", lastName: "Mattos", city: "Santa Gertrudes" };
  const oportunidade = {
    id: "o1",
    name: "Gustavo Mattos",
    pipelineStageId: "52dcf168-cc02-4406-88ed-63c6a7d701ba",
    source: "Google",
    customFields: [],
  };

  const plano1 = montarPlanoDeAcoes({
    contact,
    oportunidade,
    decisao: {
      etapa_sugerida: "servicoAgendado",
      data_servico_agendado: "2026-12-18T09:00:00-03:00",
      servico: "Dedetização",
      praga: "Geral / Preventivo",
      valor_orcado: 980,
    },
  });
  assert.equal(plano1.oppCamposPatch.name, "Gustavo Mattos - 18 Dez - 09:00");

  // Remarcação: substitui data antiga sem duplicar
  const plano2 = montarPlanoDeAcoes({
    contact,
    oportunidade: { ...oportunidade, name: "Gustavo Mattos - 18 Dez - 09:00" },
    decisao: {
      etapa_sugerida: "servicoAgendado",
      data_servico_agendado: "2026-12-22T14:30:00-03:00",
      servico: "Dedetização",
      praga: "Geral / Preventivo",
      valor_orcado: 980,
    },
  });
  assert.equal(plano2.oppCamposPatch.name, "Gustavo Mattos - 22 Dez - 14:30");

  // Sem mudança quando data é a mesma
  const plano3 = montarPlanoDeAcoes({
    contact,
    oportunidade: { ...oportunidade, name: "Gustavo Mattos - 22 Dez - 14:30" },
    decisao: {
      etapa_sugerida: "servicoAgendado",
      data_servico_agendado: "2026-12-22T14:30:00-03:00",
      servico: "Dedetização",
      praga: "Geral / Preventivo",
      valor_orcado: 980,
    },
  });
  assert.equal(plano3.oppCamposPatch.name, undefined);

  // Visita Agendada também recebe data/hora no título e título "Visita Agendada" no calendário
  const planoVisita = montarPlanoDeAcoes({
    contact: { id: "c2", firstName: "Angelica", city: "Limeira" },
    oportunidade: { ...oportunidade, id: "o2", name: "Angelica" },
    decisao: {
      etapa_sugerida: "visitaAgendada",
      data_servico_agendado: "2026-12-19T10:00:00-03:00",
      servico: "Descupinização",
      praga: "Cupim",
      valor_orcado: null,
    },
  });
  assert.equal(planoVisita.oppCamposPatch.name, "Angelica - 19 Dez - 10:00");
  assert.equal(planoVisita.agendamento?.title, "Visita Agendada: Descupinização - Cupim");
});
