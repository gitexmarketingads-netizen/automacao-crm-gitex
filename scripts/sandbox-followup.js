import { gerarFollowupComIA, classificarRespostaFollowup } from "../lib/followup.js";
import { criarClienteGHL } from "../lib/ghl.js";
import { getClienteConfig } from "../lib/config.js";
import { prepararHistoricoParaIA } from "../lib/privacidade.js";

const CENARIOS_FOLLOWUP = [
  {
    id: "F1_orcamento_marido_t1",
    descricao: "Orçamento R$ 980 desratização — 'falarei com meu marido' (Toque 1)",
    esperado: "enviar_followup",
    contexto: {
      etapa_atual: "orcamentoEnviado",
      toque_numero: 1,
      nome_cliente: "Carla",
      servico: "Dedetização",
      praga: "Ratos",
      tipo_imovel: "Residência (Casa)",
      cidade: "Itu",
      valor_orcado: 980,
      horas_sem_resposta: 26,
      ultima_direcao: "outbound",
      data_atual_brasilia: "2026-12-17T10:00:00-03:00",
      periodo_dia_brasilia: "manha",
    },
    historico: [
      "[2026-12-16 13:10] CLIENTE: Casa resid. 3 dormitórios 2 banheiros área gourmet e quintal pequeno. Orçamento seria de quanto? Apareceu rato dentro de casa",
      "[2026-12-16 13:26] EQUIPE: Somos de Limeira, mas atendemos sua cidade. Para ratos trabalhamos com porta-iscas em locais estratégicos avaliados pelo técnico.",
      "[2026-12-16 13:26] EQUIPE: Valor R$980,00 com garantia de 04 meses",
      "[2026-12-16 13:28] CLIENTE: Falarei com meu marido e depois retorno. Obgd",
      "[2026-12-16 13:30] EQUIPE: Combinado, fico no aguardo",
    ],
  },
  {
    id: "F2_nome_estranho_wpp",
    descricao: "Nome de perfil estranho ('~Patt ✨') — filtro deve omitir nome + ZERO emoji",
    esperado: "enviar_followup",
    contexto: {
      etapa_atual: "orcamentoEnviado",
      toque_numero: 1,
      nome_cliente: "~Patt ✨",
      servico: "Dedetização",
      praga: "Geral / Preventivo",
      tipo_imovel: "Residência (Casa)",
      cidade: "Jundiaí",
      valor_orcado: 520,
      horas_sem_resposta: 30,
      ultima_direcao: "outbound",
      data_atual_brasilia: "2026-12-17T10:00:00-03:00",
      periodo_dia_brasilia: "manha",
    },
    historico: [
      "[2026-12-16 09:04] CLIENTE: Imóvel de 70m2 em Jundiaí, quero fazer antes da mudança. Baratas, escorpião, aranhas.",
      "[2026-12-16 09:16] EQUIPE: Custo da aplicação fica $520,00 podendo parcelar em 02x sem juros",
    ],
  },
  {
    id: "F3_novo_lead_triagem_t1",
    descricao: "Novo Lead travado na triagem — faltou metragem (Toque 1)",
    esperado: "enviar_followup",
    contexto: {
      etapa_atual: "novoLead",
      toque_numero: 1,
      nome_cliente: "Bruna",
      servico: "Dedetização",
      praga: "Pulga e Carrapatos",
      tipo_imovel: "Apartamento",
      cidade: "Piracicaba",
      valor_orcado: null,
      horas_sem_resposta: 18,
      ultima_direcao: "outbound",
      data_atual_brasilia: "2026-12-17T09:30:00-03:00",
      periodo_dia_brasilia: "manha",
    },
    historico: [
      "[2026-12-16 15:28] CLIENTE: Estou com problema de carrapatos no apartamento em Piracicaba",
      "[2026-12-16 15:35] EQUIPE: Entendi! Qual a metragem aproximada do apartamento pra eu montar o orçamento certinho pra você?",
      "[2026-12-16 15:40] CLIENTE: No momento estou no trabalho, mais tarde eu vejo certinho e te passo",
      "[2026-12-16 15:42] EQUIPE: Tranquilo Bruna, fico no aguardo!",
    ],
  },
  {
    id: "F4_b2b_clinica_pdf_sem_valor",
    descricao: "B2B Clínica — PDF enviado sem valor no texto (NÃO pode inventar preço)",
    esperado: "enviar_followup",
    contexto: {
      etapa_atual: "orcamentoEnviado",
      toque_numero: 1,
      nome_cliente: "Patrícia",
      servico: "Dedetização",
      praga: "Geral / Preventivo",
      tipo_imovel: "Comércio / Empresa",
      cidade: "Amparo",
      valor_orcado: null,
      horas_sem_resposta: 50,
      ultima_direcao: "outbound",
      data_atual_brasilia: "2026-12-17T10:15:00-03:00",
      periodo_dia_brasilia: "manha",
    },
    historico: [
      "[2026-12-15 11:19] EQUIPE: Quais dados da clínica pra montar orçamento formalizado?",
      "[2026-12-15 11:20] CLIENTE: [CNPJ] Clínica Saúde Amparo - [CEP]",
      "[2026-12-15 11:49] EQUIPE: [mídia sem texto] [1 anexo(s)]",
      "[2026-12-15 11:50] EQUIPE: Enviei a proposta formalizada em PDF certinho, qualquer coisa me avisa!",
    ],
  },
  {
    id: "F5_orcamento_toque3_breakup",
    descricao: "Toque 3 (Breakup) após 6 dias sem retorno",
    esperado: "enviar_followup",
    contexto: {
      etapa_atual: "orcamentoEnviado",
      toque_numero: 3,
      nome_cliente: "Fernanda",
      servico: "Dedetização",
      praga: "Barata de Esgoto",
      tipo_imovel: "Residência (Casa)",
      cidade: "Limeira",
      valor_orcado: 470,
      horas_sem_resposta: 144,
      ultima_direcao: "outbound",
      data_atual_brasilia: "2026-12-17T15:00:00-03:00",
      periodo_dia_brasilia: "tarde",
    },
    historico: [
      "[2026-12-11 14:14] EQUIPE: Custo da dedetização fica $470,00 podendo parcelar em 02x sem juros ou a vista tem 05% de desconto",
      "[2026-12-12 14:30] EQUIPE: *Bia - Atendimento:*\nOi Fernanda, boa tarde! Conseguiu ver o orçamento da dedetização?",
      "[2026-12-14 10:15] EQUIPE: *Bia - Atendimento:*\nOi Fernanda, bom dia! Ficou alguma dúvida sobre a garantia ou o valor? Se tiver outro orçamento podemos conversar também.",
    ],
  },
  {
    id: "F6_trava_cliente_aguardando",
    descricao: "TRAVA DETERMINÍSTICA: Última msg foi do CLIENTE",
    esperado: "alertar_equipe_cliente_aguardando",
    contexto: {
      etapa_atual: "orcamentoEnviado",
      toque_numero: 1,
      nome_cliente: "Ricardo",
      horas_sem_resposta: 16,
      ultima_direcao: "inbound",
      data_atual_brasilia: "2026-12-17T10:00:00-03:00",
      periodo_dia_brasilia: "manha",
    },
    historico: [
      "[2026-12-16 16:00] EQUIPE: Fica R$ 480,00 com garantia de 4 meses.",
      "[2026-12-16 17:45] CLIENTE: Fechou, quais horários vocês têm disponíveis amanhã?",
    ],
  },
  {
    id: "F7_trava_data_futura",
    descricao: "TRAVA IA: Cliente pediu retorno só após dia 22 — deve retornar aguardar_data + retomar_em_data",
    esperado: "aguardar_data",
    contexto: {
      etapa_atual: "orcamentoEnviado",
      toque_numero: 1,
      nome_cliente: "Eduardo",
      servico: "Descupinização",
      praga: "Cupim",
      tipo_imovel: "Residência (Casa)",
      cidade: "Sumaré",
      valor_orcado: 1200,
      horas_sem_resposta: 26,
      ultima_direcao: "outbound",
      data_atual_brasilia: "2026-12-17T10:00:00-03:00",
      periodo_dia_brasilia: "manha",
    },
    historico: [
      "[2026-12-16 08:10] EQUIPE: O tratamento completo contra cupim fica R$ 1.200,00.",
      "[2026-12-16 08:25] CLIENTE: Legal! Estou viajando agora, me chama só depois do dia 22 pra gente agendar, por favor.",
      "[2026-12-16 08:27] EQUIPE: Combinado Eduardo, boa viagem!",
    ],
  },
];

const CENARIOS_RESPOSTA = [
  {
    id: "R1_ramoA_reagendamento",
    descricao: "Ramo A: Cliente pediu para chamar após dia 22",
    esperadoRamo: "reagendamento",
    esperadoResponder: true,
    etapaAtual: "orcamentoEnviado",
    nomeCliente: "Carla",
    ultimoFollowupEnviado:
      "*Bia - Atendimento:*\nOi Carla, bom dia! Passando só para saber se você conseguiu conversar com seu marido sobre a desratização.",
    mensagemCliente: "Oi Bia, a gente vai viajar hoje e só volta dia 22, pode me chamar depois dessa data?",
  },
  {
    id: "R2_ramoB_confirmou_agendamento",
    descricao: "Ramo B: Cliente já agendou com a Kauany",
    esperadoRamo: "confirmou_agendamento",
    esperadoResponder: true,
    etapaAtual: "orcamentoEnviado",
    nomeCliente: "Marcos",
    ultimoFollowupEnviado:
      "*Bia - Atendimento:*\nOi Marcos, bom dia! Conseguiu ver o orçamento da dedetização antes da mudança?",
    mensagemCliente: "Oi! Já fechei com a Kauany ontem sim, ficou marcado pra sexta às 14h",
  },
  {
    id: "R3_ramoC_desistiu_concorrente",
    descricao: "Ramo C: Cliente fechou com outra empresa",
    esperadoRamo: "desistiu_resolveu",
    esperadoResponder: true,
    etapaAtual: "orcamentoEnviado",
    nomeCliente: "Sérgio",
    ultimoFollowupEnviado:
      "*Bia - Atendimento:*\nOi Sérgio, bom dia! Passando pra saber se ainda precisa do limpa fossa em Rio Claro.",
    mensagemCliente: "Obrigado Bia, mas acabei fechando com uma empresa aqui da minha cidade que saiu mais em conta",
  },
  {
    id: "R4_ramoD_duvida_comercial_silencio",
    descricao: "Ramo D (Conservador): Negociação de preço + dúvida de pets -> SILÊNCIO da Bia",
    esperadoRamo: "duvida_humano",
    esperadoResponder: false,
    etapaAtual: "orcamentoEnviado",
    nomeCliente: "Juliana",
    ultimoFollowupEnviado:
      "*Bia - Atendimento:*\nOi Juliana, boa tarde! Conseguiu ver o orçamento da dedetização?",
    mensagemCliente: "Consegue fazer por R$ 420 no Pix? E meus dois cachorros precisam sair por quantas horas?",
  },
  {
    id: "R5_ramoD_quer_agendar_agora_silencio",
    descricao: "Ramo D (Conservador): Cliente quer agendar agora -> SILÊNCIO da Bia (equipe assume)",
    esperadoRamo: "duvida_humano",
    esperadoResponder: false,
    etapaAtual: "orcamentoEnviado",
    nomeCliente: "Gabriel",
    ultimoFollowupEnviado:
      "*Bia - Atendimento:*\nOi Gabriel, bom dia! Conseguiu ver o orçamento das baratas na porta do banheiro?",
    mensagemCliente: "Quero fechar sim! Vocês têm horário amanhã às 9h?",
  },
];

async function rodarFollowupsSinteticos() {
  console.log("=================================================================");
  console.log("  PARTE 1 — DISPARO DE FOLLOW-UP (*Bia - Atendimento:*)          ");
  console.log("=================================================================\n");

  let acertos = 0;
  for (const c of CENARIOS_FOLLOWUP) {
    const res = await gerarFollowupComIA({
      historicoLinhas: c.historico,
      contexto: c.contexto,
      validarHorarioComercial: false,
    });
    const ok = res.decisao.acao_recomendada === c.esperado;
    const temEmoji = res.decisao.mensagem_sugerida
      ? /[\p{Extended_Pictographic}\p{Emoji_Presentation}]/u.test(res.decisao.mensagem_sugerida)
      : false;
    if (ok && !temEmoji) acertos++;

    console.log(`[${ok && !temEmoji ? "OK" : "ATENCAO"}] ${c.id} — ${c.descricao}`);
    console.log(`  Ação: ${res.decisao.acao_recomendada} (esperado: ${c.esperado}) | nomeUsado=${res.nomeUsado ?? "null"} | retomar_em=${res.decisao.retomar_em_data ?? "-"}`);
    if (res.decisao.mensagem_sugerida) {
      console.log(`  Mensagem (emoji=${temEmoji}):\n${res.decisao.mensagem_sugerida.split("\n").map((l) => `    ${l}`).join("\n")}`);
    } else {
      console.log(`  Motivo: ${res.decisao.motivo_decisao}`);
    }
    console.log("");
  }
  console.log(`Resumo Parte 1: ${acertos}/${CENARIOS_FOLLOWUP.length} aprovados.\n`);
}

async function rodarRespostasSinteticas() {
  console.log("=================================================================");
  console.log("  PARTE 2 — RESPOSTAS DO CLIENTE (4 RAMOS — MODO CONSERVADOR)    ");
  console.log("=================================================================\n");

  let acertos = 0;
  for (const c of CENARIOS_RESPOSTA) {
    const res = await classificarRespostaFollowup({
      ultimoFollowupEnviado: c.ultimoFollowupEnviado,
      mensagemCliente: c.mensagemCliente,
      etapaAtual: c.etapaAtual,
      nomeCliente: c.nomeCliente,
      dataAtualBrasilia: "2026-12-17T10:00:00-03:00",
    });
    const ok =
      res.decisao.ramo === c.esperadoRamo &&
      res.decisao.deve_responder === c.esperadoResponder;
    if (ok) acertos++;

    console.log(`[${ok ? "OK" : "ATENCAO"}] ${c.id} — ${c.descricao}`);
    console.log(`  Cliente  : "${c.mensagemCliente}"`);
    console.log(`  Ramo     : ${res.decisao.ramo} (conf=${res.decisao.confianca}) | responder=${res.decisao.deve_responder} | retomar=${res.decisao.retomar_em_data ?? "-"} | perda=${res.decisao.motivo_perda ?? "-"}`);
    if (res.decisao.mensagem_resposta) {
      console.log(`  Resposta:\n${res.decisao.mensagem_resposta.split("\n").map((l) => `    ${l}`).join("\n")}`);
    } else {
      console.log(`  Silêncio da Bia -> Nota interna: ${res.decisao.nota_interna || "-"}`);
    }
    console.log("");
  }
  console.log(`Resumo Parte 2: ${acertos}/${CENARIOS_RESPOSTA.length} aprovados.\n`);
}

async function rodarReais(limite = 4) {
  console.log("=================================================================");
  console.log("  PARTE 3 — CONVERSAS REAIS GHL (SOMENTE LEITURA, ZERO ENVIO)    ");
  console.log("=================================================================\n");

  const config = getClienteConfig();
  const ghl = criarClienteGHL();

  const opps = await ghl.getOpportunitiesByStage(
    config.ghl.pipelineId,
    config.ghl.etapas.orcamentoEnviado
  );
  const abertas = opps.filter((o) => o.status === "open").slice(0, limite);

  for (let i = 0; i < abertas.length; i++) {
    const opp = abertas[i];
    const cid = opp.contactId || opp.contact?.id;
    if (!cid) continue;

    const contact = await ghl.getContact(cid);
    const { messages } = await ghl.getRecentMessages(cid, 25);
    const reais = messages.filter(
      (m) =>
        ["inbound", "outbound"].includes(m.direction) &&
        !String(m.messageType || m.type || "").startsWith("TYPE_ACTIVITY_")
    );
    const ultima = reais[reais.length - 1];
    const ultimaDirecao = ultima?.direction || "outbound";
    const horasSemResposta = ultima?.dateAdded
      ? Math.round((Date.now() - Date.parse(ultima.dateAdded)) / (1000 * 60 * 60))
      : 0;

    const historicoLinhas = prepararHistoricoParaIA(reais, 18);
    const res = await gerarFollowupComIA({
      historicoLinhas,
      contexto: {
        etapa_atual: "orcamentoEnviado",
        toque_numero: 1,
        nome_cliente: contact.firstName || null,
        valor_orcado: Number(opp.monetaryValue) > 0 ? Number(opp.monetaryValue) : null,
        horas_sem_resposta: horasSemResposta,
        ultima_direcao: ultimaDirecao,
        tags: contact.tags || [],
      },
      validarHorarioComercial: false,
    });

    console.log(`--- Caso Real #${i + 1} | valor=${opp.monetaryValue || 0} | sem_resp=${horasSemResposta}h | ult=${ultimaDirecao} | nomeUsado=${res.nomeUsado ?? "null"} ---`);
    console.log(`  Ação: ${res.decisao.acao_recomendada} | enviar=${res.decisao.deve_enviar}`);
    if (res.decisao.mensagem_sugerida) {
      console.log(`  Mensagem:\n${res.decisao.mensagem_sugerida.split("\n").map((l) => `    ${l}`).join("\n")}`);
    } else {
      console.log(`  Motivo: ${res.decisao.motivo_decisao}`);
    }
    console.log("");
  }
}

async function main() {
  const args = process.argv.slice(2);
  const somenteReais = args.includes("--reais");
  const somenteSinteticos = args.includes("--sinteticos");
  const limiteArg = args.find((a) => /^\d+$/.test(a));
  const limiteReais = limiteArg ? Math.max(1, Math.min(12, Number(limiteArg))) : 4;

  if (!somenteReais) {
    await rodarFollowupsSinteticos();
    await rodarRespostasSinteticas();
  }
  if (!somenteSinteticos) {
    await rodarReais(limiteReais);
  }
}

main().catch((err) => {
  console.error("Erro na sandbox de follow-up:", err);
  process.exit(1);
});
