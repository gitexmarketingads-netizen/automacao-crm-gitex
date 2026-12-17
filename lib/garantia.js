import { getClienteConfig } from "./config.js";
import { formatarMensagemBia, sanitizarNomeParaSaudacao } from "./followup.js";
import { decomporBrasilia } from "./followup-relogio.js";
import { normalizarTags } from "./movimentacao.js";
import { prepararHistoricoParaIA } from "./privacidade.js";

const DEFAULT_GEMINI_MODELS = [
  "gemini-2.5-flash",
  "gemini-2.5-flash-lite",
];

const TAGS_BLOQUEIO_GARANTIA = new Set([
  "ignorar",
  "equipe",
  "vaga-emprego",
  "sem-follow",
  "sem-followup",
  "nao-enviar-garantia",
  "sem-garantia",
]);

const PALAVRAS_NUMEROS = {
  um: 1,
  uma: 1,
  dois: 2,
  duas: 2,
  tres: 3,
  três: 3,
  quatro: 4,
  cinco: 5,
  seis: 6,
  sete: 7,
  oito: 8,
  nove: 9,
  dez: 10,
  onze: 11,
  doze: 12,
};

function parseHoraMinuto(str, padraoMinutos) {
  if (!str || typeof str !== "string") return padraoMinutos;
  const m = str.trim().match(/^(\d{1,2}):(\d{2})$/);
  if (!m) return padraoMinutos;
  return Number(m[1]) * 60 + Number(m[2]);
}

function pad2(n) {
  return String(n).padStart(2, "0");
}

/**
 * Retorna a data atual (ou de um timestamp) no fuso de Brasília no formato YYYY-MM-DD.
 */
export function dataBrasiliaYYYYMMDD(dateOrMs = Date.now()) {
  const ms = typeof dateOrMs === "number" ? dateOrMs : dateOrMs.getTime();
  const p = decomporBrasilia(ms);
  return `${p.ano}-${pad2(p.mes)}-${pad2(p.dia)}`;
}

/**
 * Soma meses a uma data YYYY-MM-DD preservando o último dia válido do mês destino.
 * Ex.: 2026-10-31 + 4 meses -> 2027-02-28.
 */
export function adicionarMesesYYYYMMDD(dataYYYYMMDD, meses) {
  const m = String(dataYYYYMMDD || "").trim().match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return null;
  const anoOrig = Number(m[1]);
  const mesOrig = Number(m[2]);
  const diaOrig = Number(m[3]);
  const totalMeses = anoOrig * 12 + (mesOrig - 1) + Math.trunc(Number(meses) || 0);
  const novoAno = Math.floor(totalMeses / 12);
  const novoMes = (totalMeses % 12) + 1;
  const ultimoDiaMes = new Date(Date.UTC(novoAno, novoMes, 0)).getUTCDate();
  const novoDia = Math.min(diaOrig, ultimoDiaMes);
  return `${novoAno}-${pad2(novoMes)}-${pad2(novoDia)}`;
}

/**
 * Subtrai dias de uma data YYYY-MM-DD.
 */
export function subtrairDiasYYYYMMDD(dataYYYYMMDD, dias) {
  const m = String(dataYYYYMMDD || "").trim().match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return null;
  const dt = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]) - Math.trunc(Number(dias) || 0)));
  return `${dt.getUTCFullYear()}-${pad2(dt.getUTCMonth() + 1)}-${pad2(dt.getUTCDate())}`;
}

export function formatarDataBR(dataYYYYMMDD) {
  const m = String(dataYYYYMMDD || "").trim().match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!m) return "";
  return `${m[3]}/${m[2]}/${m[1]}`;
}

export function normalizarDataCampoGHL(valor) {
  if (!valor) return null;
  if (valor instanceof Date && Number.isFinite(valor.getTime())) {
    return `${valor.getUTCFullYear()}-${pad2(valor.getUTCMonth() + 1)}-${pad2(valor.getUTCDate())}`;
  }
  const raw = String(valor).trim();
  const isoMatch = raw.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (isoMatch) return `${isoMatch[1]}-${isoMatch[2]}-${isoMatch[3]}`;
  const brMatch = raw.match(/^(\d{2})\/(\d{2})\/(\d{4})$/);
  if (brMatch) return `${brMatch[3]}-${brMatch[2]}-${brMatch[1]}`;
  const ms = Date.parse(raw);
  if (Number.isFinite(ms)) return dataBrasiliaYYYYMMDD(ms);
  return null;
}

/**
 * Verifica se o horário está dentro da janela de disparo de garantia (seg a sex, 09:00 às 16:30 Brasília).
 */
export function estaNaJanelaGarantia(dateOrMs = Date.now(), config = getClienteConfig()) {
  const ms = typeof dateOrMs === "number" ? dateOrMs : dateOrMs.getTime();
  const p = decomporBrasilia(ms);
  const j = config?.garantia?.janelaEnvio || {};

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

export function lerCampoCustomizadoOportunidade(oportunidade, fieldId) {
  if (!oportunidade || !fieldId) return null;
  const lista = oportunidade.customFields || [];
  const encontrado = lista.find((cf) => cf?.id === fieldId);
  if (!encontrado) return null;
  const val =
    encontrado.fieldValueString ??
    encontrado.fieldValueDate ??
    encontrado.fieldValue ??
    encontrado.value;
  if (Array.isArray(val)) return val[0] ?? null;
  if (val === undefined || val === null) return null;
  const str = String(val).trim();
  return str || null;
}

function parseNumeroOuExtenso(token) {
  const limpo = String(token || "").trim().toLowerCase();
  if (/^\d+$/.test(limpo)) return Number(limpo);
  return PALAVRAS_NUMEROS[limpo] ?? null;
}

/**
 * Extrai prazo de garantia mencionado pela equipe (mensagens outbound) via heurística determinística.
 * Retorna: { encontrado: boolean, semGarantia?: boolean, prazoMeses?: number, trecho?: string }
 */
export function extrairGarantiaHeuristica(mensagens = []) {
  const outbound = (mensagens || [])
    .filter((m) => {
      if (m?.direction !== "outbound") return false;
      const tipo = String(m?.messageType || m?.type || "");
      if (tipo.startsWith("TYPE_ACTIVITY_")) return false;
      return typeof m?.body === "string" && m.body.trim().length > 0;
    })
    .reverse(); // Prioriza a menção mais recente da atendente

  for (const msg of outbound) {
    const texto = String(msg.body || "");
    const lower = texto.toLocaleLowerCase("pt-BR");
    if (!lower.includes("garantia")) continue;

    if (/\b(sem garantia|n[aã]o (tem|possui|d[aá]|oferecemos|oferece) garantia)\b/i.test(lower)) {
      return { encontrado: true, semGarantia: true, prazoMeses: null, trecho: texto.slice(0, 160) };
    }

    // Padrão 1: "garantia ... X meses" ou "garantia de X meses"
    const mGarantiaMeses = lower.match(
      /garantia[^.!?\n]{0,40}?\b(\d{1,2}|um|uma|dois|duas|tr[eê]s|quatro|cinco|seis|sete|oito|nove|dez|onze|doze)\s*m[eê]s(?:es)?\b/i
    );
    if (mGarantiaMeses) {
      const n = parseNumeroOuExtenso(mGarantiaMeses[1]);
      if (n && n >= 1 && n <= 36) {
        return { encontrado: true, semGarantia: false, prazoMeses: n, trecho: texto.slice(0, 160) };
      }
    }

    // Padrão 2: "X meses de garantia"
    const mMesesGarantia = lower.match(
      /\b(\d{1,2}|um|uma|dois|duas|tr[eê]s|quatro|cinco|seis|sete|oito|nove|dez|onze|doze)\s*m[eê]s(?:es)?\s+de\s+garantia\b/i
    );
    if (mMesesGarantia) {
      const n = parseNumeroOuExtenso(mMesesGarantia[1]);
      if (n && n >= 1 && n <= 36) {
        return { encontrado: true, semGarantia: false, prazoMeses: n, trecho: texto.slice(0, 160) };
      }
    }

    // Padrão 3: "garantia de X dias" ou "X dias de garantia" (ex.: 90 dias -> 3 meses, 120 dias -> 4 meses)
    const mDias =
      lower.match(/garantia[^.!?\n]{0,35}?\b(\d{2,3})\s*dias\b/i) ||
      lower.match(/\b(\d{2,3})\s*dias\s+de\s+garantia\b/i);
    if (mDias) {
      const dias = Number(mDias[1]);
      if (dias >= 30 && dias <= 730) {
        const meses = Math.max(1, Math.round(dias / 30));
        return { encontrado: true, semGarantia: false, prazoMeses: meses, trecho: texto.slice(0, 160) };
      }
    }

    // Padrão 4: "garantia de X ano(s)" ou "X ano(s) de garantia"
    const mAnos =
      lower.match(/garantia[^.!?\n]{0,35}?\b(\d{1}|um|uma|dois|duas)\s*anos?\b/i) ||
      lower.match(/\b(\d{1}|um|uma|dois|duas)\s*anos?\s+de\s+garantia\b/i);
    if (mAnos) {
      const anos = parseNumeroOuExtenso(mAnos[1]);
      if (anos && anos >= 1 && anos <= 5) {
        return { encontrado: true, semGarantia: false, prazoMeses: anos * 12, trecho: texto.slice(0, 160) };
      }
    }
  }

  return { encontrado: false };
}

async function extrairGarantiaViaIA(mensagens = []) {
  const historico = prepararHistoricoParaIA(mensagens, 30);
  if (!historico.length) return null;

  const systemPrompt = `Você analisa conversas comerciais da GITEX Limeira (dedetização, descupinização, controle de pragas, limpeza de caixa d'água, limpa fossa, desentupimento).
Leia a conversa e identifique:
1. Se a empresa informou um prazo de garantia explícito para o serviço fechado (em meses inteiros). Ex.: "4 meses" -> 4, "90 dias" -> 3, "6 meses" -> 6, "1 ano" -> 12. Se não mencionou prazo, retorne null.
2. Se a empresa disse explicitamente que esse serviço NÃO tem garantia (sem_garantia: true).
3. Se o fechamento é um contrato recorrente/mensal de manutenção (eh_contrato: true).

Responda SOMENTE JSON válido:
{"prazo_meses": null, "sem_garantia": false, "eh_contrato": false, "motivo": "breve justificativa"}`;

  const userPrompt = historico.join("\n");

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
          const txt = data?.candidates?.[0]?.content?.parts?.[0]?.text || "";
          const parsed = JSON.parse(txt.replace(/^```(?:json)?|```$/gi, "").trim());
          return parsed;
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
    try {
      const res = await fetch("https://openrouter.ai/api/v1/chat/completions", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${openRouterKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          model: process.env.OPENROUTER_MODEL || "google/gemini-2.5-flash",
          temperature: 0,
          response_format: { type: "json_object" },
          messages: [
            { role: "system", content: systemPrompt },
            { role: "user", content: userPrompt },
          ],
        }),
      });
      if (res.ok) {
        const data = await res.json();
        const txt = data?.choices?.[0]?.message?.content || "";
        return JSON.parse(txt.replace(/^```(?:json)?|```$/gi, "").trim());
      }
    } catch {
      return null;
    }
  }

  return null;
}

/**
 * Calcula elegibilidade e data de Vencimento Garantia para uma oportunidade marcada como ganha.
 */
export async function calcularGarantiaParaOportunidade({
  oportunidade,
  mensagens = [],
  dataGanho = dataBrasiliaYYYYMMDD(),
  config = getClienteConfig(),
  usarIA = true,
}) {
  const campos = config.camposComerciais || {};
  const cfgGarantia = config.garantia || {};
  const prazoPadrao = Number(cfgGarantia.prazoPadraoMeses || 4);
  const antecedenciaDias = Number(cfgGarantia.antecedenciaAvisoDias || 7);

  const servico = lerCampoCustomizadoOportunidade(oportunidade, campos.servico?.ghlFieldId);
  const praga = lerCampoCustomizadoOportunidade(oportunidade, campos.praga?.ghlFieldId);
  const campoContrato = lerCampoCustomizadoOportunidade(
    oportunidade,
    campos.clienteDeContrato?.ghlFieldId
  );
  const vencimentoManualGhl = normalizarDataCampoGHL(
    lerCampoCustomizadoOportunidade(oportunidade, campos.vencimentoGarantia?.ghlFieldId)
  );

  const ehContratoCampo = Boolean(
    campoContrato &&
      campoContrato.toLocaleLowerCase("pt-BR").includes("contrato")
  );

  if (ehContratoCampo) {
    return {
      elegivel: false,
      motivo: "cliente_de_contrato",
      ehContrato: true,
      servico,
      praga,
      prazoMeses: null,
      origemPrazo: "contrato",
      dataGanho,
      vencimentoGarantia: null,
      avisoAgendadoPara: null,
      jaPreenchidoNoGhl: Boolean(vencimentoManualGhl),
    };
  }

  // Se o campo Vencimento Garantia já foi preenchido manualmente no GHL, respeita essa data
  if (vencimentoManualGhl) {
    return {
      elegivel: true,
      motivo: "data_manual_ghl",
      ehContrato: false,
      servico,
      praga,
      prazoMeses: null,
      origemPrazo: "manual_ghl",
      dataGanho,
      vencimentoGarantia: vencimentoManualGhl,
      avisoAgendadoPara: subtrairDiasYYYYMMDD(vencimentoManualGhl, antecedenciaDias),
      jaPreenchidoNoGhl: true,
    };
  }

  // 1. Verifica menção explícita de garantia na conversa (heurística rápida primeiro)
  const heuristica = extrairGarantiaHeuristica(mensagens);
  if (heuristica.encontrado) {
    if (heuristica.semGarantia) {
      return {
        elegivel: false,
        motivo: "sem_garantia_na_conversa",
        ehContrato: false,
        servico,
        praga,
        prazoMeses: null,
        origemPrazo: "sem_garantia",
        dataGanho,
        vencimentoGarantia: null,
        avisoAgendadoPara: null,
        jaPreenchidoNoGhl: false,
      };
    }

    if (heuristica.prazoMeses) {
      const vencimento = adicionarMesesYYYYMMDD(dataGanho, heuristica.prazoMeses);
      return {
        elegivel: true,
        motivo: "prazo_mencionado_conversa",
        ehContrato: false,
        servico,
        praga,
        prazoMeses: heuristica.prazoMeses,
        origemPrazo: "conversa_heuristica",
        dataGanho,
        vencimentoGarantia: vencimento,
        avisoAgendadoPara: subtrairDiasYYYYMMDD(vencimento, antecedenciaDias),
        jaPreenchidoNoGhl: false,
      };
    }
  }

  // 2. Se a conversa cita "garantia" mas a heurística não extraiu, consulta a IA
  const mencionaGarantiaOuContrato = (mensagens || []).some((m) =>
    /garantia|contrato\s+mensal|plano\s+mensal/i.test(String(m?.body || ""))
  );
  if (usarIA && mencionaGarantiaOuContrato) {
    const iaRes = await extrairGarantiaViaIA(mensagens).catch(() => null);
    if (iaRes?.eh_contrato) {
      return {
        elegivel: false,
        motivo: "cliente_de_contrato_conversa",
        ehContrato: true,
        servico,
        praga,
        prazoMeses: null,
        origemPrazo: "contrato",
        dataGanho,
        vencimentoGarantia: null,
        avisoAgendadoPara: null,
        jaPreenchidoNoGhl: false,
      };
    }
    if (iaRes?.sem_garantia) {
      return {
        elegivel: false,
        motivo: "sem_garantia_ia",
        ehContrato: false,
        servico,
        praga,
        prazoMeses: null,
        origemPrazo: "sem_garantia",
        dataGanho,
        vencimentoGarantia: null,
        avisoAgendadoPara: null,
        jaPreenchidoNoGhl: false,
      };
    }
    const mesesIa = Number(iaRes?.prazo_meses);
    if (Number.isFinite(mesesIa) && mesesIa >= 1 && mesesIa <= 36) {
      const prazo = Math.round(mesesIa);
      const vencimento = adicionarMesesYYYYMMDD(dataGanho, prazo);
      return {
        elegivel: true,
        motivo: "prazo_extraido_ia",
        ehContrato: false,
        servico,
        praga,
        prazoMeses: prazo,
        origemPrazo: "conversa_ia",
        dataGanho,
        vencimentoGarantia: vencimento,
        avisoAgendadoPara: subtrairDiasYYYYMMDD(vencimento, antecedenciaDias),
        jaPreenchidoNoGhl: false,
      };
    }
  }

  // 3. Regra padrão: serviço avulso de controle de pragas (Dedetização / Descupinização ou Praga preenchida) -> 4 meses
  const servicosElegiveis = (cfgGarantia.servicosElegiveisAvulso || []).map((s) =>
    s.toLocaleLowerCase("pt-BR")
  );
  const pragasElegiveis = (cfgGarantia.pragasElegiveisAvulso || []).map((p) =>
    p.toLocaleLowerCase("pt-BR")
  );

  const servicoMatch = Boolean(
    servico && servicosElegiveis.includes(servico.toLocaleLowerCase("pt-BR"))
  );
  const pragaMatch = Boolean(
    praga && pragasElegiveis.includes(praga.toLocaleLowerCase("pt-BR"))
  );

  if (servicoMatch || pragaMatch) {
    const vencimento = adicionarMesesYYYYMMDD(dataGanho, prazoPadrao);
    return {
      elegivel: true,
      motivo: "padrao_avulso_pragas",
      ehContrato: false,
      servico,
      praga,
      prazoMeses: prazoPadrao,
      origemPrazo: "padrao_avulso",
      dataGanho,
      vencimentoGarantia: vencimento,
      avisoAgendadoPara: subtrairDiasYYYYMMDD(vencimento, antecedenciaDias),
      jaPreenchidoNoGhl: false,
    };
  }

  return {
    elegivel: false,
    motivo: "servico_sem_garantia_padrao",
    ehContrato: false,
    servico,
    praga,
    prazoMeses: null,
    origemPrazo: "sem_garantia",
    dataGanho,
    vencimentoGarantia: null,
    avisoAgendadoPara: null,
    jaPreenchidoNoGhl: false,
  };
}

/**
 * Monta a mensagem de aviso de vencimento de garantia no padrão *Bia - Atendimento:* (sem emojis).
 */
export function montarMensagemVencimentoGarantia({
  contact,
  servico,
  praga,
  vencimentoGarantia,
}) {
  const nome = sanitizarNomeParaSaudacao(contact?.firstName || contact?.name || "");
  const saudacao = nome ? `Olá, ${nome}! Tudo bem?` : "Olá! Tudo bem?";

  const descricaoServico = (() => {
    if (servico && praga) {
      return `do serviço de ${servico.toLocaleLowerCase("pt-BR")} (${praga.toLocaleLowerCase("pt-BR")})`;
    }
    if (servico) {
      return `do serviço de ${servico.toLocaleLowerCase("pt-BR")}`;
    }
    if (praga) {
      return `do controle de ${praga.toLocaleLowerCase("pt-BR")}`;
    }
    return "da sua última aplicação";
  })();

  const dataBR = formatarDataBR(vencimentoGarantia);
  const trechoData = dataBR ? ` no dia ${dataBR}` : " em breve";

  const corpo = [
    saudacao,
    `Passando para avisar que a garantia ${descricaoServico} realizado com a GITEX está vencendo${trechoData}.`,
    "Você gostaria de agendar uma nova aplicação preventiva?",
  ].join("\n");

  return formatarMensagemBia(corpo);
}

/**
 * Executa a rodada de disparo de avisos de vencimento de garantia (seg a sex, 09:00 às 16:30).
 */
export async function executarRodadaGarantia({
  ghl,
  repo,
  config = getClienteConfig(),
  flags = {},
  dryRun = true,
  ignorarJanelaComercial = false,
  agoraMs = Date.now(),
}) {
  const dentroJanela = estaNaJanelaGarantia(agoraMs, config);
  const hoje = dataBrasiliaYYYYMMDD(agoraMs);
  const limite = Number(flags.garantiaMaxPorRodada || config.garantia?.maxPorRodada || 10);
  const antecedenciaDias = Number(config.garantia?.antecedenciaAvisoDias || 7);

  const resumo = {
    dryRun: Boolean(dryRun),
    dentroJanelaComercial: dentroJanela,
    dataReferencia: hoje,
    verificados: 0,
    enviados: 0,
    simuladosEnvio: 0,
    cancelados: 0,
    reagendados: 0,
    erros: 0,
    detalhes: [],
  };

  if (!dentroJanela && !ignorarJanelaComercial) {
    return resumo;
  }

  const pendentes = await repo.listarGarantiasParaAvisar(ghl.locationId, hoje, limite);
  const campoVencId = config.camposComerciais?.vencimentoGarantia?.ghlFieldId;
  const campoContratoId = config.camposComerciais?.clienteDeContrato?.ghlFieldId;
  const tagEnviado = config.garantia?.tagAvisoEnviado || "aviso-garantia-enviado";

  for (const item of pendentes) {
    resumo.verificados++;
    try {
      const contact = await ghl.getContact(item.contact_id);
      const tags = normalizarTags(contact?.tags);

      if (tags.some((t) => TAGS_BLOQUEIO_GARANTIA.has(t))) {
        if (!dryRun) {
          await repo.atualizarStatusGarantia(ghl.locationId, item.opportunity_id, {
            status: "ignorado",
            observacao: "Tag de exclusão no contato",
          });
        }
        resumo.cancelados++;
        resumo.detalhes.push({
          opportunityId: item.opportunity_id,
          acao: "cancelado_tag_bloqueio",
        });
        continue;
      }

      // Revalida a oportunidade original e checa se há nova oportunidade aberta no funil
      const [opp, oppsContato] = await Promise.all([
        ghl.getOpportunity(item.opportunity_id).catch(() => null),
        ghl.getOpportunitiesByContact(item.contact_id).catch(() => []),
      ]);

      if (opp) {
        const contratoAtual = lerCampoCustomizadoOportunidade(opp, campoContratoId);
        if (contratoAtual && contratoAtual.toLocaleLowerCase("pt-BR").includes("contrato")) {
          if (!dryRun) {
            await repo.atualizarStatusGarantia(ghl.locationId, item.opportunity_id, {
              status: "cancelado_contrato",
              observacao: "Oportunidade marcada como Cliente de Contrato no GHL",
            });
          }
          resumo.cancelados++;
          resumo.detalhes.push({
            opportunityId: item.opportunity_id,
            acao: "cancelado_contrato",
          });
          continue;
        }

        // Se o comercial alterou manualmente o campo Vencimento Garantia no GHL para uma data futura
        const vencGhl = normalizarDataCampoGHL(lerCampoCustomizadoOportunidade(opp, campoVencId));
        const vencBanco = normalizarDataCampoGHL(item.vencimento_garantia);
        if (vencGhl && vencBanco && vencGhl !== vencBanco) {
          const novoAviso = subtrairDiasYYYYMMDD(vencGhl, antecedenciaDias);
          if (novoAviso && novoAviso > hoje) {
            if (!dryRun) {
              await repo.atualizarStatusGarantia(ghl.locationId, item.opportunity_id, {
                status: "ativo",
                vencimentoGarantia: vencGhl,
                avisoAgendadoPara: novoAviso,
                observacao: `Data sincronizada do GHL (${vencGhl})`,
              });
            }
            resumo.reagendados++;
            resumo.detalhes.push({
              opportunityId: item.opportunity_id,
              acao: "reagendado_por_edicao_ghl",
              vencimentoGhl: vencGhl,
              novoAviso,
            });
            continue;
          }
        }
      }

      // Se já existe outra oportunidade aberta no Funil Principal ou em Clientes Recorrentes, não dispara aviso repetido
      const funisMonitorados = new Set(
        [config.ghl.pipelineId, config.ghl.pipelineRecorrentesId].filter(Boolean)
      );
      const temNovaOppAberta = (oppsContato || []).some(
        (o) =>
          o.id !== item.opportunity_id &&
          funisMonitorados.has(o.pipelineId) &&
          o.status === "open"
      );
      if (temNovaOppAberta) {
        if (!dryRun) {
          await repo.atualizarStatusGarantia(ghl.locationId, item.opportunity_id, {
            status: "cancelado_nova_opp",
            observacao: "Contato já possui oportunidade aberta no funil",
          });
        }
        resumo.cancelados++;
        resumo.detalhes.push({
          opportunityId: item.opportunity_id,
          acao: "cancelado_nova_oportunidade_aberta",
        });
        continue;
      }

      const vencimentoStr = normalizarDataCampoGHL(item.vencimento_garantia);
      const mensagem = montarMensagemVencimentoGarantia({
        contact,
        servico: item.servico,
        praga: item.praga,
        vencimentoGarantia: vencimentoStr,
      });

      if (dryRun) {
        resumo.simuladosEnvio++;
        resumo.detalhes.push({
          opportunityId: item.opportunity_id,
          acao: "simulado_envio",
          vencimentoGarantia: vencimentoStr,
          mensagem,
        });
        continue;
      }

      const envio = await ghl.sendMessage({
        contactId: item.contact_id,
        message: mensagem,
        type: "SMS",
      });

      const msgId = envio?.messageId || envio?.id || envio?.message?.id || null;

      // Cria automaticamente a nova oportunidade em Clientes Recorrentes -> Aguardando Contato
      let novaOportunidadeId = null;
      const pipeRecId = config.ghl.pipelineRecorrentesId;
      const stageAguardandoId = config.ghl.etapasRecorrentes?.aguardandoContato;
      if (pipeRecId && stageAguardandoId && typeof ghl.createOpportunity === "function") {
        const nomeContato =
          `${contact?.firstName || ""} ${contact?.lastName || ""}`.trim() ||
          String(contact?.name || "").trim() ||
          "Renovação Garantia";
        const customFieldsNova = [];
        if (item.servico && config.camposComerciais?.servico?.ghlFieldId) {
          customFieldsNova.push({
            id: config.camposComerciais.servico.ghlFieldId,
            field_value: item.servico,
          });
        }
        if (item.praga && config.camposComerciais?.praga?.ghlFieldId) {
          customFieldsNova.push({
            id: config.camposComerciais.praga.ghlFieldId,
            field_value: item.praga,
          });
        }
        if (contact?.city && config.camposComerciais?.cidade?.ghlFieldId) {
          customFieldsNova.push({
            id: config.camposComerciais.cidade.ghlFieldId,
            field_value: String(contact.city).trim(),
          });
        }
        const criada = await ghl
          .createOpportunity({
            pipelineId: pipeRecId,
            pipelineStageId: stageAguardandoId,
            contactId: item.contact_id,
            name: `${nomeContato} — Renovação Garantia`,
            status: "open",
            source: "Renovação Garantia",
            ...(customFieldsNova.length ? { customFields: customFieldsNova } : {}),
          })
          .catch(() => null);
        novaOportunidadeId = criada?.id || null;
      }

      await repo.atualizarStatusGarantia(ghl.locationId, item.opportunity_id, {
        status: "enviado",
        ghlMessageId: msgId,
        observacao: novaOportunidadeId
          ? `Aviso enviado e card criado em Clientes Recorrentes (${novaOportunidadeId})`
          : "Aviso de vencimento enviado via WhatsApp",
      });

      await ghl.addContactTags(item.contact_id, [tagEnviado]).catch(() => null);

      resumo.enviados++;
      resumo.detalhes.push({
        opportunityId: item.opportunity_id,
        acao: "enviado",
        vencimentoGarantia: vencimentoStr,
        ghlMessageId: msgId,
        novaOportunidadeRecorrenteId: novaOportunidadeId,
      });
    } catch (err) {
      resumo.erros++;
      resumo.detalhes.push({
        opportunityId: item.opportunity_id,
        acao: "erro",
        erro: String(err?.message || err).slice(0, 180),
      });
    }
  }

  return resumo;
}
