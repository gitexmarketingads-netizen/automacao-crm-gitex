import crypto from "node:crypto";
import { getClienteConfig } from "../lib/config.js";
import { criarClienteGHL } from "../lib/ghl.js";

const CACHE_TTL_MS = 30_000;
const cache = new Map();

const COOKIE_NAME = "gitex_agenda_session";
const SESSION_TTL_SECONDS = 30 * 24 * 60 * 60; // 30 dias

function getAuthCredentials() {
  return {
    username: String(process.env.AGENDA_LOGIN_USER || "gitex").trim(),
    password: String(process.env.AGENDA_LOGIN_PASS || "Rodrigo@Agenda1"),
  };
}

function getSigningSecret() {
  const base =
    process.env.AGENDA_AUTH_SECRET ||
    process.env.CRON_SECRET ||
    process.env.GHL_API_KEY ||
    "gitex-agenda-fallback-secret";
  return crypto.createHash("sha256").update(`gitex-agenda-v1:${base}`).digest();
}

function safeEqualString(a, b) {
  const bufA = Buffer.from(String(a ?? ""), "utf8");
  const bufB = Buffer.from(String(b ?? ""), "utf8");
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function criarTokenSessao(username) {
  const exp = Math.floor(Date.now() / 1000) + SESSION_TTL_SECONDS;
  const payload = Buffer.from(JSON.stringify({ u: username, exp })).toString("base64url");
  const sig = crypto
    .createHmac("sha256", getSigningSecret())
    .update(payload)
    .digest("base64url");
  return `${payload}.${sig}`;
}

function verificarTokenSessao(token) {
  if (!token || typeof token !== "string") return null;
  const parts = token.split(".");
  if (parts.length !== 2) return null;
  const [payload, sig] = parts;
  const expectedSig = crypto
    .createHmac("sha256", getSigningSecret())
    .update(payload)
    .digest("base64url");

  if (!safeEqualString(sig, expectedSig)) return null;

  try {
    const parsed = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    if (!parsed?.u || !parsed?.exp) return null;
    if (Math.floor(Date.now() / 1000) > Number(parsed.exp)) return null;
    return parsed;
  } catch {
    return null;
  }
}

function parseCookies(cookieHeader = "") {
  const out = {};
  if (!cookieHeader) return out;
  for (const part of String(cookieHeader).split(";")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    try {
      out[k] = decodeURIComponent(v);
    } catch {
      out[k] = v;
    }
  }
  return out;
}

function isHttpsRequest(req) {
  const proto = String(req.headers?.["x-forwarded-proto"] || "").toLowerCase();
  const host = String(req.headers?.host || "").toLowerCase();
  if (proto.includes("https")) return true;
  if (host.startsWith("127.0.0.1") || host.startsWith("localhost")) return false;
  return Boolean(process.env.VERCEL);
}

function buildSessionCookie(req, value, maxAgeSeconds) {
  const https = isHttpsRequest(req);
  const attrs = [
    `${COOKIE_NAME}=${encodeURIComponent(value)}`,
    "Path=/",
    "HttpOnly",
    `Max-Age=${maxAgeSeconds}`,
    https ? "SameSite=None" : "SameSite=Lax",
  ];
  if (https) attrs.push("Secure");
  return attrs.join("; ");
}

async function readJsonBody(req) {
  if (req.body && typeof req.body === "object") return req.body;
  if (typeof req.body === "string") {
    try {
      return JSON.parse(req.body);
    } catch {
      return {};
    }
  }
  const chunks = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch {
    return {};
  }
}

function extrairCampoCustom(customFields, fieldId) {
  if (!Array.isArray(customFields) || !fieldId) return null;
  const item = customFields.find((f) => f.id === fieldId);
  if (!item) return null;
  const val = item.fieldValue ?? item.fieldValueString ?? item.value ?? null;
  if (val === null || val === undefined) return null;
  if (Array.isArray(val)) return val.filter(Boolean).join(", ") || null;
  const str = String(val).trim();
  return str || null;
}

function normalizarTitulo(title = "") {
  const limpo = String(title || "").trim();
  const lower = limpo.toLowerCase();

  let categoria = "outro";
  let resto = limpo;

  if (lower.startsWith("visita agendada")) {
    categoria = "visita";
    resto = limpo.replace(/^visita agendada\s*:?\s*/i, "").trim();
  } else if (lower.startsWith("serviço agendado") || lower.startsWith("servico agendado")) {
    categoria = "servico";
    resto = limpo.replace(/^servi[cç]o agendado\s*:?\s*/i, "").trim();
  }

  let servicoTitulo = null;
  let pragaTitulo = null;

  if (resto) {
    const partes = resto.split(/\s+-\s+/);
    if (partes.length >= 2) {
      servicoTitulo = partes[0].trim();
      pragaTitulo = partes.slice(1).join(" - ").trim();
    } else if (categoria !== "outro") {
      servicoTitulo = resto;
    }
  }

  return { categoria, servicoTitulo, pragaTitulo, tituloOriginal: limpo };
}

function mapearAtendente(userId, atendentesConfig = {}) {
  if (!userId) return null;
  for (const [, info] of Object.entries(atendentesConfig)) {
    if (info?.userId === userId) {
      return info.nome;
    }
  }
  return null;
}

async function mapConcorrente(items, limite, fn) {
  const results = new Array(items.length);
  let idx = 0;

  async function worker() {
    while (idx < items.length) {
      const current = idx++;
      results[current] = await fn(items[current], current);
    }
  }

  const workers = Array.from({ length: Math.min(limite, items.length) }, () => worker());
  await Promise.all(workers);
  return results;
}

async function fetchJsonGhl(baseUrl, apiKey, path, version = "2021-04-15") {
  const res = await fetch(`${baseUrl}${path}`, {
    headers: {
      Authorization: `Bearer ${apiKey.trim()}`,
      Version: version,
      Accept: "application/json",
    },
  });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = { raw: text };
  }
  if (!res.ok) {
    const err = new Error(`GHL GET ${path} falhou (${res.status}): ${text.slice(0, 200)}`);
    err.status = res.status;
    throw err;
  }
  return json;
}

export async function buscarAgendaGhl({ startMs, endMs, forceRefresh = false } = {}) {
  const config = getClienteConfig();
  const baseUrl = process.env.GHL_API_BASE_URL || "https://services.leadconnectorhq.com";
  const apiKey = process.env.GHL_API_KEY;
  const locationId = process.env.GHL_LOCATION_ID || config?.ghl?.locationId;

  if (!apiKey || !locationId) {
    throw new Error("GHL_API_KEY ou GHL_LOCATION_ID não configuradas.");
  }

  const now = Date.now();
  const inicio = Number.isFinite(startMs) ? startMs : now - 14 * 86_400_000;
  const fim = Number.isFinite(endMs) ? endMs : now + 30 * 86_400_000;

  const cacheKey = `${locationId}:${Math.floor(inicio / 60_000)}:${Math.floor(fim / 60_000)}`;
  const cached = cache.get(cacheKey);
  if (!forceRefresh && cached && now - cached.ts < CACHE_TTL_MS) {
    return cached.data;
  }

  const calResp = await fetchJsonGhl(
    baseUrl,
    apiKey,
    `/calendars/?locationId=${encodeURIComponent(locationId)}`,
    "2021-04-15"
  );
  const calendarios = (calResp?.calendars || []).map((c) => ({
    id: c.id,
    name: c.name,
    eventColor: c.eventColor || "#039BE5",
    calendarType: c.calendarType || "event",
  }));

  const eventosPorCal = await Promise.all(
    calendarios.map(async (cal) => {
      const qs = new URLSearchParams({
        locationId,
        calendarId: cal.id,
        startTime: String(inicio),
        endTime: String(fim),
      });
      const resp = await fetchJsonGhl(baseUrl, apiKey, `/calendars/events?${qs.toString()}`, "2021-04-15");
      return (resp?.events || [])
        .filter((ev) => !ev.deleted)
        .map((ev) => ({ ...ev, calendarName: cal.name }));
    })
  );

  const eventosBrutos = eventosPorCal
    .flat()
    .sort((a, b) => new Date(a.startTime).getTime() - new Date(b.startTime).getTime());

  const ghl = criarClienteGHL({ apiKey, locationId, baseUrl });
  const contactIds = [...new Set(eventosBrutos.map((e) => e.contactId).filter(Boolean))];

  const contatosMap = new Map();
  const oppsMap = new Map();

  await mapConcorrente(contactIds, 6, async (contactId) => {
    const [contactRes, oppsRes] = await Promise.allSettled([
      ghl.getContact(contactId),
      ghl.getOpportunitiesByContact(contactId),
    ]);
    if (contactRes.status === "fulfilled" && contactRes.value) {
      contatosMap.set(contactId, contactRes.value);
    }
    if (oppsRes.status === "fulfilled" && Array.isArray(oppsRes.value)) {
      oppsMap.set(contactId, oppsRes.value);
    }
  });

  const campos = config?.camposComerciais || {};
  const atendentes = config?.ghl?.atendentes || {};
  const etapas = config?.ghl?.etapas || {};

  const eventos = eventosBrutos.map((ev) => {
    const contato = ev.contactId ? contatosMap.get(ev.contactId) : null;
    const opps = ev.contactId ? oppsMap.get(ev.contactId) || [] : [];

    // Prioriza oportunidade aberta mais recente, senão a última oportunidade do contato
    const opp =
      opps.find((o) => o.status === "open") ||
      opps.sort((a, b) => new Date(b.updatedAt || 0) - new Date(a.updatedAt || 0))[0] ||
      null;

    const parsed = normalizarTitulo(ev.title);
    const customFieldsOpp = opp?.customFields || [];
    const customFieldsContact = contato?.customFields || [];

    const servicoOpp =
      extrairCampoCustom(customFieldsOpp, campos?.servico?.ghlFieldId) ||
      extrairCampoCustom(customFieldsContact, campos?.servico?.ghlFieldId);
    const pragaOpp =
      extrairCampoCustom(customFieldsOpp, campos?.praga?.ghlFieldId) ||
      extrairCampoCustom(customFieldsContact, campos?.praga?.ghlFieldId);
    const tipoImovel =
      extrairCampoCustom(customFieldsOpp, campos?.tipoImovel?.ghlFieldId) ||
      extrairCampoCustom(customFieldsContact, campos?.tipoImovel?.ghlFieldId);
    const cidade =
      extrairCampoCustom(customFieldsOpp, campos?.cidade?.ghlFieldId) ||
      extrairCampoCustom(customFieldsContact, campos?.cidade?.ghlFieldId) ||
      contato?.city ||
      null;
    const contratoRaw =
      extrairCampoCustom(customFieldsOpp, campos?.clienteDeContrato?.ghlFieldId) ||
      extrairCampoCustom(customFieldsContact, campos?.clienteDeContrato?.ghlFieldId);
    const isContrato = Boolean(
      contratoRaw &&
        (contratoRaw.toLowerCase().includes("contrato") || contratoRaw.toLowerCase() === "sim")
    );

    // Determina categoria final (visita vs servico vs outro)
    let categoria = parsed.categoria;
    if (categoria === "outro" && opp?.pipelineStageId) {
      if (opp.pipelineStageId === etapas.visitaAgendada) categoria = "visita";
      else if (opp.pipelineStageId === etapas.servicoAgendado) categoria = "servico";
    }

    const nomeContato =
      [contato?.firstName, contato?.lastName].filter(Boolean).join(" ").trim() ||
      contato?.name ||
      contato?.contactName ||
      (parsed.categoria === "outro" ? parsed.tituloOriginal : "Cliente sem nome");

    const telefone = contato?.phone || null;
    const telefoneDigitos = telefone ? telefone.replace(/\D/g, "") : null;

    const responsavel =
      mapearAtendente(ev.assignedUserId, atendentes) ||
      mapearAtendente(opp?.assignedTo, atendentes) ||
      mapearAtendente(contato?.assignedTo, atendentes) ||
      null;

    const valor = Number(opp?.monetaryValue || 0) || null;
    const status = String(ev.appointmentStatus || ev.appoinmentStatus || "confirmed").toLowerCase();

    return {
      id: ev.id,
      calendarId: ev.calendarId,
      calendarName: ev.calendarName,
      startTime: ev.startTime,
      endTime: ev.endTime,
      status,
      categoria,
      tituloOriginal: parsed.tituloOriginal,
      cliente: nomeContato,
      telefone,
      whatsappUrl: telefoneDigitos ? `https://wa.me/${telefoneDigitos}` : null,
      ghlContactUrl: ev.contactId
        ? `https://app.gohighlevel.com/v2/location/${locationId}/contacts/detail/${ev.contactId}`
        : null,
      servico: servicoOpp || parsed.servicoTitulo || (categoria === "outro" ? "Agendamento Manual" : "Serviço Geral"),
      praga: pragaOpp || parsed.pragaTitulo || null,
      tipoImovel,
      cidade,
      endereco: ev.address || contato?.address1 || null,
      notas: ev.notes || null,
      isContrato,
      valor,
      responsavel,
      etapaStatus: opp?.status || null,
      tags: Array.isArray(contato?.tags) ? contato.tags : [],
    };
  });

  const payload = {
    cliente: config?.cliente || "GITEX Limeira",
    timezone: config?.timezone || "America/Sao_Paulo",
    locationId,
    geradoEm: new Date().toISOString(),
    intervalo: {
      startTime: new Date(inicio).toISOString(),
      endTime: new Date(fim).toISOString(),
    },
    calendarios,
    servicosCatalogo: campos?.servico?.opcoes || [],
    eventos,
  };

  cache.set(cacheKey, { ts: now, data: payload });
  return payload;
}

export default async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Robots-Tag", "noindex, nofollow, noarchive");

  if (req.method === "OPTIONS") {
    return res.status(204).end();
  }

  // Login / Logout via POST ou DELETE na mesma rota /api/agenda (compatível com rewrite do subdomínio)
  if (req.method === "DELETE") {
    res.setHeader("Set-Cookie", buildSessionCookie(req, "", 0));
    return res.status(200).json({ ok: true, authenticated: false });
  }

  if (req.method === "POST") {
    const body = await readJsonBody(req);
    if (body?.action === "logout") {
      res.setHeader("Set-Cookie", buildSessionCookie(req, "", 0));
      return res.status(200).json({ ok: true, authenticated: false });
    }

    const creds = getAuthCredentials();
    const userInput = String(body?.username || "").trim().toLowerCase();
    const passInput = String(body?.password || "");

    const userOk = safeEqualString(userInput, creds.username.toLowerCase());
    const passOk = safeEqualString(passInput, creds.password);

    if (!userOk || !passOk) {
      return res.status(401).json({
        ok: false,
        authenticated: false,
        error: "Usuário ou senha inválidos.",
      });
    }

    const token = criarTokenSessao(creds.username);
    res.setHeader("Set-Cookie", buildSessionCookie(req, token, SESSION_TTL_SECONDS));
    return res.status(200).json({
      ok: true,
      authenticated: true,
      user: creds.username,
    });
  }

  if (req.method !== "GET") {
    return res.status(405).json({ error: "Método não permitido." });
  }

  // Proteção por cookie de sessão em GET /api/agenda
  const cookies = parseCookies(req.headers?.cookie || "");
  const session = verificarTokenSessao(cookies[COOKIE_NAME]);
  if (!session) {
    return res.status(401).json({
      authenticated: false,
      error: "Autenticação necessária.",
    });
  }

  try {
    const startMs = req.query?.startTime ? Number(req.query.startTime) : undefined;
    const endMs = req.query?.endTime ? Number(req.query.endTime) : undefined;
    const forceRefresh = req.query?.refresh === "1";

    const data = await buscarAgendaGhl({ startMs, endMs, forceRefresh });
    return res.status(200).json({ ...data, authenticated: true, user: session.u });
  } catch (err) {
    console.error("[api/agenda] Erro:", err);
    return res.status(err?.status || 500).json({
      error: "Falha ao carregar agenda do GoHighLevel.",
      detail: err?.message || String(err),
    });
  }
}
