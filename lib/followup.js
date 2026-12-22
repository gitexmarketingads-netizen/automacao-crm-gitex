import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { nomePerfilPareceEstranho } from "./privacidade.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, "..");

export const ASSINATURA_BIA = "*Bia - Atendimento:*";

const DEFAULT_GEMINI_MODELS = [
  "gemini-2.5-flash",
  "gemini-3-flash-preview",
  "gemini-2.5-flash-lite",
];

const ETAPAS_ELEGIVEIS_FOLLOWUP = new Set(["novoLead", "orcamentoEnviado"]);
const TAGS_BLOQUEIO_FOLLOWUP = new Set([
  "ignorar",
  "equipe",
  "vaga-emprego",
  "sem-follow",
  "sem-followup",
  "nao-enviar-followup",
]);

const ACOES_VALIDAS = new Set([
  "enviar_followup",
  "alertar_equipe_cliente_aguardando",
  "aguardar_data",
  "nao_enviar_encerrado",
  "revisao_humana",
]);

const RAMOS_RESPOSTA_VALIDOS = new Set([
  "reagendamento",
  "confirmou_agendamento",
  "desistiu_resolveu",
  "duvida_humano",
]);

let cachedPromptFollowup = null;

export function getPromptFollowup() {
  if (!cachedPromptFollowup) {
    cachedPromptFollowup = fs.readFileSync(
      path.join(ROOT_DIR, "PROMPT_FOLLOWUP.md"),
      "utf8"
    );
  }
  return cachedPromptFollowup;
}

/**
 * Remove qualquer emoji, variation selector ou símbolo pictográfico.
 */
export function stripEmojis(texto) {
  if (!texto || typeof texto !== "string") return "";
  return texto
    .replace(/[\p{Extended_Pictographic}\p{Emoji_Presentation}\uFE0E\uFE0F\u200D]/gu, "")
    .replace(/[ \t]{2,}/g, " ")
    .replace(/ *\n */g, "\n")
    .trim();
}

/**
 * Filtra nomes estranhos de perfil de WhatsApp (emojis, números, símbolos, apelidos curtos/genéricos).
 * Retorna apenas o primeiro nome limpo ou null.
 */
export function sanitizarNomeParaSaudacao(nome) {
  if (!nome || typeof nome !== "string") return null;
  const limpo = nome.trim();
  if (!limpo || nomePerfilPareceEstranho(limpo, "")) return null;

  const primeiro = limpo.split(/\s+/)[0] || "";
  if (primeiro.length < 3 || primeiro.length > 25) return null;
  if (!/^[A-Za-zÀ-ÖØ-öø-ÿ'-]+$/.test(primeiro)) return null;

  // Bloqueia palavras genéricas ou prefixos que não são primeiro nome humano
  if (/^(dra?|sr|sra|seu|dona|casa|loja|clinica|clínica|empresa|adm|contato|whatsapp|whats|orcamento|orçamento|gitex|patt)$/i.test(primeiro)) {
    return null;
  }

  return primeiro.charAt(0).toLocaleUpperCase("pt-BR") + primeiro.slice(1).toLocaleLowerCase("pt-BR");
}

/**
 * Garante o formato padrão:
 * *Bia - Atendimento:*
 * <mensagem limpa sem emojis>
 */
export function formatarMensagemBia(corpoBruto) {
  if (!corpoBruto || typeof corpoBruto !== "string") return null;
  let corpo = stripEmojis(corpoBruto);
  // Remove caso o modelo tenha repetido a assinatura no início
  corpo = corpo.replace(/^\*?bia\s*[-–—]?\s*atendimento\s*:?\*?:?\s*\n?/i, "").trim();
  if (!corpo) return null;
  return `${ASSINATURA_BIA}\n${corpo.slice(0, 560)}`;
}

function parseJsonSeguro(texto) {
  if (!texto || typeof texto !== "string") return null;
  const limpo = texto
    .trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();
  try {
    return JSON.parse(limpo);
  } catch {
    const match = limpo.match(/\{[\s\S]*\}/);
    if (!match) return null;
    try {
      return JSON.parse(match[0]);
    } catch {
      return null;
    }
  }
}

export function obterPeriodoBrasilia(date = new Date()) {
  const parts = new Intl.DateTimeFormat("pt-BR", {
    timeZone: "America/Sao_Paulo",
    hour: "2-digit",
    minute: "2-digit",
    weekday: "short",
    hour12: false,
  }).formatToParts(date);

  const hora = Number(parts.find((p) => p.type === "hour")?.value || 10);
  const minuto = Number(parts.find((p) => p.type === "minute")?.value || 0);
  const diaSemana = (parts.find((p) => p.type === "weekday")?.value || "").toLowerCase();

  let periodo = "manha";
  if (hora >= 12 && hora < 18) periodo = "tarde";
  else if (hora >= 18 || hora < 6) periodo = "noite";

  const ehDomingo = diaSemana.startsWith("dom");
  const ehSabado = diaSemana.startsWith("sáb") || diaSemana.startsWith("sab");
  const minutosDoDia = hora * 60 + minuto;

  const dentroHorarioComercial = ehDomingo
    ? false
    : ehSabado
      ? minutosDoDia >= 8 * 60 && minutosDoDia <= 12 * 60
      : minutosDoDia >= 8 * 60 && minutosDoDia <= 18 * 60;

  return {
    hora,
    minuto,
    diaSemana,
    periodo,
    dentroHorarioComercial,
    dataAtualBrasilia:
      new Intl.DateTimeFormat("sv-SE", {
        timeZone: "America/Sao_Paulo",
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
      })
        .format(date)
        .replace(" ", "T") + ":00-03:00",
  };
}

/**
 * Travas determinísticas executadas ANTES de chamar a IA.
 */
export function avaliarTravasFollowup({
  etapaAtual,
  ultimaDirecao,
  tags = [],
  validarHorarioComercial = false,
  forcarManual = false,
  agora = new Date(),
}) {
  const tagsNorm = (tags || []).map((t) => String(t).trim().toLowerCase());
  const bloqueiosEfetivos = forcarManual
    ? new Set(["ignorar", "equipe", "vaga-emprego"])
    : TAGS_BLOQUEIO_FOLLOWUP;
  const tagBloqueio = tagsNorm.find((t) => bloqueiosEfetivos.has(t));
  if (tagBloqueio) {
    return {
      liberado: false,
      decisaoLocal: {
        deve_enviar: false,
        acao_recomendada: "nao_enviar_encerrado",
        motivo_decisao: `Bloqueado por trava de tag de exclusão (${tagBloqueio}).`,
        estrategia: "trava_tag_exclusao",
        mensagem_sugerida: null,
        retomar_em_data: null,
        risco_alucinacao: "baixo",
        proxima_verificacao_horas: null,
      },
    };
  }

  if (!forcarManual && !ETAPAS_ELEGIVEIS_FOLLOWUP.has(etapaAtual)) {
    return {
      liberado: false,
      decisaoLocal: {
        deve_enviar: false,
        acao_recomendada: "nao_enviar_encerrado",
        motivo_decisao: `Bloqueado por trava de etapa: "${etapaAtual}" não é elegível para follow-up.`,
        estrategia: "trava_etapa",
        mensagem_sugerida: null,
        retomar_em_data: null,
        risco_alucinacao: "baixo",
        proxima_verificacao_horas: null,
      },
    };
  }

  if (!forcarManual && ultimaDirecao === "inbound") {
    return {
      liberado: false,
      decisaoLocal: {
        deve_enviar: false,
        acao_recomendada: "alertar_equipe_cliente_aguardando",
        motivo_decisao:
          "Trava de ouro: a última mensagem da conversa foi do CLIENTE. Não enviar follow-up; equipe deve responder.",
        estrategia: "trava_cliente_aguardando",
        mensagem_sugerida: null,
        retomar_em_data: null,
        risco_alucinacao: "baixo",
        proxima_verificacao_horas: 2,
      },
    };
  }

  if (validarHorarioComercial) {
    const tempo = obterPeriodoBrasilia(agora);
    if (!tempo.dentroHorarioComercial) {
      return {
        liberado: false,
        decisaoLocal: {
          deve_enviar: false,
          acao_recomendada: "aguardar_data",
          motivo_decisao: `Fora da janela comercial (${tempo.diaSemana} ${String(tempo.hora).padStart(2, "0")}:${String(tempo.minuto).padStart(2, "0")}).`,
          estrategia: "trava_horario_comercial",
          mensagem_sugerida: null,
          retomar_em_data: null,
          risco_alucinacao: "baixo",
          proxima_verificacao_horas: 12,
        },
      };
    }
  }

  return { liberado: true, decisaoLocal: null };
}

function validarDecisaoFollowup(bruta) {
  const deveEnviar = Boolean(bruta?.deve_enviar);
  const acao = ACOES_VALIDAS.has(bruta?.acao_recomendada)
    ? bruta.acao_recomendada
    : deveEnviar
      ? "enviar_followup"
      : "nao_enviar_encerrado";

  const mensagemFormatada = deveEnviar ? formatarMensagemBia(bruta?.mensagem_sugerida) : null;

  const retomarEmData =
    typeof bruta?.retomar_em_data === "string" && /^\d{4}-\d{2}-\d{2}$/.test(bruta.retomar_em_data.trim())
      ? bruta.retomar_em_data.trim()
      : null;

  return {
    deve_enviar: Boolean(deveEnviar && mensagemFormatada),
    acao_recomendada: deveEnviar && mensagemFormatada ? "enviar_followup" : acao,
    motivo_decisao:
      typeof bruta?.motivo_decisao === "string" && bruta.motivo_decisao.trim()
        ? bruta.motivo_decisao.trim().slice(0, 400)
        : "Análise de follow-up concluída.",
    estrategia:
      typeof bruta?.estrategia === "string" && bruta.estrategia.trim()
        ? bruta.estrategia.trim().slice(0, 80)
        : "indefinida",
    mensagem_sugerida: mensagemFormatada,
    retomar_em_data: retomarEmData,
    risco_alucinacao: ["baixo", "medio", "alto"].includes(bruta?.risco_alucinacao)
      ? bruta.risco_alucinacao
      : "baixo",
    proxima_verificacao_horas:
      typeof bruta?.proxima_verificacao_horas === "number" &&
      Number.isFinite(bruta.proxima_verificacao_horas)
        ? Math.max(1, Math.min(240, Math.round(bruta.proxima_verificacao_horas)))
        : null,
  };
}

async function chamarGeminiJson({ apiKey, model, systemPrompt, userPrompt, temperature = 0.3 }) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 25_000);
  try {
    const res = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`,
      {
        method: "POST",
        headers: {
          "x-goog-api-key": apiKey.trim(),
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: systemPrompt }] },
          contents: [{ role: "user", parts: [{ text: userPrompt }] }],
          generationConfig: {
            temperature,
            responseMimeType: "application/json",
          },
        }),
        signal: controller.signal,
      }
    );

    const text = await res.text();
    if (!res.ok) {
      const err = new Error(`Gemini (${model}) HTTP ${res.status}: ${text.slice(0, 200)}`);
      err.status = res.status;
      throw err;
    }

    const data = JSON.parse(text);
    const out = data?.candidates?.[0]?.content?.parts?.[0]?.text || "";
    const parsed = parseJsonSeguro(out);
    if (!parsed) throw new Error(`Gemini (${model}) retornou JSON inválido.`);
    return { parsed, provider: "gemini", model };
  } finally {
    clearTimeout(timeout);
  }
}

export async function executarComFallbackGemini({ systemPrompt, userPrompt, temperature = 0.3 }) {
  const geminiKey = process.env.GEMINI_API_KEY;
  if (!geminiKey) {
    throw new Error("GEMINI_API_KEY não configurada no ambiente.");
  }

  const preferred = process.env.GEMINI_FOLLOWUP_MODEL?.trim() || process.env.GEMINI_MODEL?.trim();
  const models = preferred
    ? [preferred, ...DEFAULT_GEMINI_MODELS.filter((m) => m !== preferred)]
    : DEFAULT_GEMINI_MODELS;

  const erros = [];
  for (const model of models) {
    try {
      return await chamarGeminiJson({
        apiKey: geminiKey,
        model,
        systemPrompt,
        userPrompt,
        temperature,
      });
    } catch (err) {
      erros.push(err.message);
    }
  }

  throw new Error(`Falha ao chamar Gemini: ${erros.join(" | ")}`);
}

export async function gerarFollowupComIA({
  historicoLinhas,
  contexto,
  validarHorarioComercial = false,
  forcarManual = false,
  agora = new Date(),
}) {
  const trava = avaliarTravasFollowup({
    etapaAtual: contexto.etapa_atual,
    ultimaDirecao: contexto.ultima_direcao,
    tags: contexto.tags || [],
    validarHorarioComercial,
    forcarManual,
    agora,
  });

  if (!trava.liberado) {
    return {
      decisao: trava.decisaoLocal,
      provider: "trava_deterministica",
      model: null,
    };
  }

  const tempo = obterPeriodoBrasilia(agora);
  const nomeSeguro = sanitizarNomeParaSaudacao(contexto.nome_cliente);

  const contextoCompleto = {
    data_atual_brasilia: contexto.data_atual_brasilia || tempo.dataAtualBrasilia,
    periodo_dia_brasilia: contexto.periodo_dia_brasilia || tempo.periodo,
    ...contexto,
    nome_cliente: nomeSeguro,
  };

  const systemPrompt = getPromptFollowup();
  const userPrompt = [
    "### Contexto do Lead e do Toque",
    JSON.stringify(contextoCompleto, null, 2),
    "",
    "### Histórico cronológico da conversa",
    historicoLinhas.join("\n"),
    "",
    "Responda EXCLUSIVAMENTE com o JSON estruturado conforme as regras.",
  ].join("\n");

  const res = await executarComFallbackGemini({
    systemPrompt,
    userPrompt,
    temperature: 0.35,
  });

  return {
    decisao: validarDecisaoFollowup(res.parsed),
    nomeUsado: nomeSeguro,
    provider: res.provider,
    model: res.model,
  };
}

const PROMPT_CLASSIFICADOR_RESPOSTA = `# Classificador de Resposta ao Follow-up — *Bia - Atendimento:* (GITEX Limeira)

Você é a **Bia**, assistente de atendimento da GITEX Limeira. Um cliente acabou de responder ao seu follow-up.
Classifique a resposta em EXATAMENTE UM dos 4 ramos abaixo e decida se a Bia deve responder (sempre SEM EMOJIS, tom leve e humano, sem repetir a assinatura *Bia - Atendimento:*):

1. **"reagendamento" (Ramo A):** cliente pediu para falar depois, vai conversar com marido/esposa/sócio, está viajando ou deu uma previsão futura ("só semana que vem", "amanhã te falo", "depois do dia 22").
   - Bia responde confirmando educadamente que anotou no sistema para a equipe e volta a falar na data/período combinado.
2. **"confirmou_agendamento" (Ramo B):** cliente disse que já fechou/agendou com a Dayane, Kauany ou Rodrigo, ou que o técnico já foi/está marcado.
   - Bia responde de forma positiva ("Ah que ótimo! Então a equipe ainda não havia atualizado aqui no sistema, vou deixar certinho registrado.") sem inventar horário.
3. **"desistiu_resolveu" (Ramo C):** cliente disse claramente que não vai fazer, desistiu, já resolveu ou fechou com outro concorrente.
   - Bia agradece educadamente e deixa a porta aberta para o futuro. Preencha "motivo_perda": "Preço / Concorrência" se citou preço/concorrente, senão "Desistiu / Outro Motivo".
4. **"duvida_humano" (Ramo D — Modo Conservador):** cliente fez pergunta técnica/comercial (preço, desconto, pets, produto, horário disponível agora, pedido para agendar imediatamente, reclamação/crítica) ou a intenção não está 100% clara.
   - **REGRA DE OURO:** defina "deve_responder": false e "mensagem_resposta": null (silêncio total da Bia para a equipe humana responder no WhatsApp!).

Defina também "alerta_emergencial" (use APENAS quando a equipe realmente precisa agir se não responder em 20 min):
- "quer_fechar_agora": cliente quer fechar ou pediu horário/agendamento imediato.
- "urgencia_real": relato urgente de praga/serviço (escorpião em casa, rato em comércio, fossa/entupimento crítico, precisa para hoje).
- "reclamacao_crise": reclamação de atendimento, atraso, retorno de praga na garantia ou insatisfação forte.
- "duvida_sem_resposta": cliente fez uma pergunta/dúvida técnica ou comercial clara que exige retorno da equipe humana. NUNCA use para agradecimentos ("muito obrigada", "obrigado", "ok"), despedidas, desistências ("já resolvi", "já finalizei") ou mensagens ambíguas sem pergunta.
- null: todos os demais casos (agradecimento simples, mensagem ambígua sem pergunta, reagendamento simples, desistência educada).

Retorne EXCLUSIVAMENTE JSON válido:
{
  "ramo": "reagendamento",
  "confianca": 0.94,
  "deve_responder": true,
  "mensagem_resposta": "Ah sim, perfeito! Deixarei anotado aqui no sistema e volto a falar com você na semana que vem.",
  "retomar_em_data": "2026-12-23",
  "motivo_perda": null,
  "alerta_emergencial": null,
  "nota_interna": "Cliente pediu para retomar após dia 22/12."
}`;

/**
 * Classifica a resposta do cliente ao follow-up da Bia nos 4 ramos (limiar de confiança >= 0.85).
 */
export async function classificarRespostaFollowup({
  ultimoFollowupEnviado,
  mensagemCliente,
  etapaAtual,
  nomeCliente = null,
  dataAtualBrasilia = obterPeriodoBrasilia().dataAtualBrasilia,
}) {
  const nomeSeguro = sanitizarNomeParaSaudacao(nomeCliente);
  const userPrompt = JSON.stringify(
    {
      data_atual_brasilia: dataAtualBrasilia,
      etapa_atual: etapaAtual,
      nome_cliente: nomeSeguro,
      ultimo_followup_enviado: ultimoFollowupEnviado,
      mensagem_cliente: mensagemCliente,
    },
    null,
    2
  );

  const res = await executarComFallbackGemini({
    systemPrompt: PROMPT_CLASSIFICADOR_RESPOSTA,
    userPrompt,
    temperature: 0.15,
  });

  const bruta = res.parsed || {};
  const ramoBruto = RAMOS_RESPOSTA_VALIDOS.has(bruta.ramo) ? bruta.ramo : "duvida_humano";
  const confianca =
    typeof bruta.confianca === "number" && bruta.confianca >= 0 && bruta.confianca <= 1
      ? Math.round(bruta.confianca * 100) / 100
      : 0.5;

  // Limiar de segurança >= 0.85 igual à Minha Bateria (Modo Conservador)
  const ramoFinal = confianca < 0.85 ? "duvida_humano" : ramoBruto;
  const deveResponder = ramoFinal !== "duvida_humano" && Boolean(bruta.deve_responder);
  const mensagemFormatada = deveResponder ? formatarMensagemBia(bruta.mensagem_resposta) : null;

  return {
    decisao: {
      ramo: ramoFinal,
      confianca,
      deve_responder: Boolean(deveResponder && mensagemFormatada),
      mensagem_resposta: mensagemFormatada,
      retomar_em_data:
        ramoFinal === "reagendamento" &&
        typeof bruta.retomar_em_data === "string" &&
        /^\d{4}-\d{2}-\d{2}$/.test(bruta.retomar_em_data.trim())
          ? bruta.retomar_em_data.trim()
          : null,
      motivo_perda: ramoFinal === "desistiu_resolveu" ? bruta.motivo_perda || "Desistiu / Outro Motivo" : null,
      alerta_emergencial: ["quer_fechar_agora", "urgencia_real", "reclamacao_crise", "duvida_sem_resposta"].includes(
        bruta.alerta_emergencial
      )
        ? bruta.alerta_emergencial
        : null,
      nota_interna: typeof bruta.nota_interna === "string" ? bruta.nota_interna.trim().slice(0, 300) : null,
    },
    provider: res.provider,
    model: res.model,
  };
}

const PROMPT_RESUMO_ALERTA_GRUPO = `# Resumo Contextual de Alerta — GITEX Limeira

Você escreve resumos curtíssimos para o grupo interno da equipe comercial da GITEX Limeira (dedetização, limpa-fossa, desentupimento, hidrojateamento, caixa d'água).
Leia as últimas mensagens da conversa e escreva UM resumo direto (1 a 2 frases curtas, máximo 240 caracteres) explicando com contexto o que o cliente pediu, perguntou ou relatou por último — para a equipe bater o olho e já saber o que responder.

Regras obrigatórias:
- Português do Brasil leve, informal e direto, no tom natural de conversa do dia a dia da equipe no WhatsApp.
- Use verbos simples como "disse", "contou", "perguntou", "pediu", "quer" — EVITE linguagem formal ou engessada ("informou", "questionou", "solicitou", "possui", "relatou", "resíduo", "execução").
- SEM emojis, SEM saudação, SEM aspas envolvendo o texto inteiro.
- NÃO mencione tempo sem resposta (ex.: "há mais de 20 min") porque o sistema já adiciona isso.
- Se o cliente mandou áudio com explicação e fez uma pergunta no final (ex.: pediu valor aproximado, horário, prazo), destaque claramente a pergunta/pedido real dele junto com o contexto essencial.
- Não invente preços, datas ou informações que não estejam nas mensagens.

Retorne EXCLUSIVAMENTE JSON válido:
{
  "resumo": "Disse que o apartamento tem 75m² com baratas na cozinha e perguntou se os gatos precisam sair de casa na hora da aplicação."
}`;

/**
 * Gera um resumo curto com contexto das últimas mensagens para o alerta no grupo interno.
 * Em caso de falha ou falta de chave, retorna null para o chamador usar o fallback seguro.
 */
export async function resumirContextoAlertaGrupo({
  nomeCliente = null,
  tipoAlerta = null,
  motivoOriginal = null,
  mensagensRecentes = [],
}) {
  if (!process.env.GEMINI_API_KEY) return null;
  const historico = (mensagensRecentes || [])
    .slice(-8)
    .map((m) => {
      const autor = m.direction === "inbound" ? "CLIENTE" : "EQUIPE";
      const texto = String(m?.body || "")
        .replace(/^Audio Message\.\s*Transcription:\s*/i, "[Áudio] ")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 500);
      return texto ? `${autor}: ${texto}` : null;
    })
    .filter(Boolean);

  if (historico.length === 0) return null;

  try {
    const userPrompt = JSON.stringify(
      {
        cliente: nomeCliente || "Lead",
        tipo_alerta: tipoAlerta,
        motivo_detectado: motivoOriginal,
        ultimas_mensagens: historico,
      },
      null,
      2
    );

    const res = await executarComFallbackGemini({
      systemPrompt: PROMPT_RESUMO_ALERTA_GRUPO,
      userPrompt,
      temperature: 0.2,
    });

    const texto = stripEmojis(String(res.parsed?.resumo || ""))
      .replace(/\s+/g, " ")
      .trim()
      .replace(/^["']+|["']+$/g, "")
      .slice(0, 280);

    return texto.length >= 12 ? texto : null;
  } catch (err) {
    console.warn(`[followup-alertas] Falha ao resumir alerta com IA (usando fallback): ${err.message}`);
    return null;
  }
}

const PROMPT_AVALIAR_PENDENCIA_EQUIPE = `# Radar de SLA da Equipe — GITEX Limeira

Você analisa as últimas mensagens de um atendimento no WhatsApp da GITEX Limeira (dedetização, limpa-fossa, desentupimento, hidrojateamento, caixa d'água) para decidir se a EQUIPE COMERCIAL deixou o cliente no vácuo e precisa responder agora.

Avalie conforme "direcao_ultima_mensagem":

### Caso 1: "direcao_ultima_mensagem" === "inbound" (cliente mandou a última mensagem)
Defina "equipe_deve_responder": true quando o cliente:
- Respondeu uma pergunta da equipe ou da Bia (passou cidade, metragem, bairro, tipo de imóvel, praga, fotos, áudio ou confirmou com "Isso" / "Sim") e agora espera o orçamento ou próximo passo → tipo_alerta: "cliente_aguardando_retorno".
- Fez uma dúvida ou pergunta técnica/comercial → tipo_alerta: "duvida_sem_resposta".
- Pediu para fechar ou pediu horário/agendamento → tipo_alerta: "quer_fechar_agora".
- Relatou urgência ou reclamação → tipo_alerta: "urgencia_real" ou "reclamacao_crise".

Defina "equipe_deve_responder": false (tipo_alerta: null) quando o cliente:
- Só encerrou educadamente ("obrigada por enquanto", "entendi, ótimo", "ok combinado", "blz e obrigado", "valeu", "qualquer coisa chamo").
- Disse que vai ver com outra pessoa / pensar e avisa depois.
- Disse que desistiu ou já resolveu com outro ("já finalizei", "já resolvi").

### Caso 2: "direcao_ultima_mensagem" === "outbound" (atendente humana mandou a última mensagem)
Defina "equipe_deve_responder": true (tipo_alerta: "promessa_equipe_pendente") APENAS quando a própria atendente prometeu verificar/confirmar algo e voltar com resposta ("vou ver com o técnico e já te respondo", "já te passo o valor", "só um momento que vou conferir", "vou confirmar a agenda e te aviso") e ficou pendente.
Defina "equipe_deve_responder": false (tipo_alerta: null) quando a atendente apenas encerrou educadamente ("ficamos à disposição", "combinado") ou fez uma pergunta esperando o cliente responder.

### Regras para "resumo_informal" (quando equipe_deve_responder = true)
- 1 a 2 frases curtas (máx. 240 caracteres), português do Brasil leve, informal e direto, no tom natural do dia a dia da equipe no WhatsApp.
- Use verbos simples ("disse", "respondeu", "perguntou", "pediu", "quer", "avisou") — evite palavras formais ("informou", "questionou", "solicitou", "possui", "resíduo").
- SEM emojis, SEM saudação, SEM mencionar tempo sem resposta ("há mais de 20 min").

Retorne EXCLUSIVAMENTE JSON válido:
{
  "equipe_deve_responder": true,
  "tipo_alerta": "cliente_aguardando_retorno",
  "resumo_informal": "Respondeu que mora em São Carlos e está aguardando o orçamento do serviço.",
  "motivo_ignorar": null
}`;

const TIPOS_ALERTA_PENDENCIA_VALIDOS = new Set([
  "cliente_aguardando_retorno",
  "duvida_sem_resposta",
  "quer_fechar_agora",
  "urgencia_real",
  "reclamacao_crise",
  "promessa_equipe_pendente",
]);

/**
 * Avalia via IA se a conversa realmente precisa de alerta no grupo da equipe.
 * Retorna null em caso de erro/falta de chave para o chamador aplicar fallback seguro.
 */
export async function avaliarPendenciaEquipe({
  nomeCliente = null,
  etapaNome = null,
  direcaoUltima = "inbound",
  mensagensRecentes = [],
}) {
  if (!process.env.GEMINI_API_KEY) return null;

  const historico = (mensagensRecentes || [])
    .slice(-8)
    .map((m) => {
      const autor = m.direction === "inbound" ? "CLIENTE" : "EQUIPE";
      const texto = String(m?.body || "")
        .replace(/^Audio Message\.\s*Transcription:\s*/i, "[Áudio] ")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 500);
      return texto ? `${autor}: ${texto}` : null;
    })
    .filter(Boolean);

  if (historico.length === 0) return null;

  try {
    const userPrompt = JSON.stringify(
      {
        cliente: nomeCliente || "Lead",
        etapa: etapaNome || "Funil Principal",
        direcao_ultima_mensagem: direcaoUltima,
        ultimas_mensagens: historico,
      },
      null,
      2
    );

    const res = await executarComFallbackGemini({
      systemPrompt: PROMPT_AVALIAR_PENDENCIA_EQUIPE,
      userPrompt,
      temperature: 0.15,
    });

    const parsed = res.parsed || {};
    const deveResponder = Boolean(parsed.equipe_deve_responder);
    const tipoBruto = String(parsed.tipo_alerta || "").trim();
    const tipoFinal = deveResponder
      ? TIPOS_ALERTA_PENDENCIA_VALIDOS.has(tipoBruto)
        ? tipoBruto
        : direcaoUltima === "outbound"
          ? "promessa_equipe_pendente"
          : "cliente_aguardando_retorno"
      : null;

    const resumoInformal = stripEmojis(String(parsed.resumo_informal || ""))
      .replace(/\s+/g, " ")
      .trim()
      .replace(/^["']+|["']+$/g, "")
      .slice(0, 280);

    return {
      equipe_deve_responder: deveResponder,
      tipo_alerta: tipoFinal,
      resumo_informal: resumoInformal.length >= 10 ? resumoInformal : null,
      motivo_ignorar: parsed.motivo_ignorar ? String(parsed.motivo_ignorar).slice(0, 120) : null,
    };
  } catch (err) {
    console.warn(`[radar-sla] Falha ao avaliar pendência com IA: ${err.message}`);
    return null;
  }
}
