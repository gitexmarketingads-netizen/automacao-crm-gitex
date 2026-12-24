import test from "node:test";
import assert from "node:assert/strict";
import {
  ajustarDataParaJanelaComercial,
  alertasEstaoPausados,
  calcularHorasUteisEntre,
  estaDentroJanelaComercial,
  montarTimestampBrasilia,
} from "../lib/followup-relogio.js";
import {
  calcularAncoraHumana,
  decidirProximoPassoFollowup,
  ehFechamentoCurtoCliente,
  ehPerguntaCliente,
  executarRodadaFollowup,
  extrairBlocoUltimasMensagensCliente,
  formatarTrechoUltimaMensagem,
  parecePromessaRetornoEquipe,
  processarAlertasEmergenciaisPendentes,
  temTagChamarBia,
} from "../lib/followup-motor.js";
import {
  avaliarTravasFollowup,
  formatarMensagemBia,
  sanitizarNomeParaSaudacao,
  stripEmojis,
} from "../lib/followup.js";

test("Relógio útil: respeita Seg–Sex 07:30–18:00 e congela à noite, sábado e domingo", () => {
  // Sexta 2026-12-18 17:00 até Segunda 2026-12-21 08:30
  // Sexta: 17:00-18:00 = 1h | Sábado: 0h | Domingo: 0h | Segunda: 07:30-08:30 = 1h => Total = 2h úteis
  const inicio = montarTimestampBrasilia(2026, 12, 18, 17, 0);
  const fim = montarTimestampBrasilia(2026, 12, 21, 8, 30);
  const horas = calcularHorasUteisEntre(inicio, fim);
  assert.equal(horas, 2);

  assert.equal(estaDentroJanelaComercial(montarTimestampBrasilia(2026, 12, 18, 7, 29)), false); // Sex 07:29
  assert.equal(estaDentroJanelaComercial(montarTimestampBrasilia(2026, 12, 18, 7, 30)), true);  // Sex 07:30
  assert.equal(estaDentroJanelaComercial(montarTimestampBrasilia(2026, 12, 18, 17, 59)), true); // Sex 17:59
  assert.equal(estaDentroJanelaComercial(montarTimestampBrasilia(2026, 12, 18, 18, 0)), false); // Sex 18:00
  assert.equal(estaDentroJanelaComercial(montarTimestampBrasilia(2026, 12, 19, 8, 0)), false);  // Sáb 08:00
  assert.equal(estaDentroJanelaComercial(montarTimestampBrasilia(2026, 12, 20, 10, 0)), false); // Dom 10:00
});

test("Reagendamento: data em domingo (2026-12-20) avança para segunda 08:00 de Brasília", () => {
  const iso = ajustarDataParaJanelaComercial("2026-12-20", 9);
  assert.ok(iso);
  // 2026-12-21 08:00 GMT-03:00 === 2026-12-21T11:00:00.000Z (inicio 07:30 + 30 min)
  assert.equal(iso, "2026-12-21T11:00:00.000Z");

  // Dia útil (terça 2026-12-22) mantém 09:00 GMT-03:00 === 12:00:00.000Z
  const isoUtil = ajustarDataParaJanelaComercial("2026-12-22", 9);
  assert.equal(isoUtil, "2026-12-22T12:00:00.000Z");
});

test("Âncora humana: mensagem da Bia nunca desloca o relógio", () => {
  const tHumana = "2026-12-16T14:00:00.000Z";
  const tBia = "2026-12-17T14:00:00.000Z";
  const msgs = [
    { id: "m1", direction: "inbound", body: "Quanto fica?", dateAdded: "2026-12-16T13:50:00.000Z" },
    { id: "m2", direction: "outbound", body: "Fica R$ 470,00", dateAdded: tHumana },
    { id: "m3", direction: "outbound", body: "*Bia - Atendimento:*\nOi, conseguiu ver?", dateAdded: tBia },
  ];
  const { ancoraMs, ultimaDirecaoReal } = calcularAncoraHumana(msgs, ["m3"]);
  assert.equal(ancoraMs, Date.parse(tHumana));
  assert.equal(ultimaDirecaoReal, "outbound");
});

test("Régua: reagendamento futuro protege lead; vencido dispara retorno combinado", () => {
  const agora = Date.parse("2026-12-18T12:00:00.000Z");
  const futuro = decidirProximoPassoFollowup({
    stageChave: "orcamentoEnviado",
    horasUteis: 90, // mesmo passando do TTL, reagendamento protege!
    estadoAtual: { status: "reagendado", reagendado_para: "2026-12-21T11:30:00.000Z", toques_enviados: 1 },
    agoraMs: agora,
  });
  assert.equal(futuro.acao, "aguardar_reagendamento");

  const vencido = decidirProximoPassoFollowup({
    stageChave: "orcamentoEnviado",
    horasUteis: 90,
    estadoAtual: { status: "reagendado", reagendado_para: "2026-12-18T11:00:00.000Z", toques_enviados: 1 },
    agoraMs: agora,
  });
  assert.equal(vencido.acao, "enviar_reagendado");
});

test("Formatação Bia: remove emojis, evita assinatura duplicada e filtra nomes estranhos", () => {
  assert.equal(stripEmojis("Oi Carla! 😊🔥 Tudo bem?"), "Oi Carla! Tudo bem?");
  const msg = formatarMensagemBia("*Bia - Atendimento:*\nOi, tudo bem? 😊");
  assert.equal(msg, "*Bia - Atendimento:*\nOi, tudo bem?");

  assert.equal(sanitizarNomeParaSaudacao("~Patt ✨"), null);
  assert.equal(sanitizarNomeParaSaudacao("19998887777"), null);
  assert.equal(sanitizarNomeParaSaudacao("Patt"), null);
  assert.equal(sanitizarNomeParaSaudacao("CARLA SILVA"), "Carla");
});

test("Alerta emergencial 15 min: cancela se equipe já respondeu; envia se ainda inbound", async () => {
  const enviados = [];
  const statusMarcados = [];

  const repoMock = {
    async listarAlertasProntos() {
      return [
        { id: 1, contact_id: "c1", opportunity_id: "o1", tipo: "quer_fechar_agora", resumo: "Quer fechar amanhã" },
        { id: 2, contact_id: "c2", opportunity_id: "o2", tipo: "reclamacao_crise", resumo: "Reclamação garantia" },
      ];
    },
    async marcarAlertaStatus(id, status, motivo) {
      statusMarcados.push({ id, status, motivo });
    },
  };

  const ghlMock = {
    locationId: "loc1",
    async getRecentMessages(cid) {
      if (cid === "c1") {
        // Equipe já respondeu antes de vencer!
        return { messages: [{ direction: "outbound", body: "Oi, já respondi!" }] };
      }
      // Cliente ainda aguardando!
      return { messages: [{ direction: "inbound", body: "Preciso de retorno urgente!" }] };
    },
    async getContact() {
      return { firstName: "João", lastName: "Silva 🦋", phone: "+55 19 99888-7777" };
    },
    async sendMessage(payload) {
      enviados.push(payload);
    },
  };

  const sexta10h = new Date(montarTimestampBrasilia(2027, 1, 8, 10, 0));
  const res = await processarAlertasEmergenciaisPendentes({
    ghl: ghlMock,
    repo: repoMock,
    flags: { followupAtivo: true },
    dryRun: false,
    agora: sexta10h,
    resumirAlertaFn: async () => null,
  });

  assert.equal(res.canceladosEquipeRespondeu, 1);
  assert.equal(res.enviados, 1);
  assert.equal(enviados.length, 1);
  assert.equal(enviados[0].contactId, "pQmNZP8JCfszidEvEaq0");
  assert.ok(enviados[0].message.includes("RECLAMAÇÃO / ATENÇÃO IMEDIATA"));
  assert.ok(enviados[0].message.includes("(19) 99888-7777"));
  assert.ok(enviados[0].message.includes("https://wa.me/5519998887777"));
  assert.ok(enviados[0].message.includes("Preciso de retorno urgente!"));
  assert.ok(!enviados[0].message.includes("🦋"));
  assert.deepEqual(statusMarcados[0], { id: 1, status: "cancelado", motivo: "equipe_ja_respondeu" });
  assert.deepEqual(statusMarcados[1], { id: 2, status: "enviado", motivo: "enviado_grupo_avisos" });
});

test("Fechamento curto do cliente ('Obg!', 'Ok', '👍') não bloqueia follow-up", () => {
  assert.equal(ehFechamentoCurtoCliente({ direction: "inbound", body: "Obg!" }), true);
  assert.equal(ehFechamentoCurtoCliente({ direction: "inbound", body: "Ok 👍" }), true);
  assert.equal(ehFechamentoCurtoCliente({ direction: "inbound", body: "🙏" }), true);
  assert.equal(ehFechamentoCurtoCliente({ direction: "inbound", body: "Combinado, obrigado." }), false);
  assert.equal(ehFechamentoCurtoCliente({ direction: "inbound", body: "Qual horário vocês têm?" }), false);
  assert.equal(ehFechamentoCurtoCliente({ direction: "inbound", body: "Quero fechar!" }), false);

  assert.equal(ehPerguntaCliente({ direction: "inbound", body: "Como funcionaria isso?" }), true);
  assert.equal(ehPerguntaCliente({ direction: "inbound", body: "Obg!" }), false);
  assert.equal(ehPerguntaCliente({ direction: "outbound", body: "Tudo bem?" }), false);
});

test("Intervalo mínimo entre toques: lead antigo do backlog NÃO recebe Toque 2 em 20 min", () => {
  const t1Ms = montarTimestampBrasilia(2026, 12, 17, 11, 41);
  const vinteMinDepois = montarTimestampBrasilia(2026, 12, 17, 12, 1);
  const duasHorasDepois = montarTimestampBrasilia(2026, 12, 17, 13, 45); // > 2h úteis

  const bloqueado = decidirProximoPassoFollowup({
    stageChave: "orcamentoEnviado",
    horasUteis: 45, // lead antigo do backlog (> 5h do Toque 2)
    estadoAtual: { status: "ativo", toques_enviados: 1, ultimo_toque_em: new Date(t1Ms).toISOString() },
    agoraMs: vinteMinDepois,
  });
  assert.equal(bloqueado.acao, "aguardar_intervalo_toque");

  const liberado = decidirProximoPassoFollowup({
    stageChave: "orcamentoEnviado",
    horasUteis: 47,
    estadoAtual: { status: "ativo", toques_enviados: 1, ultimo_toque_em: new Date(t1Ms).toISOString() },
    agoraMs: duasHorasDepois,
  });
  assert.equal(liberado.acao, "enviar_toque");
  assert.equal(liberado.toqueNumero, 2);
});

test("Bloco de mensagens seguidas do cliente: junta todas as bolhas inbound após o follow-up", () => {
  const msgs = [
    { id: "m1", direction: "outbound", body: "*Bia - Atendimento:*\nOi Fernanda, consegue me informar a metragem?" },
    { id: "m2", direction: "inbound", body: "Já finalizei este tema" },
    { id: "m3", direction: "inbound", body: "Muito obrigada" },
  ];
  const bloco = extrairBlocoUltimasMensagensCliente(msgs);
  assert.equal(bloco.mensagens.length, 2);
  assert.equal(bloco.texto, "Já finalizei este tema\nMuito obrigada");
});

test("Alerta emergencial: cancela silenciosamente se a oportunidade já foi marcada como Perdido/lost", async () => {
  const enviados = [];
  const statusMarcados = [];

  const repoMock = {
    async listarAlertasProntos() {
      return [
        { id: 10, contact_id: "c_lost", opportunity_id: "opp_lost", tipo: "duvida_sem_resposta", resumo: "Teste" },
      ];
    },
    async marcarAlertaStatus(id, status, motivo) {
      statusMarcados.push({ id, status, motivo });
    },
  };

  const ghlMock = {
    locationId: "loc1",
    async getOpportunity() {
      return { id: "opp_lost", status: "lost", pipelineStageId: "c697c264-36d3-4060-88b7-4a0953358798" };
    },
    async getRecentMessages() {
      return { messages: [{ direction: "inbound", body: "Muito obrigada" }] };
    },
    async sendMessage(payload) {
      enviados.push(payload);
    },
  };

  const sexta10h = new Date(montarTimestampBrasilia(2027, 1, 8, 10, 0));
  const res = await processarAlertasEmergenciaisPendentes({
    ghl: ghlMock,
    repo: repoMock,
    flags: { followupAtivo: true },
    dryRun: false,
    agora: sexta10h,
    resumirAlertaFn: async () => null,
  });

  assert.equal(res.canceladosOportunidadeEncerrada, 1);
  assert.equal(res.enviados, 0);
  assert.equal(enviados.length, 0);
  assert.deepEqual(statusMarcados[0], { id: 10, status: "cancelado", motivo: "oportunidade_encerrada" });
});

test("Trecho de alerta: limpa prefixo de áudio e preserva pergunta no final da transcrição", () => {
  const audio =
    "Audio Message.\nTranscription: Bom dia, tudo bem? A ideia é essa mesmo, porque o barro já foi tirado e agora é mais bater uma água mesmo e sugar aquela água suja, né? A ideia é essa mesmo. A gente vai jogando água com o nosso caminhão e o vácuo vai sugando aquela água suja e descartando ele mesmo. É dentro disso aí mesmo. Aí você consegue passar um valor aproximado para mim, então?";
  const formatado = formatarTrechoUltimaMensagem(audio);
  assert.ok(formatado.startsWith("[Áudio] Bom dia"));
  assert.ok(formatado.includes("Aí você consegue passar um valor aproximado para mim, então?"));
});

test("Alerta emergencial com resumo contextual IA: envia Resumo enxuto sem colar transcrição bruta", async () => {
  const enviados = [];
  const repoMock = {
    async listarAlertasProntos() {
      return [
        { id: 20, contact_id: "c_sid", opportunity_id: "opp_sid", tipo: "duvida_sem_resposta", resumo: "Pergunta em Orçamento Enviado" },
      ];
    },
    async marcarAlertaStatus() {},
  };
  const ghlMock = {
    locationId: "loc1",
    async getOpportunity() {
      return { id: "opp_sid", status: "open", pipelineStageId: "52dcf168-cc02-4406-88ed-63c6a7d701ba" };
    },
    async getRecentMessages() {
      return {
        messages: [
          { direction: "outbound", body: "Conseguimos ir com o caminhão a vácuo sim." },
          { direction: "inbound", body: "Audio Message.\nTranscription: Bom dia... Aí você consegue passar um valor aproximado para mim, então?" },
        ],
      };
    },
    async getContact() {
      return { firstName: "Sidinei", phone: "+55 19 98275-7373" };
    },
    async sendMessage(payload) {
      enviados.push(payload);
    },
  };

  const sexta10h = new Date(montarTimestampBrasilia(2027, 1, 8, 10, 0));
  const res = await processarAlertasEmergenciaisPendentes({
    ghl: ghlMock,
    repo: repoMock,
    flags: { followupAtivo: true, alertaDelayMinutos: 20 },
    dryRun: false,
    agora: sexta10h,
    resumirAlertaFn: async () =>
      "Confirmou que o barro já foi retirado e precisa apenas lavar e sugar a água suja com caminhão a vácuo; pediu um valor aproximado.",
  });

  assert.equal(res.enviados, 1);
  assert.equal(enviados.length, 1);
  assert.ok(enviados[0].message.includes("*Resumo:* Confirmou que o barro já foi retirado"));
  assert.ok(!enviados[0].message.includes("*Última mensagem:*"));
  assert.ok(!enviados[0].message.includes("Audio Message."));
});

test("Acionamento manual por tag 'chamar-bia' libera mesmo com sem-follow ou em revisaoHumana", () => {
  assert.equal(temTagChamarBia(["chamar-bia"]), true);
  assert.equal(temTagChamarBia(["Chamar-Bia", "sem-follow"]), true);
  assert.equal(temTagChamarBia(["google"]), false);

  const semForcar = avaliarTravasFollowup({
    etapaAtual: "revisaoHumana",
    ultimaDirecao: "outbound",
    tags: ["sem-follow"],
    forcarManual: false,
  });
  assert.equal(semForcar.liberado, false);

  const forcado = avaliarTravasFollowup({
    etapaAtual: "revisaoHumana",
    ultimaDirecao: "outbound",
    tags: ["chamar-bia", "sem-follow"],
    forcarManual: true,
  });
  assert.equal(forcado.liberado, true);

  const bloqueadoEquipe = avaliarTravasFollowup({
    etapaAtual: "orcamentoEnviado",
    ultimaDirecao: "outbound",
    tags: ["chamar-bia", "equipe"],
    forcarManual: true,
  });
  assert.equal(bloqueadoEquipe.liberado, false);
});

test("Pré-filtro de promessa da equipe: detecta promessas pendentes e ignora encerramentos/Bia", () => {
  assert.equal(
    parecePromessaRetornoEquipe({ direction: "outbound", body: "Vou pedir para o técnico ver e já te respondo" }),
    true
  );
  assert.equal(
    parecePromessaRetornoEquipe({ direction: "outbound", body: "Só um minutinho que já te passo o valor" }),
    true
  );
  assert.equal(
    parecePromessaRetornoEquipe({ direction: "outbound", body: "Combinado, ficamos à disposição!" }),
    false
  );
  assert.equal(
    parecePromessaRetornoEquipe({
      direction: "outbound",
      body: "*Bia - Atendimento:*\nOi, já te passo novidades!",
    }),
    false
  );
  assert.equal(
    parecePromessaRetornoEquipe({ direction: "inbound", body: "Já te respondo" }),
    false
  );
});

test("Alerta de promessa pendente: envia em Serviço Agendado se ninguém voltou; cancela se equipe mandou nova msg", async () => {
  const enviados = [];
  const statusMarcados = [];

  const repoMock = {
    async listarAlertasProntos() {
      return [
        {
          id: 31,
          contact_id: "c_agendado",
          opportunity_id: "opp_agendado",
          tipo: "promessa_equipe_pendente",
          resumo: "A equipe avisou que ia confirmar com o técnico e voltar com a resposta.",
          chave_dedup: "promessa:opp_agendado:m_promessa",
        },
        {
          id: 32,
          contact_id: "c_voltou",
          opportunity_id: "opp_voltou",
          tipo: "promessa_equipe_pendente",
          resumo: "A equipe avisou que ia verificar e retornar.",
          chave_dedup: "promessa:opp_voltou:m_promessa_2",
        },
      ];
    },
    async marcarAlertaStatus(id, status, motivo) {
      statusMarcados.push({ id, status, motivo });
    },
  };

  const ghlMock = {
    locationId: "loc1",
    async getOpportunity(oid) {
      // Serviço Agendado aberto NÃO deve cancelar o alerta!
      return { id: oid, status: "open", pipelineStageId: "2ce04cf4-077b-49f7-9105-ea59e261b506" };
    },
    async getRecentMessages(cid) {
      if (cid === "c_agendado") {
        return {
          messages: [
            { id: "m_promessa", direction: "outbound", body: "Vou ver com o técnico e já te respondo" },
          ],
        };
      }
      return {
        messages: [
          { id: "m_promessa_2", direction: "outbound", body: "Vou ver com o técnico e já te respondo" },
          { id: "m_nova", direction: "outbound", body: "Pronto! O técnico confirmou amanhã às 9h." },
        ],
      };
    },
    async getContact() {
      return { firstName: "Carlos", phone: "+55 19 99777-6666" };
    },
    async sendMessage(payload) {
      enviados.push(payload);
    },
  };

  const sexta10h = new Date(montarTimestampBrasilia(2027, 1, 8, 10, 0));
  const res = await processarAlertasEmergenciaisPendentes({
    ghl: ghlMock,
    repo: repoMock,
    flags: { followupAtivo: true, alertaPromessaMinutos: 60 },
    dryRun: false,
    agora: sexta10h,
  });

  assert.equal(res.enviados, 1);
  assert.equal(res.canceladosEquipeRespondeu, 1);
  assert.equal(enviados.length, 1);
  assert.ok(enviados[0].message.includes("RETORNO PROMETIDO PENDENTE"));
  assert.ok(enviados[0].message.includes("há mais de 60 min"));
  assert.deepEqual(statusMarcados[0], { id: 31, status: "enviado", motivo: "enviado_grupo_avisos" });
  assert.deepEqual(statusMarcados[1], { id: 32, status: "cancelado", motivo: "equipe_ja_respondeu" });
});

test("Radar de SLA: detecta resposta sem '?' em Serviço Agendado e promessa pendente sem disparar Bia", async () => {
  const agoraMs = montarTimestampBrasilia(2027, 1, 8, 15, 0);
  const ha30Min = new Date(agoraMs - 30 * 60 * 1000).toISOString();
  const ha75Min = new Date(agoraMs - 75 * 60 * 1000).toISOString();
  const agendados = [];
  const ignorados = [];

  const repoMock = {
    async listarAlertasProntos() {
      return [];
    },
    async obterFollowupEstado() {
      return null;
    },
    async existeAlertaPorChave() {
      return null;
    },
    async agendarAlertaEmergencial(payload) {
      agendados.push(payload);
    },
    async registrarAlertaIgnorado(payload) {
      ignorados.push(payload);
    },
  };

  const ghlMock = {
    locationId: "loc1",
    async getOpportunitiesByStage(_pid, stageId) {
      // Serviço Agendado: cliente respondeu sem '?' há 30 min
      if (stageId === "2ce04cf4-077b-49f7-9105-ea59e261b506") {
        return [{ id: "opp_sa", contactId: "c_sa", status: "open", updatedAt: ha30Min }];
      }
      // Novo Lead: atendente prometeu ver com técnico há 75 min
      if (stageId === "ccad8f3a-31cf-4829-9121-03862a62a31f") {
        return [{ id: "opp_nl", contactId: "c_nl", status: "open", updatedAt: ha75Min }];
      }
      return [];
    },
    async getContact(cid) {
      return { id: cid, firstName: cid === "c_sa" ? "Lillyan" : "Fernando", tags: ["google"] };
    },
    async getRecentMessages(cid) {
      if (cid === "c_sa") {
        return {
          messages: [
            { id: "m1", direction: "outbound", body: "Qual o endereço certinho?", dateAdded: ha75Min },
            { id: "m2", direction: "inbound", body: "Rua das Flores 120, Limeira", dateAdded: ha30Min },
          ],
        };
      }
      return {
        messages: [
          { id: "m3", direction: "inbound", body: "Vocês atendem cupim de solo?", dateAdded: ha75Min },
          { id: "m4", direction: "outbound", body: "Vou ver com o técnico e já te respondo", dateAdded: ha75Min },
        ],
      };
    },
  };

  const res = await executarRodadaFollowup({
    ghl: ghlMock,
    repo: repoMock,
    flags: {
      followupAtivo: true,
      followupMaxPorRodada: 5,
      alertaDelayMinutos: 20,
      alertaPromessaMinutos: 60,
      alertaJanelaMaximaHoras: 48,
    },
    dryRun: false,
    agora: new Date(agoraMs),
    avaliarPendenciaFn: async ({ direcaoUltima }) =>
      direcaoUltima === "inbound"
        ? {
            equipe_deve_responder: true,
            tipo_alerta: "cliente_aguardando_retorno",
            resumo_informal: "Passou o endereço certinho em Limeira e tá esperando confirmação.",
          }
        : {
            equipe_deve_responder: true,
            tipo_alerta: "promessa_equipe_pendente",
            resumo_informal: "A equipe avisou que ia ver com o técnico sobre cupim de solo e ainda não voltou.",
          },
  });

  assert.equal(res.slaAgendados, 2);
  assert.equal(res.slaPromessasDetectadas, 1);
  assert.equal(agendados.length, 2);
  assert.equal(agendados[0].tipo, "promessa_equipe_pendente");
  assert.equal(agendados[1].tipo, "cliente_aguardando_retorno");
  assert.equal(ignorados.length, 0);
});

test("Alerta emergencial: cancela se equipe respondeu depois da msg de origem e cliente só mandou 'Obrigado'", async () => {
  const enviados = [];
  const statusMarcados = [];

  const repoMock = {
    async listarAlertasProntos() {
      return [
        {
          id: 99,
          contact_id: "c_junior",
          opportunity_id: "opp_junior",
          tipo: "duvida_sem_resposta",
          resumo: "Achou valor caro",
          chave_dedup: "emerg:c_junior:m_audio_1333",
        },
      ];
    },
    async marcarAlertaStatus(id, status, motivo) {
      statusMarcados.push({ id, status, motivo });
    },
  };

  const ghlMock = {
    locationId: "loc1",
    async getOpportunity() {
      return { id: "opp_junior", status: "open" };
    },
    async getRecentMessages() {
      return {
        messages: [
          { id: "m_audio_1333", direction: "inbound", body: "Eles estão achando caro, te aviso, tá bom?" },
          { id: "m_eqp_1341", direction: "outbound", body: "Entendi, fico a disposição" },
          { id: "m_cli_1342", direction: "inbound", body: "Obrigado" },
        ],
      };
    },
    async sendMessage(payload) {
      enviados.push(payload);
    },
  };

  const terca14h = new Date(montarTimestampBrasilia(2027, 1, 5, 14, 0));
  const res = await processarAlertasEmergenciaisPendentes({
    ghl: ghlMock,
    repo: repoMock,
    flags: { followupAtivo: true, alertaDelayMinutos: 12 },
    dryRun: false,
    agora: terca14h,
  });

  assert.equal(res.canceladosEquipeRespondeu, 1);
  assert.equal(res.enviados, 0);
  assert.equal(enviados.length, 0);
  assert.deepEqual(statusMarcados[0], { id: 99, status: "cancelado", motivo: "equipe_ja_respondeu" });
});

test("Recesso de alertas: pausa até 03/01/2027 inclusive e retoma automaticamente em 04/01/2027", () => {
  assert.equal(alertasEstaoPausados(montarTimestampBrasilia(2026, 12, 24, 10, 0)), true);
  assert.equal(alertasEstaoPausados(montarTimestampBrasilia(2027, 1, 3, 23, 59)), true);
  assert.equal(alertasEstaoPausados(montarTimestampBrasilia(2027, 1, 4, 7, 30)), false);
});
