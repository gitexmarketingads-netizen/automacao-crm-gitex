import { getClienteConfig, getPromptSistema } from "./config.js";

const DEFAULT_GEMINI_MODELS = [
  "gemini-3.5-flash-lite",
  "gemini-3-flash-preview",
  "gemini-3.1-flash-lite",
];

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

function normalizarOpcao(valor, opcoesValidas) {
  if (!valor || typeof valor !== "string") return null;
  const alvo = valor.trim().toLocaleLowerCase("pt-BR");
  return (
    opcoesValidas.find((op) => op.toLocaleLowerCase("pt-BR") === alvo) || null
  );
}

export function normalizarDataAgendada(valor, agoraMs = Date.now()) {
  if (!valor || typeof valor !== "string") return null;
  const raw = valor.trim();
  if (!raw) return null;

  let iso = raw;
  // Apenas data YYYY-MM-DD -> padrão 09:00 em Brasília
  if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) {
    iso = `${raw}T09:00:00-03:00`;
  } else if (/^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(?::\d{2})?$/.test(raw)) {
    const [dataParte, horaParte] = raw.replace(" ", "T").split("T");
    const horaComSeg = horaParte.length === 5 ? `${horaParte}:00` : horaParte;
    iso = `${dataParte}T${horaComSeg}-03:00`;
  } else if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})$/i.test(raw)) {
    iso = raw;
  } else {
    return null;
  }

  let ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return null;

  const anoOriginal = new Date(ms).getUTCFullYear();
  if (anoOriginal < 2024 || anoOriginal > 2035) return null;

  // Proteção contra alucinação de ano imediatamente anterior pelo LLM (ex.: 2025-12-29 quando hoje é 2026-12-28)
  const anoAtual = new Date(agoraMs - 3 * 60 * 60 * 1000).getUTCFullYear();
  const sessentaDiasMs = 60 * 24 * 60 * 60 * 1000;
  if (anoOriginal === anoAtual - 1 && agoraMs - ms > sessentaDiasMs) {
    const candidatoAtual = iso.replace(/^\d{4}/, String(anoAtual));
    const msAtual = Date.parse(candidatoAtual);
    if (Number.isFinite(msAtual)) {
      const trintaDiasMs = 30 * 24 * 60 * 60 * 1000;
      if (agoraMs - msAtual > trintaDiasMs) {
        const candidatoProx = iso.replace(/^\d{4}/, String(anoAtual + 1));
        const msProx = Date.parse(candidatoProx);
        if (Number.isFinite(msProx)) {
          iso = candidatoProx;
          ms = msProx;
        }
      } else {
        iso = candidatoAtual;
        ms = msAtual;
      }
    }
  }

  return iso;
}

export function validarENormalizarDecisao(bruta, config = getClienteConfig()) {
  const etapasValidas = Object.keys(config.ghl.etapas);
  const etapa = etapasValidas.includes(bruta?.etapa_sugerida)
    ? bruta.etapa_sugerida
    : "novoLead";

  const atendentesValidos = Object.keys(config.ghl.atendentes);
  let atendente = null;
  if (typeof bruta?.atendente_responsavel === "string") {
    const raw = bruta.atendente_responsavel.trim().toLocaleLowerCase("pt-BR");
    for (const chave of atendentesValidos) {
      const info = config.ghl.atendentes[chave];
      if (chave === raw || (info.apelidos || []).some((a) => raw.includes(a))) {
        atendente = chave;
        break;
      }
    }
  }

  let valorOrcado = null;
  if (typeof bruta?.valor_orcado === "number" && Number.isFinite(bruta.valor_orcado)) {
    if (bruta.valor_orcado >= 50) {
      valorOrcado = Math.round(bruta.valor_orcado * 100) / 100;
    }
  } else if (typeof bruta?.valor_orcado === "string") {
    const rawNum = bruta.valor_orcado.replace(/[^\d.,]/g, "").trim();
    if (rawNum) {
      const normalizado = rawNum.includes(",")
        ? rawNum.replace(/\./g, "").replace(",", ".")
        : rawNum.replace(/\.(?=\d{3}\b)/g, "");
      const num = Number(normalizado);
      if (Number.isFinite(num) && num >= 50) {
        valorOrcado = Math.round(num * 100) / 100;
      }
    }
  }

  const servico = normalizarOpcao(bruta?.servico, config.camposComerciais.servico.opcoes);
  const praga = normalizarOpcao(bruta?.praga, config.camposComerciais.praga.opcoes);
  const tipoImovel = normalizarOpcao(bruta?.tipo_imovel, config.camposComerciais.tipoImovel.opcoes);
  const motivoPerda =
    etapa === "perdido"
      ? normalizarOpcao(bruta?.motivo_perda, config.camposComerciais.motivoPerda.opcoes)
      : null;

  const dataServicoAgendado =
    etapa === "servicoAgendado" || etapa === "visitaAgendada"
      ? normalizarDataAgendada(bruta?.data_servico_agendado)
      : null;

  const cidade =
    typeof bruta?.cidade === "string" && bruta.cidade.trim().length >= 2 && bruta.cidade.trim().length <= 60
      ? bruta.cidade.trim()
      : null;

  const confianca =
    typeof bruta?.confianca === "number" && bruta.confianca >= 0 && bruta.confianca <= 1
      ? Math.round(bruta.confianca * 100) / 100
      : 0.5;

  return {
    etapa_sugerida: etapa,
    execucao_confirmada: bruta?.execucao_confirmada === true,
    confianca,
    atendente_responsavel: atendente,
    servico,
    praga,
    valor_orcado: valorOrcado,
    cliente_de_contrato: Boolean(bruta?.cliente_de_contrato),
    tipo_imovel: tipoImovel,
    cidade,
    motivo_perda: motivoPerda,
    data_servico_agendado: dataServicoAgendado,
    primeiro_nome_sugerido:
      typeof bruta?.primeiro_nome_sugerido === "string" && bruta.primeiro_nome_sugerido.trim()
        ? bruta.primeiro_nome_sugerido.trim()
        : null,
    sobrenome_sugerido:
      typeof bruta?.sobrenome_sugerido === "string" && bruta.sobrenome_sugerido.trim()
        ? bruta.sobrenome_sugerido.trim()
        : null,
    nota_interna:
      typeof bruta?.nota_interna === "string" && bruta.nota_interna.trim()
        ? bruta.nota_interna.trim().slice(0, 500)
        : null,
    resumo_curto:
      typeof bruta?.resumo_curto === "string" && bruta.resumo_curto.trim()
        ? bruta.resumo_curto.trim().slice(0, 300)
        : "Análise concluída.",
  };
}

async function chamarGemini({ apiKey, model, systemPrompt, userPrompt }) {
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
            temperature: 0.1,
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

async function chamarOpenRouter({ apiKey, model, systemPrompt, userPrompt }) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 25_000);
  try {
    const res = await fetch("https://openrouter.ai/api/v1/chat/completions", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey.trim()}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model,
        temperature: 0.1,
        response_format: { type: "json_object" },
        messages: [
          { role: "system", content: systemPrompt },
          { role: "user", content: userPrompt },
        ],
      }),
      signal: controller.signal,
    });

    const text = await res.text();
    if (!res.ok) {
      const err = new Error(`OpenRouter (${model}) HTTP ${res.status}: ${text.slice(0, 200)}`);
      err.status = res.status;
      throw err;
    }

    const data = JSON.parse(text);
    const out = data?.choices?.[0]?.message?.content || "";
    const parsed = parseJsonSeguro(out);
    if (!parsed) throw new Error(`OpenRouter (${model}) retornou JSON inválido.`);
    return { parsed, provider: "openrouter", model };
  } finally {
    clearTimeout(timeout);
  }
}

export async function analisarConversaComIA({ historicoLinhas, contextoAtual }) {
  const config = getClienteConfig();
  const systemPrompt = getPromptSistema();

  const userPrompt = [
    "### Contexto atual do card no CRM",
    JSON.stringify(contextoAtual, null, 2),
    "",
    "### Histórico cronológico da conversa (mensagens reduzidas)",
    historicoLinhas.join("\n"),
    "",
    "Responda EXCLUSIVAMENTE com o JSON estruturado conforme as regras.",
  ].join("\n");

  const geminiKey = process.env.GEMINI_API_KEY;
  const preferred = process.env.GEMINI_MODEL?.trim();
  const models = preferred
    ? [preferred, ...DEFAULT_GEMINI_MODELS.filter((m) => m !== preferred)]
    : DEFAULT_GEMINI_MODELS;

  const erros = [];

  if (geminiKey) {
    for (const model of models) {
      try {
        const res = await chamarGemini({ apiKey: geminiKey, model, systemPrompt, userPrompt });
        return {
          decisao: validarENormalizarDecisao(res.parsed, config),
          provider: res.provider,
          model: res.model,
        };
      } catch (err) {
        erros.push(err.message);
      }
    }
  }

  const openRouterKey = process.env.OPENROUTER_API_KEY;
  if (openRouterKey) {
    try {
      const model = process.env.OPENROUTER_MODEL || "google/gemini-2.5-flash";
      const res = await chamarOpenRouter({ apiKey: openRouterKey, model, systemPrompt, userPrompt });
      return {
        decisao: validarENormalizarDecisao(res.parsed, config),
        provider: res.provider,
        model: res.model,
      };
    } catch (err) {
      erros.push(err.message);
    }
  }

  throw new Error(`Todos os provedores de IA falharam: ${erros.join(" | ")}`);
}
