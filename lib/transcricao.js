import crypto from "node:crypto";

const DEFAULT_AUDIO_GEMINI_MODELS = [
  "gemini-3-flash-preview",
  "gemini-3.5-flash-lite",
  "gemini-2.5-flash",
];

const AUDIO_EXT_MIME = {
  ogg: "audio/ogg",
  oga: "audio/ogg",
  opus: "audio/ogg",
  mp3: "audio/mpeg",
  mpeg: "audio/mpeg",
  m4a: "audio/mp4",
  mp4: "audio/mp4",
  wav: "audio/wav",
  aac: "audio/aac",
  webm: "audio/webm",
  amr: "audio/amr",
  flac: "audio/flac",
};

const MAX_AUDIO_BYTES = 8 * 1024 * 1024; // 8 MB (~15-20 min de opus)
const DOWNLOAD_TIMEOUT_MS = 12_000;
const GEMINI_TIMEOUT_MS = 20_000;

const PROMPT_TRANSCRICAO =
  "Transcreva fielmente este áudio de conversa de WhatsApp em português do Brasil. " +
  "Retorne APENAS o texto falado, sem comentários, sem prefixos, sem aspas e sem formatação extra. " +
  "Se o áudio estiver silencioso, só ruído ou inaudível, responda apenas: [áudio inaudível].";

/**
 * Verifica se o texto da mensagem é apenas um placeholder de áudio não transcrito
 * (ex.: "[audio]", "Audio Message.", vazio).
 */
export function bodyEhPlaceholderDeAudio(body) {
  const limpo = String(body || "").trim();
  if (!limpo) return true;

  const norm = limpo
    .toLocaleLowerCase("pt-BR")
    .replace(/\s+/g, " ")
    .replace(/[.!?]+$/g, "")
    .trim();

  return (
    norm === "[audio]" ||
    norm === "[áudio]" ||
    norm === "audio" ||
    norm === "áudio" ||
    norm === "audio message" ||
    norm === "voice message" ||
    norm === "mensagem de voz" ||
    norm === "mensagem de áudio" ||
    norm === "mensagem de audio" ||
    norm === "[media]" ||
    norm === "[mídia]" ||
    norm === "[midia]"
  );
}

/**
 * Extrai a URL do primeiro anexo de áudio da mensagem, se houver.
 */
export function extrairUrlAnexoAudio(msg) {
  const attachments = msg?.attachments;
  if (!Array.isArray(attachments) || attachments.length === 0) return null;

  for (const att of attachments) {
    const url =
      typeof att === "string"
        ? att.trim()
        : typeof att?.url === "string"
          ? att.url.trim()
          : "";
    if (!url || !/^https?:\/\//i.test(url)) continue;

    const semQuery = url.split("?")[0].toLowerCase();
    const extMatch = semQuery.match(/\.([a-z0-9]{2,5})$/);
    if (extMatch && AUDIO_EXT_MIME[extMatch[1]]) {
      return url;
    }
    if (/\/audio\//i.test(semQuery)) {
      return url;
    }
    const contentType = String(att?.contentType || att?.mimeType || "").toLowerCase();
    if (contentType.startsWith("audio/")) {
      return url;
    }
  }

  return null;
}

/**
 * Retorna a URL de áudio se a mensagem precisar de transcrição backup; caso contrário null.
 */
export function extrairUrlAudioSemTranscricao(msg) {
  if (!msg || typeof msg !== "object") return null;
  const tipo = String(msg.messageType || msg.type || "");
  if (tipo.startsWith("TYPE_ACTIVITY_")) return null;

  if (!bodyEhPlaceholderDeAudio(msg.body)) return null;
  return extrairUrlAnexoAudio(msg);
}

export function obterChaveMensagemAudio(msg, audioUrl) {
  const id = String(msg?.id || msg?.messageId || "").trim();
  if (id) return id;
  return `url:${crypto.createHash("sha1").update(String(audioUrl || "")).digest("hex").slice(0, 20)}`;
}

export function detectarMimeTypeAudio(contentTypeHeader, audioUrl) {
  const raw = String(contentTypeHeader || "")
    .split(";")[0]
    .trim()
    .toLowerCase();
  if (raw.startsWith("audio/")) {
    return raw === "audio/opus" ? "audio/ogg" : raw;
  }

  const semQuery = String(audioUrl || "").split("?")[0].toLowerCase();
  const extMatch = semQuery.match(/\.([a-z0-9]{2,5})$/);
  if (extMatch && AUDIO_EXT_MIME[extMatch[1]]) {
    return AUDIO_EXT_MIME[extMatch[1]];
  }
  return "audio/ogg";
}

async function baixarAudio(url, fetchImpl = fetch) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), DOWNLOAD_TIMEOUT_MS);
  try {
    const res = await fetchImpl(url, {
      method: "GET",
      signal: controller.signal,
    });
    if (!res.ok) {
      throw new Error(`Download áudio HTTP ${res.status}`);
    }

    const contentLength = Number(res.headers?.get?.("content-length") || 0);
    if (contentLength > MAX_AUDIO_BYTES) {
      throw new Error(`Áudio acima do limite (${contentLength} bytes)`);
    }

    const arrayBuf = await res.arrayBuffer();
    if (!arrayBuf || arrayBuf.byteLength === 0) {
      throw new Error("Áudio vazio");
    }
    if (arrayBuf.byteLength > MAX_AUDIO_BYTES) {
      throw new Error(`Áudio acima do limite (${arrayBuf.byteLength} bytes)`);
    }

    const mimeType = detectarMimeTypeAudio(res.headers?.get?.("content-type"), url);
    const base64 = Buffer.from(arrayBuf).toString("base64");
    return { base64, mimeType, bytes: arrayBuf.byteLength };
  } finally {
    clearTimeout(timeout);
  }
}

async function transcreverBase64ComGemini({ apiKey, model, base64, mimeType, fetchImpl = fetch }) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), GEMINI_TIMEOUT_MS);
  try {
    const res = await fetchImpl(
      `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`,
      {
        method: "POST",
        headers: {
          "x-goog-api-key": apiKey.trim(),
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          contents: [
            {
              role: "user",
              parts: [
                { text: PROMPT_TRANSCRICAO },
                {
                  inlineData: {
                    mimeType,
                    data: base64,
                  },
                },
              ],
            },
          ],
          generationConfig: {
            temperature: 0,
            maxOutputTokens: 1024,
          },
        }),
        signal: controller.signal,
      }
    );

    const text = await res.text();
    if (!res.ok) {
      const err = new Error(`Gemini áudio (${model}) HTTP ${res.status}: ${text.slice(0, 180)}`);
      err.status = res.status;
      throw err;
    }

    const data = JSON.parse(text);
    const parts = data?.candidates?.[0]?.content?.parts || [];
    const out = parts
      .map((p) => (typeof p?.text === "string" ? p.text : ""))
      .join(" ")
      .replace(/\s+/g, " ")
      .trim();

    if (!out) {
      throw new Error(`Gemini áudio (${model}) retornou transcrição vazia`);
    }

    return {
      transcricao: out.slice(0, 2000),
      provedor: "gemini",
      modelo: model,
    };
  } finally {
    clearTimeout(timeout);
  }
}

export async function transcreverAudioUrl({
  url,
  apiKey = process.env.GEMINI_API_KEY,
  modelos = null,
  fetchImpl = fetch,
}) {
  if (!apiKey || !apiKey.trim()) {
    throw new Error("GEMINI_API_KEY não configurada para transcrição backup.");
  }

  const { base64, mimeType } = await baixarAudio(url, fetchImpl);

  const preferred = process.env.GEMINI_AUDIO_MODEL?.trim();
  const listaModelos = Array.isArray(modelos) && modelos.length
    ? modelos
    : preferred
      ? [preferred, ...DEFAULT_AUDIO_GEMINI_MODELS.filter((m) => m !== preferred)]
      : DEFAULT_AUDIO_GEMINI_MODELS;

  const erros = [];
  for (const model of listaModelos) {
    try {
      return await transcreverBase64ComGemini({
        apiKey,
        model,
        base64,
        mimeType,
        fetchImpl,
      });
    } catch (err) {
      erros.push(err.message);
    }
  }

  throw new Error(`Falha ao transcrever áudio: ${erros.join(" | ")}`);
}

function formatarBodyComTranscricaoBackup(transcricao) {
  return `[audio]\nTranscrição (backup): ${String(transcricao || "").trim()}`;
}

/**
 * Enriquece um array de mensagens do GHL transcrevendo (em modo backup)
 * apenas os áudios que o Stevo/Groq não transcreveu, com cache por message_id no Neon.
 *
 * Nunca muta o array original e nunca lança exceção fatal (se falhar, mantém a mensagem original).
 */
export async function enriquecerMensagensComTranscricoes({
  locationId,
  messages = [],
  repo = null,
  maxNovasPorChamada = 6,
  concorrencia = 3,
  transcritorCustom = null,
  ativo = process.env.TRANSCRICAO_BACKUP_ATIVA !== "false",
} = {}) {
  if (!ativo || !Array.isArray(messages) || messages.length === 0) {
    return {
      messages: Array.isArray(messages) ? messages : [],
      estatisticas: { detectados: 0, doCache: 0, transcritosAgora: 0, falhas: 0 },
    };
  }

  // Identifica candidatos (mensagens de áudio cujo body é placeholder)
  const candidatos = [];
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i];
    const url = extrairUrlAudioSemTranscricao(msg);
    if (!url) continue;
    const messageId = obterChaveMensagemAudio(msg, url);
    candidatos.push({ index: i, messageId, url });
  }

  if (candidatos.length === 0) {
    return {
      messages,
      estatisticas: { detectados: 0, doCache: 0, transcritosAgora: 0, falhas: 0 },
    };
  }

  const cacheMap = new Map();
  if (repo && typeof repo.obterTranscricoesPorMensagens === "function" && locationId) {
    try {
      const ids = [...new Set(candidatos.map((c) => c.messageId))];
      const rows = await repo.obterTranscricoesPorMensagens(locationId, ids);
      for (const row of rows || []) {
        if (row?.message_id && row?.transcricao) {
          cacheMap.set(String(row.message_id), String(row.transcricao));
        }
      }
    } catch (err) {
      console.error("[transcricao-backup] Erro ao consultar cache Neon:", err.message);
    }
  }

  const faltantes = candidatos.filter((c) => !cacheMap.has(c.messageId));
  // Prioriza os áudios mais recentes da conversa
  const selecionados = faltantes.slice(-Math.max(1, maxNovasPorChamada));

  let transcritosAgora = 0;
  let falhas = 0;

  const executarUm = async (item) => {
    try {
      const res = transcritorCustom
        ? await transcritorCustom(item)
        : await transcreverAudioUrl({ url: item.url });

      const texto = String(res?.transcricao || "").trim();
      if (!texto) {
        falhas++;
        return;
      }

      cacheMap.set(item.messageId, texto);
      transcritosAgora++;

      if (repo && typeof repo.salvarTranscricaoAudio === "function" && locationId) {
        await repo
          .salvarTranscricaoAudio({
            locationId,
            messageId: item.messageId,
            transcricao: texto,
            provedor: res?.provedor || "gemini",
            modelo: res?.modelo || null,
          })
          .catch((err) => {
            console.error("[transcricao-backup] Erro ao salvar cache Neon:", err.message);
          });
      }
    } catch (err) {
      falhas++;
      console.error(`[transcricao-backup] Falha em ${item.messageId}:`, err.message);
    }
  };

  // Executa em lotes com concorrência limitada
  const limite = Math.max(1, Math.min(5, concorrencia));
  for (let i = 0; i < selecionados.length; i += limite) {
    const lote = selecionados.slice(i, i + limite);
    await Promise.all(lote.map(executarUm));
  }

  let doCache = 0;
  const enriquecidas = messages.map((msg, idx) => {
    const cand = candidatos.find((c) => c.index === idx);
    if (!cand) return msg;
    const texto = cacheMap.get(cand.messageId);
    if (!texto) return msg;

    const foiAgora = selecionados.some((s) => s.index === idx);
    if (!foiAgora) doCache++;

    return {
      ...msg,
      body: formatarBodyComTranscricaoBackup(texto),
      _transcricaoBackup: true,
    };
  });

  return {
    messages: enriquecidas,
    estatisticas: {
      detectados: candidatos.length,
      doCache,
      transcritosAgora,
      falhas,
    },
  };
}
