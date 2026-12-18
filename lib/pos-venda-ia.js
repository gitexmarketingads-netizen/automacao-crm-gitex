import { getClienteConfig, getFeatureFlags } from "./config.js";
import { sanitizarNomeParaSaudacao } from "./followup.js";
import { decomporBrasilia, montarTimestampBrasilia } from "./followup-relogio.js";
import { normalizarTags } from "./movimentacao.js";

const DEFAULT_GEMINI_MODELS = [
  "gemini-2.5-flash",
  "gemini-2.5-flash-lite",
];

const DEFAULT_OPENROUTER_MODELS = [
  "openai/gpt-4.1-mini",
  "google/gemini-2.5-flash",
  "openai/gpt-4o-mini",
];

const FOLLOWUP_TAG_PADRAO = "pos-venda-aguardando-agradecimento";
const PEDIU_NF_TAG_PADRAO = "pediu-nf";
const CRITICA_TAG_PADRAO = "avaliacao-negativa";

const TAGS_POS_VENDA_PERMITIDAS = new Set([
  "atendimento-ia",
  "atendimento ia",
  "pos-venda-ia",
  "pós-venda-ia",
  "pos venda ia",
  FOLLOWUP_TAG_PADRAO,
]);

function normalizeTag(tag) {
  return String(tag || "")
    .trim()
    .toLocaleLowerCase("pt-BR");
}

export function hasPosVendaIaTag(tags, config = getClienteConfig()) {
  const list = Array.isArray(tags) ? tags : String(tags || "").split(",");
  const tagStage1 = normalizeTag(config?.posVenda?.tagStage1 || "pos-venda-ia");
  const tagStage2 = normalizeTag(config?.posVenda?.tagStage2 || FOLLOWUP_TAG_PADRAO);
  return list.some((t) => {
    const n = normalizeTag(t);
    return TAGS_POS_VENDA_PERMITIDAS.has(n) || n === tagStage1 || n === tagStage2;
  });
}

export function hasPosVendaStage2Tag(tags, config = getClienteConfig()) {
  const list = Array.isArray(tags) ? tags : String(tags || "").split(",");
  const tagStage2 = normalizeTag(config?.posVenda?.tagStage2 || FOLLOWUP_TAG_PADRAO);
  return list.some((t) => normalizeTag(t) === tagStage2);
}

function extractActualMessageText(text) {
  const raw = String(text || "");
  if (raw.includes("➡️ Message:")) {
    return raw.split("➡️ Message:").pop()?.trim() || raw;
  }
  if (/reply message:/i.test(raw) && /\bmessage:/i.test(raw)) {
    return raw.split(/\bmessage:/i).pop()?.trim() || raw;
  }
  return raw;
}

export function sanitizarTextoPosVenda(text) {
  return extractActualMessageText(text)
    .replace(/\b\d{3}\.?\d{3}\.?\d{3}-?\d{2}\b/g, "[CPF]")
    .replace(/\b(?:\+?55\s?)?(?:\(?\d{2}\)?\s?)?\d{4,5}-?\d{4}\b/g, "[TELEFONE]")
    .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, "[EMAIL]")
    .trim()
    .slice(0, 1500);
}

function isSystemActivityMessage(m) {
  const type = String(m?.messageType || m?.type || "").toUpperCase();
  if (type.startsWith("TYPE_ACTIVITY")) return true;
  const body = String(m?.body || "").trim();
  return (
    body === "Opportunity status changed" ||
    body === "Opportunity updated" ||
    body === "Opportunity created"
  );
}

/**
 * Agrupa mensagens picadas recentes do cliente e verifica se o link do Google já foi enviado nas últimas 24h.
 */
export function extrairSnapshotPosVenda(messages = [], googleReviewUrl = "", agoraMs = Date.now()) {
  const ordenadasDesc = [...(messages || [])].sort(
    (a, b) => Date.parse(b?.dateAdded || "") - Date.parse(a?.dateAdded || "")
  );

  const inboundMaisRecente = ordenadasDesc.find(
    (m) =>
      m?.direction === "inbound" &&
      typeof m?.body === "string" &&
      m.body.trim().length > 0 &&
      !isSystemActivityMessage(m)
  );

  const recentInbounds = [];
  for (const m of ordenadasDesc) {
    if (isSystemActivityMessage(m)) continue;
    if (m?.direction === "outbound") {
      const body = typeof m?.body === "string" ? m.body.trim() : "";
      if (!body) continue;
      break;
    }
    if (m?.direction === "inbound" && typeof m?.body === "string" && m.body.trim().length > 0) {
      const cleaned = extractActualMessageText(m.body).trim();
      if (cleaned) recentInbounds.push(cleaned);
      if (recentInbounds.length >= 10) break;
    }
  }

  const groupedInbound = recentInbounds.length > 0 ? recentInbounds.reverse().join("\n") : null;
  const cutoffMs = agoraMs - 24 * 60 * 60 * 1000;
  const reviewUrlNorm = String(googleReviewUrl || "").trim();

  const googleLinkAlreadySentRecently = ordenadasDesc.some((m) => {
    if (m?.direction !== "outbound" || typeof m?.body !== "string") return false;
    const temLink = reviewUrlNorm
      ? m.body.includes(reviewUrlNorm)
      : /g\.page\/r\/|search\.google\.com\/local\/writereview/i.test(m.body);
    if (!temLink) return false;
    const ts = Date.parse(m.dateAdded || "");
    return !Number.isFinite(ts) || ts >= cutoffMs;
  });

  return {
    latestInbound: inboundMaisRecente?.body?.trim() || null,
    groupedInbound,
    inboundCount: recentInbounds.length,
    googleLinkAlreadySentRecently,
  };
}

export function obterDespedidaContextual(agora = new Date()) {
  const weekday = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/Sao_Paulo",
    weekday: "short",
  }).format(agora);

  if (weekday === "Fri" || weekday === "Sat" || weekday === "Sun") {
    return "Tenha um ótimo final de semana!";
  }
  return "Tenha uma ótima semana!";
}

const CLASSIFIER_PROMPT_STAGE_1 = `Você é um classificador rigoroso de respostas de pós-venda da empresa "GITEX Limeira" (dedetização, descupinização, controle de pragas urbanas, limpeza de caixa d'água, limpa fossa, desentupimento, hidrojateamento e caça-vazamento em Limeira - SP e região).
A equipe de pós-venda da GITEX perguntou ao cliente no WhatsApp se deu tudo certo com o serviço e o atendimento realizado pela equipe.

Classifique a resposta do cliente em EXATAMENTE UMA categoria:
- "positivo": cliente confirmou que deu tudo certo, elogiou o serviço, o técnico ou o atendimento, agradeceu ou deu nota boa, SEM pedir nota fiscal/certificado/laudo e SEM relatar pendência ou retorno de pragas (ex.: "Deu tudo certo sim", "Excelente atendimento", "Técnico muito educado e caprichoso", "Nota 10, obrigado!", "👍", "Tudo ótimo", "Perfeito").
- "nota_fiscal_positivo": cliente confirmou que deu tudo certo / elogiou o serviço ou atendimento E TAMBÉM pediu ou disse que está aguardando nota fiscal, NF, recibo, boleto, laudo ou certificado de dedetização (ex.: "Deu tudo certo, só estou aguardando a nota fiscal", "Ótimo serviço! Pode me enviar o certificado?").
- "nota_fiscal": cliente pediu, cobrou ou disse que está aguardando nota fiscal, NF, recibo, boleto, laudo ou certificado SEM confirmar que gostou ou que deu tudo certo (ex.: "Cadê minha NF?", "Preciso do certificado de dedetização", "Ainda não recebi o boleto").
- "agendamento_futuro": cliente disse que o serviço/técnico ainda NÃO foi realizado (ex.: "Ainda não vieram", "Está marcado para amanhã", "Remarquei para sexta").
- "critica_atendimento": cliente reclamou da demora, atraso, atendimento, postura do técnico, sujeira, preço ou experiência negativa (ex.: "Demorou muito", "Não gostei", "Atendimento ruim", "Técnico atrasou demais", "Achei muito caro").
- "problema_ou_duvida": cliente relatou que a praga voltou/continua aparecendo, cheiro forte, dúvida sobre garantia, cuidados pós-aplicação, ou fez outra pergunta/pedido técnico que não seja nota fiscal/certificado (ex.: "Ainda apareceu escorpião hoje", "Barata voltou", "Quanto tempo de garantia?", "Quando posso lavar o quintal?", "Preciso de reforço").
- "incerto": resposta ambígua, fora de contexto, áudio sem texto, saudação isolada ("Bom dia", "oi?"), ou cliente dizendo que não fechou o serviço sem fazer crítica.

Responda SOMENTE em JSON válido no formato exato:
{"classificacao":"positivo|nota_fiscal_positivo|nota_fiscal|agendamento_futuro|critica_atendimento|problema_ou_duvida|incerto","confianca":0.95,"motivo":"breve justificativa"}`;

const CLASSIFIER_PROMPT_STAGE_2 = `Você é um classificador rigoroso de respostas de pós-venda da empresa "GITEX Limeira" (controle de pragas, dedetização e serviços em Limeira - SP).
A equipe de pós-venda da GITEX acabou de enviar o link do Google para o cliente avaliar o atendimento, e o cliente mandou uma nova mensagem.

Classifique a resposta do cliente em EXATAMENTE UMA categoria:
- "agradecimento_final": cliente disse que avaliou, que vai avaliar, agradeceu ou mandou confirmação simples (ex.: "Avaliei", "Pronto, já fiz", "Vou avaliar sim", "Feito, 5 estrelas", "Obrigado", "👍", "Ok").
- "nota_fiscal": cliente pediu ou cobrou nota fiscal, NF, recibo, boleto ou certificado (ex.: "Me envia a nota fiscal", "Ainda não recebi o certificado").
- "problema_ou_duvida": cliente trouxe outra dúvida, problema técnico ou relato de praga (ex.: "Apareceu mais uma barata", "Qual o prazo da garantia?").
- "incerto": mensagem fora de contexto ou impossível de classificar.

Responda SOMENTE em JSON válido no formato exato:
{"classificacao":"agradecimento_final|nota_fiscal|problema_ou_duvida|incerto","confianca":0.95,"motivo":"breve justificativa"}`;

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

async function classificarComIA(systemPrompt, userPrompt) {
  const geminiKey = process.env.GEMINI_API_KEY?.trim();
  if (geminiKey) {
    for (const model of DEFAULT_GEMINI_MODELS) {
      try {
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 15_000);
        try {
          const res = await fetch(
            `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`,
            {
              method: "POST",
              headers: {
                "x-goog-api-key": geminiKey,
                "Content-Type": "application/json",
              },
              body: JSON.stringify({
                systemInstruction: { parts: [{ text: systemPrompt }] },
                contents: [{ role: "user", parts: [{ text: userPrompt }] }],
                generationConfig: {
                  temperature: 0,
                  responseMimeType: "application/json",
                },
              }),
              signal: controller.signal,
            }
          );
          if (!res.ok) continue;
          const data = await res.json();
          const content = data?.candidates?.[0]?.content?.parts?.[0]?.text || "";
          const parsed = parseJsonSeguro(content);
          const cls = String(parsed?.classificacao || "").trim().toLowerCase();
          const conf = Number(parsed?.confianca);
          if (cls) {
            return {
              classificacao: cls,
              confianca: Number.isFinite(conf) ? Math.max(0, Math.min(1, conf)) : 0,
              motivo: String(parsed?.motivo || "").trim(),
              modeloUsado: `gemini:${model}`,
            };
          }
        } finally {
          clearTimeout(timeout);
        }
      } catch {
        continue;
      }
    }
  }

  const openRouterKey = process.env.OPENROUTER_API_KEY?.trim();
  if (openRouterKey) {
    const models = (process.env.OPENROUTER_MODELS || "")
      .split(",")
      .map((m) => m.trim())
      .filter(Boolean);
    const lista = models.length ? models : DEFAULT_OPENROUTER_MODELS;

    for (const model of lista) {
      try {
        const res = await fetch("https://openrouter.ai/api/v1/chat/completions", {
          method: "POST",
          headers: {
            Authorization: `Bearer ${openRouterKey}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            model,
            temperature: 0,
            response_format: { type: "json_object" },
            messages: [
              { role: "system", content: systemPrompt },
              { role: "user", content: userPrompt },
            ],
          }),
        });
        if (!res.ok) continue;
        const data = await res.json();
        const content = data?.choices?.[0]?.message?.content || "";
        const parsed = parseJsonSeguro(content);
        const cls = String(parsed?.classificacao || "").trim().toLowerCase();
        const conf = Number(parsed?.confianca);
        if (cls) {
          return {
            classificacao: cls,
            confianca: Number.isFinite(conf) ? Math.max(0, Math.min(1, conf)) : 0,
            motivo: String(parsed?.motivo || "").trim(),
            modeloUsado: `openrouter:${model}`,
          };
        }
      } catch {
        continue;
      }
    }
  }

  return null;
}

/**
 * Decide a resposta de pós-venda (Stage 1 ou Stage 2) em modo conservador.
 */
const ASSINATURA_CAMILA_PADRAO = "*Camila - Pós-Venda:*";

const TAGS_BLOQUEIO_POS_VENDA = new Set([
  "ignorar",
  "equipe",
  "vaga-emprego",
  "sem-follow",
  "sem-pos-venda",
  "nao-enviar-pos-venda",
]);

function parseHoraMinuto(str, padraoMinutos) {
  if (!str || typeof str !== "string") return padraoMinutos;
  const m = str.trim().match(/^(\d{1,2}):(\d{2})$/);
  if (!m) return padraoMinutos;
  return Number(m[1]) * 60 + Number(m[2]);
}

export function estaNaJanelaPosVenda(dateOrMs = Date.now(), config = getClienteConfig()) {
  const ms = typeof dateOrMs === "number" ? dateOrMs : dateOrMs.getTime();
  const p = decomporBrasilia(ms);
  const j = config?.posVenda?.janelaEnvio || {};

  if (p.diaSemana === 0) {
    if (!j.domingo) return false;
    const ini = parseHoraMinuto(j.domingo.inicio, 9 * 60);
    const fim = parseHoraMinuto(j.domingo.fim, 16 * 60 + 30);
    return p.minutosDoDia >= ini && p.minutosDoDia < fim;
  }
  if (p.diaSemana === 6) {
    if (!j.sabado) return false;
    const ini = parseHoraMinuto(j.sabado.inicio, 9 * 60);
    const fim = parseHoraMinuto(j.sabado.fim, 16 * 60 + 30);
    return p.minutosDoDia >= ini && p.minutosDoDia < fim;
  }

  const ini = parseHoraMinuto(j.segundaASexta?.inicio, 9 * 60);
  const fim = parseHoraMinuto(j.segundaASexta?.fim, 16 * 60 + 30);
  return p.minutosDoDia >= ini && p.minutosDoDia < fim;
}

/**
 * Avança N dias úteis (segunda a sexta em Brasília) a partir de baseMs e agenda às 09:30.
 */
export function calcularProximoToquePosVendaISO(baseMs = Date.now(), diasUteis = 1, hora = 9, minuto = 30) {
  const p = decomporBrasilia(baseMs);
  let ano = p.ano;
  let mes = p.mes;
  let dia = p.dia;
  let restantes = Math.max(1, Math.trunc(Number(diasUteis) || 1));

  while (restantes > 0) {
    dia += 1;
    const ts = montarTimestampBrasilia(ano, mes, dia, hora, minuto);
    const comp = decomporBrasilia(ts);
    ano = comp.ano;
    mes = comp.mes;
    dia = comp.dia;
    if (comp.diaSemana >= 1 && comp.diaSemana <= 5) {
      restantes -= 1;
    }
  }

  return new Date(montarTimestampBrasilia(ano, mes, dia, hora, minuto)).toISOString();
}

export function ehMensagemDaCamila(msg, mensagensIaIds = []) {
  if (!msg || msg.direction !== "outbound") return false;
  const id = String(msg.id || msg.messageId || "");
  if (id && Array.isArray(mensagensIaIds) && mensagensIaIds.includes(id)) {
    return true;
  }
  const corpo = String(msg.body || "").trim();
  return /^\*?camila\s*[-–—]\s*p[oó]s[-\s]?venda\*?:/i.test(corpo) || /^\*?p[oó]s[-\s]?venda\s*[-–—]\s*gitex\*?:/i.test(corpo);
}

export function montarMensagemToquePosVenda({
  toqueNumero = 1,
  contact = null,
  googleReviewUrl = getFeatureFlags().googleReviewUrl,
  config = getClienteConfig(),
}) {
  const assinatura = config?.posVenda?.assinatura || ASSINATURA_CAMILA_PADRAO;
  const nome = sanitizarNomeParaSaudacao(contact?.firstName || contact?.name || "");
  const saudacao = nome ? `Olá, ${nome}! Tudo bem?` : "Olá! Tudo bem?";

  if (toqueNumero === 1) {
    return [
      assinatura,
      saudacao,
      "Aqui é a Camila, do pós-venda da GITEX. Passando rapidinho para saber como foi o atendimento da nossa equipe e se deu tudo certo com o serviço!",
    ].join("\n");
  }

  if (toqueNumero === 2) {
    const oi = nome ? `Oi, ${nome}! Tudo bem por aí?` : "Oi! Tudo bem por aí?";
    return [
      assinatura,
      oi,
      "Só passando rapidinho pelo pós-venda da GITEX para confirmar se ficou tudo certinho com o serviço.",
    ].join("\n");
  }

  // Toque 3 — Último toque com link direto do Google Meu Negócio
  const url = String(googleReviewUrl || config?.posVenda?.googleReviewUrlPadrao || "").trim();
  const olaFinal = nome
    ? `Olá, ${nome}! Passando só uma última vez aqui pelo pós-venda da GITEX.`
    : "Olá! Passando só uma última vez aqui pelo pós-venda da GITEX.";

  const linhas = [
    assinatura,
    olaFinal,
    "Se você gostou do nosso atendimento, ficaremos muito felizes se puder deixar uma avaliação rapidinha no Google — ajuda muito a nossa empresa:",
  ];
  if (url) linhas.push(url);
  linhas.push("Muito obrigada e conte sempre com a gente!");
  return linhas.join("\n");
}

export async function gerarDecisaoPosVenda({
  rawMessage,
  isStage2 = false,
  googleReviewUrl = getFeatureFlags().googleReviewUrl,
  config = getClienteConfig(),
  classificadorCustom = null,
  agora = new Date(),
}) {
  const assinatura = config?.posVenda?.assinatura || ASSINATURA_CAMILA_PADRAO;
  const confiancaMinima = Number(config?.posVenda?.confiancaMinima || 0.9);
  const reviewUrl = String(googleReviewUrl || "").trim();
  const cleanMessage = sanitizarTextoPosVenda(rawMessage);
  const despedida = obterDespedidaContextual(agora);

  const systemPrompt = isStage2 ? CLASSIFIER_PROMPT_STAGE_2 : CLASSIFIER_PROMPT_STAGE_1;
  const userPrompt = `Resposta do cliente: "${cleanMessage}"`;

  const raw = classificadorCustom
    ? await classificadorCustom(systemPrompt, userPrompt)
    : await classificarComIA(systemPrompt, userPrompt);

  if (!raw) {
    return {
      classificacao: "incerto",
      confianca: 0,
      motivo: "Falha do classificador — silêncio seguro.",
      modeloUsado: "none",
      enviarMensagem: false,
      resposta: null,
      tagAction: "remove",
    };
  }

  const NOTA_FISCAL_RESPONSE = [
    assinatura,
    "Entendi! Como sou do pós-venda, essa parte não fica comigo, mas já estou avisando o setor responsável para te enviar o quanto antes.",
  ].join("\n");

  if (isStage2) {
    if (raw.classificacao === "agradecimento_final" && raw.confianca >= confiancaMinima) {
      return {
        classificacao: "agradecimento_final",
        confianca: raw.confianca,
        motivo: raw.motivo,
        modeloUsado: raw.modeloUsado,
        enviarMensagem: true,
        resposta: `${assinatura}\nMuito obrigada! ${despedida}`,
        tagAction: "remove",
      };
    }

    if (raw.classificacao === "nota_fiscal" && raw.confianca >= confiancaMinima) {
      return {
        classificacao: "nota_fiscal",
        confianca: raw.confianca,
        motivo: raw.motivo,
        modeloUsado: raw.modeloUsado,
        enviarMensagem: true,
        resposta: NOTA_FISCAL_RESPONSE,
        tagAction: "remove",
      };
    }

    return {
      classificacao:
        raw.classificacao === "problema_ou_duvida" || raw.classificacao === "nota_fiscal"
          ? raw.classificacao
          : "incerto",
      confianca: raw.confianca,
      motivo: raw.motivo || "Silêncio seguro para atendimento humano.",
      modeloUsado: raw.modeloUsado,
      enviarMensagem: false,
      resposta: null,
      tagAction: "remove",
    };
  }

  // Stage 1
  if (raw.classificacao === "positivo" && raw.confianca >= confiancaMinima) {
    if (!reviewUrl) {
      return {
        classificacao: "positivo",
        confianca: raw.confianca,
        motivo: "Feedback positivo, mas GOOGLE_REVIEW_URL não está configurada.",
        modeloUsado: raw.modeloUsado,
        enviarMensagem: false,
        resposta: null,
        tagAction: "remove",
      };
    }

    const msgPositivo = [
      assinatura,
      "Que bom saber! Ficamos muito felizes com o seu retorno.",
      "Posso te pedir um favor? Poderia avaliar o nosso atendimento no Google?",
      "Isso ajuda muito a nossa empresa e leva menos de 10 segundos:",
      reviewUrl,
    ].join("\n");

    return {
      classificacao: "positivo",
      confianca: raw.confianca,
      motivo: raw.motivo,
      modeloUsado: raw.modeloUsado,
      enviarMensagem: true,
      resposta: msgPositivo,
      tagAction: "swap_to_stage_2",
    };
  }

  if (raw.classificacao === "nota_fiscal_positivo" && raw.confianca >= confiancaMinima) {
    const linhas = [
      assinatura,
      "Obrigada por avisar! Como sou do pós-venda, essa parte não fica comigo, mas já estou avisando o setor responsável para te enviar o quanto antes.",
    ];
    if (reviewUrl) {
      linhas.push(
        "",
        "E que bom saber que deu tudo certo com o seu atendimento! Posso te pedir um favor? Poderia avaliar a gente no Google?",
        "Isso ajuda muito a nossa empresa e leva menos de 10 segundos:",
        reviewUrl
      );
    }

    return {
      classificacao: "nota_fiscal_positivo",
      confianca: raw.confianca,
      motivo: raw.motivo,
      modeloUsado: raw.modeloUsado,
      enviarMensagem: true,
      resposta: linhas.join("\n"),
      tagAction: reviewUrl ? "swap_to_stage_2" : "remove",
    };
  }

  if (raw.classificacao === "nota_fiscal" && raw.confianca >= confiancaMinima) {
    return {
      classificacao: "nota_fiscal",
      confianca: raw.confianca,
      motivo: raw.motivo,
      modeloUsado: raw.modeloUsado,
      enviarMensagem: true,
      resposta: NOTA_FISCAL_RESPONSE,
      tagAction: "remove",
    };
  }

  const validasStage1 = new Set([
    "agendamento_futuro",
    "critica_atendimento",
    "problema_ou_duvida",
    "nota_fiscal",
    "nota_fiscal_positivo",
  ]);

  return {
    classificacao: validasStage1.has(raw.classificacao) ? raw.classificacao : "incerto",
    confianca: raw.confianca,
    motivo: raw.motivo || "Modo conservador — encaminhado em silêncio para atendimento humano.",
    modeloUsado: raw.modeloUsado,
    enviarMensagem: false,
    resposta: null,
    tagAction: "remove",
  };
}

export async function trocarParaTagStage2(ghl, contactId, currentTags = [], config = getClienteConfig()) {
  const tagStage2 = config?.posVenda?.tagStage2 || FOLLOWUP_TAG_PADRAO;
  const tagStage2Norm = normalizeTag(tagStage2);
  const tagStage1Norm = normalizeTag(config?.posVenda?.tagStage1 || "pos-venda-ia");

  const toRemove = (currentTags || []).filter((t) => {
    const n = normalizeTag(t);
    return (TAGS_POS_VENDA_PERMITIDAS.has(n) || n === tagStage1Norm) && n !== tagStage2Norm;
  });

  await Promise.allSettled([
    toRemove.length ? ghl.removeContactTags(contactId, toRemove) : Promise.resolve(),
    ghl.addContactTags(contactId, [tagStage2]),
  ]);
}

export async function removerTagsPosVendaIa(ghl, contactId, currentTags = [], config = getClienteConfig()) {
  const tagStage1Norm = normalizeTag(config?.posVenda?.tagStage1 || "pos-venda-ia");
  const tagStage2Norm = normalizeTag(config?.posVenda?.tagStage2 || FOLLOWUP_TAG_PADRAO);

  const toRemove = (currentTags || []).filter((t) => {
    const n = normalizeTag(t);
    return TAGS_POS_VENDA_PERMITIDAS.has(n) || n === tagStage1Norm || n === tagStage2Norm;
  });

  if (!toRemove.length) return;
  await ghl.removeContactTags(contactId, toRemove).catch(() => null);
}

export function montarNotaAtencaoPosVenda(clientMessage, motivo, linkEnviado = false) {
  return [
    "Pós-venda IA (GITEX) — Atenção Humana Necessária",
    `Motivo: ${motivo}.`,
    `Mensagem recebida: "${sanitizarTextoPosVenda(clientMessage).slice(0, 400)}"`,
    linkEnviado
      ? "A IA enviou o link de avaliação do Google e encaminhou a pendência para a equipe verificar."
      : "A IA não enviou o link de avaliação e encaminhou para a equipe verificar.",
  ].join("\n");
}

export const TAGS_POS_VENDA = {
  STAGE_1: "pos-venda-ia",
  STAGE_2: FOLLOWUP_TAG_PADRAO,
  PEDIU_NF: PEDIU_NF_TAG_PADRAO,
  CRITICA: CRITICA_TAG_PADRAO,
};

/**
 * Executa a rodada autônoma da Camila - Pós-Venda (Toques 1, 2 e 3 + expiração 48h).
 * Respeita janela seg-sex 09:00-16:30 Brasília.
 */
export async function executarRodadaPosVenda({
  ghl,
  repo,
  config = getClienteConfig(),
  flags = getFeatureFlags(),
  dryRun = true,
  ignorarJanelaComercial = false,
  agoraMs = Date.now(),
}) {
  const dentroJanela = estaNaJanelaPosVenda(agoraMs, config);
  const limite = Number(flags.posVendaMaxPorRodada || config?.posVenda?.maxPorRodada || 10);
  const diasToque2 = Number(config?.posVenda?.diasUteisParaToque2 || 1);
  const diasToque3 = Number(config?.posVenda?.diasUteisParaToque3 || 2);
  const horasExpiracao = Number(config?.posVenda?.horasExpiracaoPosLink || 48);

  const resumo = {
    dryRun: Boolean(dryRun),
    dentroJanelaComercial: dentroJanela,
    expirados: 0,
    verificados: 0,
    enviados: 0,
    simuladosEnvio: 0,
    encerrados: 0,
    erros: 0,
    detalhes: [],
  };

  if (!dryRun && typeof repo.expirarPosVendaAntigos === "function") {
    resumo.expirados = await repo.expirarPosVendaAntigos(ghl.locationId);
  }

  if (!dentroJanela && !ignorarJanelaComercial) {
    return resumo;
  }

  const pendentes = await repo.listarPosVendaProntosParaToque(ghl.locationId, limite);

  for (const sessao of pendentes) {
    resumo.verificados++;
    try {
      const contact = await ghl.getContact(sessao.contact_id);
      const tags = normalizarTags(contact?.tags);

      if (tags.some((t) => TAGS_BLOQUEIO_POS_VENDA.has(t))) {
        if (!dryRun) {
          await repo.atualizarPosVendaEstado(ghl.locationId, sessao.opportunity_id, {
            status: "encerrado_humano",
            proximoToqueEm: null,
            motivoEncerramento: "tag_bloqueio",
          });
        }
        resumo.encerrados++;
        resumo.detalhes.push({ opportunityId: sessao.opportunity_id, acao: "encerrado_tag_bloqueio" });
        continue;
      }

      const toquesJaEnviados = Number(sessao.toques_enviados || 0);
      const mensagensIaIds = Array.isArray(sessao.mensagens_ia_ids) ? [...sessao.mensagens_ia_ids] : [];

      // Se já enviou pelo menos 1 toque, verifica se a equipe humana ou o cliente interagiu depois
      if (toquesJaEnviados > 0) {
        const { messages } = await ghl.getRecentMessages(sessao.contact_id, 15).catch(() => ({
          messages: [],
        }));
        const ultimoToqueMs = Date.parse(sessao.ultimo_toque_em || "") || 0;
        const posToque = (messages || []).filter((m) => {
          if (isSystemActivityMessage(m)) return false;
          const ts = Date.parse(m?.dateAdded || "");
          return Number.isFinite(ts) && ts > ultimoToqueMs;
        });

        const humanoRespondeu = posToque.some(
          (m) => m.direction === "outbound" && !ehMensagemDaCamila(m, mensagensIaIds)
        );
        if (humanoRespondeu) {
          if (!dryRun) {
            await repo.atualizarPosVendaEstado(ghl.locationId, sessao.opportunity_id, {
              status: "encerrado_humano",
              proximoToqueEm: null,
              motivoEncerramento: "equipe_humana_assumiu",
            });
          }
          resumo.encerrados++;
          resumo.detalhes.push({ opportunityId: sessao.opportunity_id, acao: "encerrado_equipe_assumiu" });
          continue;
        }
      }

      const toqueNumero = toquesJaEnviados + 1;
      const mensagem = montarMensagemToquePosVenda({
        toqueNumero,
        contact,
        googleReviewUrl: flags.googleReviewUrl,
        config,
      });

      if (dryRun) {
        resumo.simuladosEnvio++;
        resumo.detalhes.push({
          opportunityId: sessao.opportunity_id,
          toqueNumero,
          acao: "simulado_envio",
          mensagem,
        });
        continue;
      }

      const envio = await ghl.sendMessage({
        contactId: sessao.contact_id,
        message: mensagem,
        type: "SMS",
      });

      const msgId = envio?.messageId || envio?.id || envio?.message?.id || null;
      if (msgId) mensagensIaIds.push(String(msgId));

      // Marca no card da oportunidade que recebeu Pós-venda Camila
      const statusIaFieldId = config?.camposComerciais?.statusIa?.ghlFieldId;
      if (statusIaFieldId && sessao.opportunity_id && typeof ghl.updateOpportunity === "function") {
        await ghl
          .updateOpportunity(sessao.opportunity_id, {
            customFields: [{ id: statusIaFieldId, field_value: "Pós-venda Camila" }],
          })
          .catch(() => {});
      }

      const agoraIso = new Date(agoraMs).toISOString();

      if (toqueNumero === 1) {
        await repo.atualizarPosVendaEstado(ghl.locationId, sessao.opportunity_id, {
          status: "aguardando_resposta_1",
          toquesEnviados: 1,
          ultimoToqueEm: agoraIso,
          proximoToqueEm: calcularProximoToquePosVendaISO(agoraMs, diasToque2),
          mensagensIaIds,
        });
      } else if (toqueNumero === 2) {
        await repo.atualizarPosVendaEstado(ghl.locationId, sessao.opportunity_id, {
          status: "aguardando_resposta_2",
          toquesEnviados: 2,
          ultimoToqueEm: agoraIso,
          proximoToqueEm: calcularProximoToquePosVendaISO(agoraMs, diasToque3),
          mensagensIaIds,
        });
      } else {
        const expiraIso = new Date(agoraMs + horasExpiracao * 60 * 60 * 1000).toISOString();
        await repo.atualizarPosVendaEstado(ghl.locationId, sessao.opportunity_id, {
          status: "link_enviado",
          toquesEnviados: 3,
          ultimoToqueEm: agoraIso,
          linkEnviadoEm: agoraIso,
          proximoToqueEm: null,
          expiraEm: expiraIso,
          mensagensIaIds,
        });
      }

      await repo.registrarPosVendaLog({
        locationId: ghl.locationId,
        contactId: sessao.contact_id,
        opportunityId: sessao.opportunity_id,
        stage: toqueNumero === 3 ? 2 : 1,
        classificacao: `toque_${toqueNumero}`,
        enviado: true,
        mensagemEnviada: mensagem,
        motivo: `Disparo automático Toque ${toqueNumero} da Camila`,
      });

      resumo.enviados++;
      resumo.detalhes.push({
        opportunityId: sessao.opportunity_id,
        toqueNumero,
        acao: "enviado",
        ghlMessageId: msgId,
      });
    } catch (err) {
      resumo.erros++;
      resumo.detalhes.push({
        opportunityId: sessao.opportunity_id,
        acao: "erro",
        erro: String(err?.message || err).slice(0, 180),
      });
    }
  }

  return resumo;
}

/**
 * Trata resposta do cliente quando há uma sessão ativa da Camila - Pós-Venda no Neon.
 * Retorna { tratado: boolean, ... }
 */
export async function tratarRespostaPosVendaAtivo({
  ghl,
  repo,
  contact,
  messages,
  config = getClienteConfig(),
  flags = getFeatureFlags(),
  modoSomenteLeitura = false,
  classificadorCustom = null,
}) {
  if (flags.posVendaIaPausada) {
    return { tratado: false, motivo: "pos_venda_ia_pausada" };
  }

  const sessao = await repo.obterPosVendaAtivoPorContato(ghl.locationId, contact.id);
  if (!sessao) {
    return { tratado: false, motivo: "sem_sessao_pos_venda_ativa" };
  }

  const reais = (messages || []).filter((m) => !isSystemActivityMessage(m));
  const ultima = reais[reais.length - 1];
  const mensagensIaIds = Array.isArray(sessao.mensagens_ia_ids) ? [...sessao.mensagens_ia_ids] : [];

  if (!ultima) {
    return { tratado: false, motivo: "sem_mensagens" };
  }

  // Se a última mensagem foi outbound humana (não da Camila), encerra para não atropelar a equipe
  if (ultima.direction === "outbound") {
    if (!ehMensagemDaCamila(ultima, mensagensIaIds) && !modoSomenteLeitura) {
      await repo.atualizarPosVendaEstado(ghl.locationId, sessao.opportunity_id, {
        status: "encerrado_humano",
        proximoToqueEm: null,
        motivoEncerramento: "equipe_humana_respondeu",
      });
    }
    return { tratado: false, motivo: "ultima_mensagem_outbound" };
  }

  const snapshot = extrairSnapshotPosVenda(messages, flags.googleReviewUrl);
  const clientMessage = snapshot.groupedInbound || snapshot.latestInbound || "";
  if (!clientMessage) {
    return { tratado: false, motivo: "mensagem_cliente_vazia" };
  }

  const isStage2 = sessao.status === "link_enviado" || snapshot.googleLinkAlreadySentRecently;

  const decision = await gerarDecisaoPosVenda({
    rawMessage: clientMessage,
    isStage2,
    googleReviewUrl: flags.googleReviewUrl,
    config,
    classificadorCustom,
  });

  if (modoSomenteLeitura) {
    return { tratado: true, modoSomenteLeitura: true, stage: isStage2 ? 2 : 1, decision };
  }

  const tagPediuNf = config?.posVenda?.tagPediuNf || PEDIU_NF_TAG_PADRAO;
  const tagCritica = config?.posVenda?.tagCritica || CRITICA_TAG_PADRAO;
  const horasExpiracao = Number(config?.posVenda?.horasExpiracaoPosLink || 48);

  if (!decision.enviarMensagem || !decision.resposta) {
    const reasonLabel =
      decision.classificacao === "critica_atendimento"
        ? "crítica de atendimento (silêncio no WhatsApp para resposta humana)"
        : decision.classificacao === "agendamento_futuro"
          ? "cliente informou que o serviço ainda não aconteceu"
          : decision.classificacao === "problema_ou_duvida"
            ? "dúvida técnica, retorno de praga ou garantia"
            : `classificação incerta (${decision.confianca}) — silêncio seguro`;

    await Promise.allSettled([
      ghl.createContactNote(contact.id, montarNotaAtencaoPosVenda(clientMessage, reasonLabel, false)),
      decision.classificacao === "critica_atendimento"
        ? ghl.addContactTags(contact.id, [tagCritica])
        : Promise.resolve(),
      repo.atualizarPosVendaEstado(ghl.locationId, sessao.opportunity_id, {
        status: "encerrado_humano",
        proximoToqueEm: null,
        motivoEncerramento: decision.classificacao,
      }),
      repo.registrarPosVendaLog({
        locationId: ghl.locationId,
        contactId: contact.id,
        opportunityId: sessao.opportunity_id,
        stage: isStage2 ? 2 : 1,
        classificacao: decision.classificacao,
        confianca: decision.confianca,
        modelo: decision.modeloUsado,
        enviado: false,
        motivo: decision.motivo,
      }),
    ]);

    return {
      tratado: true,
      enviado: false,
      stage: isStage2 ? 2 : 1,
      classificacao: decision.classificacao,
    };
  }

  const envio = await ghl.sendMessage({
    contactId: contact.id,
    message: decision.resposta,
    type: "SMS",
  });
  const msgId = envio?.messageId || envio?.id || envio?.message?.id || null;
  if (msgId) mensagensIaIds.push(String(msgId));

  const isNotaFiscal =
    decision.classificacao === "nota_fiscal" || decision.classificacao === "nota_fiscal_positivo";
  const agoraIso = new Date().toISOString();

  const novoEstado =
    decision.tagAction === "swap_to_stage_2"
      ? {
          status: "link_enviado",
          proximoToqueEm: null,
          linkEnviadoEm: agoraIso,
          expiraEm: new Date(Date.now() + horasExpiracao * 60 * 60 * 1000).toISOString(),
          mensagensIaIds,
        }
      : {
          status: "concluido",
          proximoToqueEm: null,
          expiraEm: null,
          mensagensIaIds,
          motivoEncerramento: decision.classificacao,
        };

  const tarefas = [
    repo.atualizarPosVendaEstado(ghl.locationId, sessao.opportunity_id, novoEstado),
    repo.registrarPosVendaLog({
      locationId: ghl.locationId,
      contactId: contact.id,
      opportunityId: sessao.opportunity_id,
      stage: isStage2 ? 2 : 1,
      classificacao: decision.classificacao,
      confianca: decision.confianca,
      modelo: decision.modeloUsado,
      enviado: true,
      mensagemEnviada: decision.resposta,
      motivo: decision.motivo,
    }),
  ];

  if (isNotaFiscal) {
    tarefas.push(
      ghl.addContactTags(contact.id, [tagPediuNf]),
      ghl.createContactNote(
        contact.id,
        montarNotaAtencaoPosVenda(
          clientMessage,
          decision.classificacao === "nota_fiscal_positivo"
            ? "cliente elogiou e solicitou NF/certificado (link do Google enviado)"
            : "cliente solicitou NF/certificado/boleto",
          decision.classificacao === "nota_fiscal_positivo"
        )
      )
    );
  }

  await Promise.allSettled(tarefas);

  return {
    tratado: true,
    enviado: true,
    stage: isStage2 ? 2 : 1,
    classificacao: decision.classificacao,
    novoStatus: novoEstado.status,
  };
}
