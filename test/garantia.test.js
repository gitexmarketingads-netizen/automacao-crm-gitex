import test from "node:test";
import assert from "node:assert/strict";
import {
  adicionarMesesYYYYMMDD,
  calcularGarantiaParaOportunidade,
  estaNaJanelaGarantia,
  executarRodadaGarantia,
  extrairGarantiaHeuristica,
  montarMensagemVencimentoGarantia,
  subtrairDiasYYYYMMDD,
} from "../lib/garantia.js";
import { getClienteConfig } from "../lib/config.js";

const config = getClienteConfig();

test("adicionarMesesYYYYMMDD e subtrairDiasYYYYMMDD tratam virada de ano e fim de mês", () => {
  assert.equal(adicionarMesesYYYYMMDD("2026-12-17", 4), "2027-04-17");
  assert.equal(adicionarMesesYYYYMMDD("2026-10-31", 4), "2027-02-28");
  assert.equal(subtrairDiasYYYYMMDD("2027-04-17", 7), "2027-04-10");
  assert.equal(subtrairDiasYYYYMMDD("2027-03-03", 7), "2027-02-24");
});

test("estaNaJanelaGarantia respeita segunda a sexta das 09:00 às 16:30 de Brasília", () => {
  // 2026-12-17 é quinta-feira
  assert.equal(estaNaJanelaGarantia(Date.parse("2026-12-17T08:59:00-03:00"), config), false);
  assert.equal(estaNaJanelaGarantia(Date.parse("2026-12-17T09:00:00-03:00"), config), true);
  assert.equal(estaNaJanelaGarantia(Date.parse("2026-12-17T16:29:00-03:00"), config), true);
  assert.equal(estaNaJanelaGarantia(Date.parse("2026-12-17T16:30:00-03:00"), config), false);
  // 2026-12-19 é sábado e 2026-12-20 é domingo
  assert.equal(estaNaJanelaGarantia(Date.parse("2026-12-19T10:00:00-03:00"), config), false);
  assert.equal(estaNaJanelaGarantia(Date.parse("2026-12-20T10:00:00-03:00"), config), false);
});

test("extrairGarantiaHeuristica identifica meses, extenso, dias, anos e sem garantia", () => {
  const r4 = extrairGarantiaHeuristica([
    { direction: "outbound", body: "O valor fica R$ 280 com garantia de 4 meses." },
  ]);
  assert.equal(r4.encontrado, true);
  assert.equal(r4.prazoMeses, 4);

  const rExtenso = extrairGarantiaHeuristica([
    { direction: "outbound", body: "A garantia é de seis meses após a aplicação." },
  ]);
  assert.equal(rExtenso.encontrado, true);
  assert.equal(rExtenso.prazoMeses, 6);

  const rDias = extrairGarantiaHeuristica([
    { direction: "outbound", body: "Esse serviço tem 90 dias de garantia." },
  ]);
  assert.equal(rDias.encontrado, true);
  assert.equal(rDias.prazoMeses, 3);

  const rAno = extrairGarantiaHeuristica([
    { direction: "outbound", body: "Descupinização tem garantia de 1 ano." },
  ]);
  assert.equal(rAno.encontrado, true);
  assert.equal(rAno.prazoMeses, 12);

  const rSem = extrairGarantiaHeuristica([
    { direction: "outbound", body: "Nesse caso específico o serviço é sem garantia." },
  ]);
  assert.equal(rSem.encontrado, true);
  assert.equal(rSem.semGarantia, true);
});

test("calcularGarantiaParaOportunidade aplica 4 meses padrão para avulso, respeita prazo da conversa e ignora contrato", async () => {
  const idServico = config.camposComerciais.servico.ghlFieldId;
  const idPraga = config.camposComerciais.praga.ghlFieldId;
  const idContrato = config.camposComerciais.clienteDeContrato.ghlFieldId;

  // Caso 1: Dedetização avulsa de escorpião -> 4 meses padrão, aviso 7 dias antes
  const avulso = await calcularGarantiaParaOportunidade({
    oportunidade: {
      id: "opp-1",
      customFields: [
        { id: idServico, fieldValueString: "Dedetização" },
        { id: idPraga, fieldValueString: "Escorpião" },
      ],
    },
    mensagens: [],
    dataGanho: "2026-12-17",
    config,
    usarIA: false,
  });
  assert.equal(avulso.elegivel, true);
  assert.equal(avulso.prazoMeses, 4);
  assert.equal(avulso.vencimentoGarantia, "2027-04-17");
  assert.equal(avulso.avisoAgendadoPara, "2027-04-10");

  // Caso 2: Cliente de contrato -> NÃO elegível
  const contrato = await calcularGarantiaParaOportunidade({
    oportunidade: {
      id: "opp-2",
      customFields: [
        { id: idServico, fieldValueString: "Dedetização" },
        { id: idContrato, fieldValueString: "Cliente de Contrato" },
      ],
    },
    mensagens: [{ direction: "outbound", body: "Garantia de 4 meses." }],
    dataGanho: "2026-12-17",
    config,
    usarIA: false,
  });
  assert.equal(contrato.elegivel, false);
  assert.equal(contrato.ehContrato, true);

  // Caso 3: Atendente citou 6 meses na conversa -> usa 6 meses
  const seisMeses = await calcularGarantiaParaOportunidade({
    oportunidade: {
      id: "opp-3",
      customFields: [{ id: idServico, fieldValueString: "Descupinização" }],
    },
    mensagens: [{ direction: "outbound", body: "Para cupim damos garantia de 6 meses." }],
    dataGanho: "2026-12-17",
    config,
    usarIA: false,
  });
  assert.equal(seisMeses.elegivel, true);
  assert.equal(seisMeses.prazoMeses, 6);
  assert.equal(seisMeses.vencimentoGarantia, "2027-06-17");
  assert.equal(seisMeses.avisoAgendadoPara, "2027-06-10");
});

test("executarRodadaGarantia dispara apenas na janela, respeita dryRun e cancela se houver nova oportunidade aberta", async () => {
  const mensagensEnviadas = [];
  const statusAtualizados = [];

  const ghlMock = {
    locationId: "loc-1",
    async getContact(id) {
      return { id, firstName: "Maria", tags: ["google"] };
    },
    async getOpportunity(id) {
      return { id, customFields: [] };
    },
    async getOpportunitiesByContact(contactId) {
      if (contactId === "c-nova-opp") {
        return [{ id: "opp-nova", pipelineId: config.ghl.pipelineId, status: "open" }];
      }
      return [];
    },
    async sendMessage(payload) {
      mensagensEnviadas.push(payload);
      return { messageId: "msg-123" };
    },
    async addContactTags() {},
  };

  const repoMock = {
    async listarGarantiasParaAvisar() {
      return [
        {
          opportunity_id: "opp-enviar",
          contact_id: "c-enviar",
          servico: "Dedetização",
          praga: "Escorpião",
          vencimento_garantia: "2027-04-17",
        },
        {
          opportunity_id: "opp-antiga",
          contact_id: "c-nova-opp",
          servico: "Dedetização",
          praga: "Barata de Esgoto",
          vencimento_garantia: "2027-04-17",
        },
      ];
    },
    async atualizarStatusGarantia(loc, oppId, dados) {
      statusAtualizados.push({ oppId, ...dados });
    },
  };

  // Quinta-feira 10:00 Brasília
  const agoraUtil = Date.parse("2027-04-15T10:00:00-03:00");

  const res = await executarRodadaGarantia({
    ghl: ghlMock,
    repo: repoMock,
    config,
    dryRun: false,
    agoraMs: agoraUtil,
  });

  assert.equal(res.dentroJanelaComercial, true);
  assert.equal(res.enviados, 1);
  assert.equal(res.cancelados, 1);
  assert.equal(mensagensEnviadas.length, 1);
  assert.match(mensagensEnviadas[0].message, /\*Bia - Atendimento:\*/);
  assert.match(mensagensEnviadas[0].message, /17\/04\/2027/);
  assert.equal(statusAtualizados.find((s) => s.oppId === "opp-enviar")?.status, "enviado");
  assert.equal(statusAtualizados.find((s) => s.oppId === "opp-antiga")?.status, "cancelado_nova_opp");
});

test("montarMensagemVencimentoGarantia formata sem emojis e filtra nomes estranhos", () => {
  const msg = montarMensagemVencimentoGarantia({
    contact: { firstName: "123456" },
    servico: "Dedetização",
    praga: "Ratos",
    vencimentoGarantia: "2027-04-17",
  });
  assert.match(msg, /^\*Bia - Atendimento:\*\nOlá! Tudo bem\?/);
  assert.match(msg, /17\/04\/2027/);
});
