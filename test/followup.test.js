import test from "node:test";
import assert from "node:assert/strict";
import {
  ajustarDataParaJanelaComercial,
  calcularHorasUteisEntre,
  estaDentroJanelaComercial,
  montarTimestampBrasilia,
} from "../lib/followup-relogio.js";
import {
  calcularAncoraHumana,
  decidirProximoPassoFollowup,
  ehFechamentoCurtoCliente,
  ehPerguntaCliente,
  extrairBlocoUltimasMensagensCliente,
  processarAlertasEmergenciaisPendentes,
  temTagChamarBia,
} from "../lib/followup-motor.js";
import {
  avaliarTravasFollowup,
  formatarMensagemBia,
  sanitizarNomeParaSaudacao,
  stripEmojis,
} from "../lib/followup.js";

test("Relógio útil: congela à noite, sábado após 12h e domingo inteiro", () => {
  // Sexta 2026-12-18 17:00 até Segunda 2026-12-21 09:00
  // Sexta: 17h-18h = 1h | Sábado: 08h-12h = 4h | Domingo: 0h | Segunda: 08h-09h = 1h => Total = 6h úteis
  const inicio = montarTimestampBrasilia(2026, 12, 18, 17, 0);
  const fim = montarTimestampBrasilia(2026, 12, 21, 9, 0);
  const horas = calcularHorasUteisEntre(inicio, fim);
  assert.equal(horas, 6);

  assert.equal(estaDentroJanelaComercial(montarTimestampBrasilia(2026, 12, 19, 10, 0)), true); // Sáb 10h
  assert.equal(estaDentroJanelaComercial(montarTimestampBrasilia(2026, 12, 19, 13, 0)), false); // Sáb 13h
  assert.equal(estaDentroJanelaComercial(montarTimestampBrasilia(2026, 12, 20, 10, 0)), false); // Dom 10h
});

test("Reagendamento: data em domingo (2026-12-20) avança para segunda 08:30 de Brasília", () => {
  const iso = ajustarDataParaJanelaComercial("2026-12-20", 9);
  assert.ok(iso);
  // 2026-12-21 08:30 GMT-03:00 === 2026-12-21T11:30:00.000Z
  assert.equal(iso, "2026-12-21T11:30:00.000Z");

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

  const sexta10h = new Date(montarTimestampBrasilia(2026, 12, 18, 10, 0));
  const res = await processarAlertasEmergenciaisPendentes({
    ghl: ghlMock,
    repo: repoMock,
    flags: { followupAtivo: true },
    dryRun: false,
    agora: sexta10h,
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
  const umDiaUtilDepois = montarTimestampBrasilia(2026, 12, 18, 12, 1); // +10h úteis

  const bloqueado = decidirProximoPassoFollowup({
    stageChave: "orcamentoEnviado",
    horasUteis: 45, // lead antigo do backlog (> 30h do Toque 2)
    estadoAtual: { status: "ativo", toques_enviados: 1, ultimo_toque_em: new Date(t1Ms).toISOString() },
    agoraMs: vinteMinDepois,
  });
  assert.equal(bloqueado.acao, "aguardar_intervalo_toque");

  const liberado = decidirProximoPassoFollowup({
    stageChave: "orcamentoEnviado",
    horasUteis: 55,
    estadoAtual: { status: "ativo", toques_enviados: 1, ultimo_toque_em: new Date(t1Ms).toISOString() },
    agoraMs: umDiaUtilDepois,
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

  const sexta10h = new Date(montarTimestampBrasilia(2026, 12, 18, 10, 0));
  const res = await processarAlertasEmergenciaisPendentes({
    ghl: ghlMock,
    repo: repoMock,
    flags: { followupAtivo: true },
    dryRun: false,
    agora: sexta10h,
  });

  assert.equal(res.canceladosOportunidadeEncerrada, 1);
  assert.equal(res.enviados, 0);
  assert.equal(enviados.length, 0);
  assert.deepEqual(statusMarcados[0], { id: 10, status: "cancelado", motivo: "oportunidade_encerrada" });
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
