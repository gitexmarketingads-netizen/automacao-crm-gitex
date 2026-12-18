// Reconciliação automática de contatos +1800555 (WhatsApp LID no Stevo) usando uazapiGO / Orkesio em modo somente leitura.
// - Se o telefone +55 real ainda não existe no GHL: atualiza o telefone do próprio contato.
// - Se o telefone +55 real já existe (duplicado): transfere tags + custom fields (incl. GCLID/GBRAID/WBRAID)
//   para o contato real e exclui o contato +1800555 (exceto se o fake tiver oportunidade ganha).

const GHL_BASE = (process.env.GHL_API_BASE_URL || 'https://services.leadconnectorhq.com').replace(/\/$/, '');
const GHL_VERSION = '2021-07-28';

// Tags de controle operacional do contato fake que NÃO devem ser copiadas para o contato real.
const TAGS_NAO_COPIAR = new Set([
  'recebeu-followup',
  'sem-follow',
  'lid-duplicado',
  'lid-duplicado-revisar',
  'lid-pronto-excluir',
  'pos-venda-ia',
  'pos-venda-aguardando-agradecimento',
  'aviso-garantia-enviado',
]);

function normTag(tag) {
  return String(tag || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .trim()
    .toLowerCase();
}

export function normalizarTelefoneBr(raw) {
  const digitos = String(raw || '').replace(/\D+/g, '');
  if (!digitos || !digitos.startsWith('55')) return null;
  if (digitos.length === 13) {
    return `+${digitos}`;
  }
  if (digitos.length === 12) {
    // Celulares brasileiros sem o 9º dígito (iniciados em 6-9) são padronizados para 13 dígitos (+55 DD 9XXXXXXXX),
    // igual ao formato salvo pelo Stevo no GHL. Telefones fixos (2-5) mantêm 12 dígitos.
    if (/[6-9]/.test(digitos[4])) {
      return `+${digitos.slice(0, 4)}9${digitos.slice(4)}`;
    }
    return `+${digitos}`;
  }
  return null;
}

export function variacoesTelefoneBr(phoneE164) {
  const digitos = String(phoneE164 || '').replace(/\D+/g, '');
  const set = new Set();
  if (!digitos) return [];
  set.add(`+${digitos}`);
  // Variação com/sem 9º dígito após o DDD (55 + DD + 8/9 dígitos)
  if (digitos.startsWith('55') && digitos.length === 13 && digitos[4] === '9') {
    set.add(`+${digitos.slice(0, 4)}${digitos.slice(5)}`);
  } else if (digitos.startsWith('55') && digitos.length === 12) {
    set.add(`+${digitos.slice(0, 4)}9${digitos.slice(4)}`);
  }
  return [...set];
}

export function mascararTelefone(phone) {
  const d = String(phone || '').replace(/\D+/g, '');
  if (d.length < 6) return phone || '';
  return `+${d.slice(0, 4)}***${d.slice(-4)}`;
}

async function ghlFetch(path, { method = 'GET', body, apiKey } = {}) {
  const key = apiKey || process.env.GHL_API_KEY;
  if (!key) throw new Error('GHL_API_KEY ausente');
  const res = await fetch(`${GHL_BASE}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${key}`,
      Version: GHL_VERSION,
      Accept: 'application/json',
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = { raw: text.slice(0, 200) };
  }
  if (!res.ok) {
    throw new Error(`GHL ${method} ${path} -> ${res.status}: ${JSON.stringify(data).slice(0, 200)}`);
  }
  return data;
}

async function buscarChatDiretoPorLidUazapi({ uazapiUrl, uazapiToken, lidDigits }) {
  const base = String(uazapiUrl || '').replace(/\/$/, '');
  const res = await fetch(`${base}/chat/find`, {
    method: 'POST',
    headers: {
      token: uazapiToken,
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    body: JSON.stringify({
      wa_chatlid: `${lidDigits}@lid`,
      limit: 1,
    }),
  });
  if (!res.ok) return null;
  const data = await res.json();
  const list = Array.isArray(data) ? data : (data?.chats || data?.data || []);
  return list[0] || null;
}

async function carregarChatsUazapi({ uazapiUrl, uazapiToken, maxChats = 100 }) {
  const base = String(uazapiUrl || '').replace(/\/$/, '');
  const chats = [];
  for (let offset = 0; offset < maxChats; offset += 50) {
    const res = await fetch(`${base}/chat/find`, {
      method: 'POST',
      headers: {
        token: uazapiToken,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({
        wa_isGroup: false,
        limit: Math.min(50, maxChats - offset),
        offset,
        sort: '-wa_lastMsgTimestamp',
      }),
    });
    if (!res.ok) {
      throw new Error(`uazapiGO /chat/find -> ${res.status}`);
    }
    const data = await res.json();
    const list = Array.isArray(data) ? data : (data?.chats || data?.data || []);
    chats.push(...list);
    if (list.length < 50) break;
  }
  return chats;
}

function extrairTelefoneChatUazapi(chat) {
  const direto = normalizarTelefoneBr(chat?.phone);
  if (direto) return direto;
  const chatId = String(chat?.wa_chatid || '');
  if (chatId.endsWith('@s.whatsapp.net') || chatId.endsWith('@c.us')) {
    return normalizarTelefoneBr(chatId.split('@')[0]);
  }
  return null;
}

export function extrairLidCompletoDeTexto(texto) {
  const match = String(texto || '').match(/\b(\d{13,16})\b/);
  return match ? match[1] : null;
}

function escolherChatCorrespondente({ fakeContact, fakeOpps, byLidFull, byLid4 }) {
  const last4 = String(fakeContact?.phone || '').replace(/\D+/g, '').slice(-4);
  if (last4.length !== 4) return { ok: false, motivo: 'telefone_invalido' };

  // 1. Tenta extrair LID completo (13-16 dígitos) do nome do contato ou do nome das oportunidades
  const possiveisLids = new Set();
  for (const txt of [fakeContact?.contactName, fakeContact?.firstName, ...(fakeOpps || []).map(o => o?.name)]) {
    const lid = extrairLidCompletoDeTexto(txt);
    if (lid && lid.endsWith(last4)) possiveisLids.add(lid);
  }

  // Se já sabemos o LID completo do contato/oportunidade, NUNCA usar fallback de 4 dígitos (evita colisão entre pessoas diferentes).
  if (possiveisLids.size > 0) {
    for (const lid of possiveisLids) {
      const chat = byLidFull.get(lid);
      if (chat) {
        const phone = extrairTelefoneChatUazapi(chat);
        if (!phone) return { ok: false, motivo: 'chat_sem_telefone_br', lid: chat.wa_chatlid };
        return { ok: true, criterio: 'lid_exato', chat, phone, lid: chat.wa_chatlid };
      }
    }
    return { ok: false, motivo: 'lid_exato_nao_encontrado_uazapi' };
  }

  // 2. Fallback seguro quando não temos o LID completo: busca pelos 4 últimos dígitos do wa_chatlid
  //    exigindo compatibilidade temporal (o chat na uazapiGO não pode ter terminado antes do contato nascer no GHL).
  const fakeTs = Date.parse(fakeContact?.dateAdded || '') || 0;
  const candidatos = (byLid4.get(last4) || []).filter(c => {
    if (!extrairTelefoneChatUazapi(c)) return false;
    if (fakeTs > 0) {
      const tsRaw = Number(c?.wa_lastMsgTimestamp || 0);
      const tsMs = tsRaw > 1e12 ? tsRaw : tsRaw * 1000;
      // Chat precisa ter atividade a partir de (dateAdded - 24h); se a última msg foi muito antes do contato existir, é outra pessoa.
      if (tsMs > 0 && tsMs < fakeTs - 24 * 3_600_000) return false;
    }
    return true;
  });

  if (candidatos.length === 0) {
    return { ok: false, motivo: 'nao_encontrado_uazapi' };
  }

  if (candidatos.length === 1) {
    const chat = candidatos[0];
    return {
      ok: true,
      criterio: 'lid_4_digitos_unico',
      chat,
      phone: extrairTelefoneChatUazapi(chat),
      lid: chat.wa_chatlid,
    };
  }

  // Se houver colisão nos 4 últimos dígitos, tenta desempatar por proximidade de timestamp (<= 2h)
  if (fakeTs > 0) {
    const ordenados = candidatos
      .map(chat => {
        const tsRaw = Number(chat?.wa_lastMsgTimestamp || 0);
        const tsMs = tsRaw > 1e12 ? tsRaw : tsRaw * 1000;
        return { chat, diffMs: tsMs > 0 ? Math.abs(tsMs - fakeTs) : Infinity };
      })
      .sort((a, b) => a.diffMs - b.diffMs);

    if (ordenados[0].diffMs <= 2 * 3_600_000 && ordenados[1].diffMs > 24 * 3_600_000) {
      const chat = ordenados[0].chat;
      return {
        ok: true,
        criterio: 'lid_4_digitos_timestamp',
        chat,
        phone: extrairTelefoneChatUazapi(chat),
        lid: chat.wa_chatlid,
      };
    }
  }

  return { ok: false, motivo: 'ambiguo_multiplos_chats', totalCandidatos: candidatos.length };
}

function extrairCustomFieldsMap(contact) {
  const map = new Map();
  const list = Array.isArray(contact?.customFields) ? contact.customFields : [];
  for (const cf of list) {
    if (!cf || !cf.id) continue;
    const val = cf.value;
    const vazio =
      val === null ||
      val === undefined ||
      (typeof val === 'string' && val.trim() === '') ||
      (Array.isArray(val) && val.length === 0);
    if (!vazio) map.set(cf.id, val);
  }
  return map;
}

async function buscarContatoPorTelefone({ locationId, realPhone, excludeId, apiKey }) {
  for (const variant of variacoesTelefoneBr(realPhone)) {
    const res = await ghlFetch('/contacts/search', {
      method: 'POST',
      apiKey,
      body: {
        locationId,
        pageLimit: 5,
        filters: [{ field: 'phone', operator: 'eq', value: variant }],
      },
    });
    const found = (res?.contacts || []).find(c => c.id !== excludeId);
    if (found) return found;
  }
  return null;
}

async function buscarOportunidadesDoContato({ locationId, contactId, apiKey }) {
  const res = await ghlFetch(
    `/opportunities/search?location_id=${encodeURIComponent(locationId)}&contact_id=${encodeURIComponent(contactId)}&limit=20`,
    { apiKey }
  );
  return res?.opportunities || [];
}

async function criarNotaHigieneIdempotente({ contactId, body, apiKey }) {
  try {
    const existing = await ghlFetch(`/contacts/${encodeURIComponent(contactId)}/notes`, { apiKey });
    const notes = existing?.notes || [];
    if (notes.some(n => String(n?.body || '').includes('[Higiene LID]'))) {
      return false;
    }
    await ghlFetch(`/contacts/${encodeURIComponent(contactId)}/notes`, {
      method: 'POST',
      apiKey,
      body: { body },
    });
    return true;
  } catch {
    return false;
  }
}

export async function executarReconciliacaoLid({
  locationId = process.env.GHL_LOCATION_ID,
  apiKey = process.env.GHL_API_KEY,
  uazapiUrl = process.env.UAZAPI_URL,
  uazapiToken = process.env.UAZAPI_TOKEN,
  dry = true,
  excluirDuplicado = true,
  limit = 50,
  maxChats = 500,
  limiteTempoMs = 45_000,
  inicioMs = Date.now(),
} = {}) {
  const resumo = {
    ok: true,
    dry,
    excluirDuplicado,
    contadores: {
      avaliados: 0,
      telefoneAtualizado: 0,
      consolidadoEExcluido: 0,
      consolidadoMantidoOppGanha: 0,
      naoResolvidos: 0,
      erros: 0,
    },
    itens: [],
  };

  if (!locationId || !apiKey) {
    return { ...resumo, ok: false, motivo: 'credenciais_ghl_ausentes' };
  }
  if (!uazapiUrl || !uazapiToken) {
    return { ...resumo, ok: true, executada: false, motivo: 'uazapi_nao_configurada' };
  }

  // 1. Busca contatos +1800555 no GHL
  const searchFakes = await ghlFetch('/contacts/search', {
    method: 'POST',
    apiKey,
    body: {
      locationId,
      pageLimit: Math.max(1, Math.min(100, Number(limit) || 50)),
      sort: [{ field: 'dateAdded', direction: 'desc' }],
      filters: [{ field: 'phone', operator: 'contains', value: '+1800555' }],
    },
  });

  const fakes = (searchFakes?.contacts || []).filter(c => String(c.phone || '').startsWith('+1800555'));
  if (fakes.length === 0) {
    return { ...resumo, executada: true, totalFakes: 0 };
  }

  // 2. Cache lazy dos chats recentes da uazapiGO (só carrega se algum contato não tiver LID completo).
  //    Contatos com LID completo (13-16 dígitos no nome ou oportunidade) usam busca direta instantânea (< 500ms).
  let cacheCarregado = false;
  const byLidFull = new Map();
  const byLid4 = new Map();

  async function garantirCacheChats() {
    if (cacheCarregado) return;
    cacheCarregado = true;
    const chats = await carregarChatsUazapi({ uazapiUrl, uazapiToken, maxChats });
    for (const chat of chats) {
      const lidDigits = String(chat?.wa_chatlid || '').replace(/\D+/g, '');
      if (lidDigits.length >= 4) {
        byLidFull.set(lidDigits, chat);
        const k = lidDigits.slice(-4);
        if (!byLid4.has(k)) byLid4.set(k, []);
        byLid4.get(k).push(chat);
      }
    }
  }

  // 3. Processa cada contato +1800555
  for (const fakeResumo of fakes) {
    if (Date.now() - inicioMs > limiteTempoMs) break;
    resumo.contadores.avaliados++;

    try {
      // Confere o estado real do contato via GET (o índice /contacts/search do GHL pode ficar com cache atrasado).
      const fakeFullAtual = (await ghlFetch(`/contacts/${encodeURIComponent(fakeResumo.id)}`, { apiKey }))?.contact;
      if (!fakeFullAtual || !String(fakeFullAtual.phone || '').startsWith('+1800555')) {
        resumo.itens.push({
          acao: 'ignorado',
          motivo: 'ja_corrigido_cache_search',
          fakeId: fakeResumo.id,
          fakeNome: fakeResumo.contactName || fakeResumo.firstName || '',
        });
        continue;
      }

      const fakeOpps = await buscarOportunidadesDoContato({ locationId, contactId: fakeFullAtual.id, apiKey });

      // Tenta primeiro busca direta instantânea pelo LID completo (13-16 dígitos), sem baixar lista inteira
      const last4 = String(fakeFullAtual.phone || '').replace(/\D+/g, '').slice(-4);
      const lidsExatos = new Set();
      for (const txt of [fakeFullAtual.contactName, fakeFullAtual.firstName, ...(fakeOpps || []).map(o => o?.name)]) {
        const lid = extrairLidCompletoDeTexto(txt);
        if (lid && lid.endsWith(last4)) lidsExatos.add(lid);
      }

      let match = null;
      if (lidsExatos.size > 0) {
        for (const lid of lidsExatos) {
          const chatDireto = await buscarChatDiretoPorLidUazapi({ uazapiUrl, uazapiToken, lidDigits: lid });
          if (chatDireto) {
            const phone = extrairTelefoneChatUazapi(chatDireto);
            match = phone
              ? { ok: true, criterio: 'lid_exato_direto', chat: chatDireto, phone, lid: chatDireto.wa_chatlid }
              : { ok: false, motivo: 'chat_sem_telefone_br', lid: chatDireto.wa_chatlid };
            break;
          }
        }
        if (!match) {
          match = { ok: false, motivo: 'lid_exato_nao_encontrado_uazapi' };
        }
      } else {
        await garantirCacheChats();
        match = escolherChatCorrespondente({
          fakeContact: fakeFullAtual,
          fakeOpps,
          byLidFull,
          byLid4,
        });
      }

      if (!match.ok) {
        resumo.contadores.naoResolvidos++;
        resumo.itens.push({
          acao: 'ignorado',
          motivo: match.motivo,
          fakeId: fakeFullAtual.id,
          fakeNome: fakeFullAtual.contactName || fakeFullAtual.firstName || '',
          fakePhone: fakeFullAtual.phone,
        });
        continue;
      }

      const realPhone = match.phone;
      const existenteResumo = await buscarContatoPorTelefone({
        locationId,
        realPhone,
        excludeId: fakeFullAtual.id,
        apiKey,
      });

      // CENÁRIO A: Telefone real ainda não existe no GHL -> apenas atualiza o telefone do contato
      if (!existenteResumo) {
        if (!dry) {
          await ghlFetch(`/contacts/${encodeURIComponent(fakeFullAtual.id)}`, {
            method: 'PUT',
            apiKey,
            body: { phone: realPhone },
          });
          await criarNotaHigieneIdempotente({
            contactId: fakeFullAtual.id,
            apiKey,
            body: `[Higiene LID] Telefone atualizado automaticamente de ${fakeFullAtual.phone} para ${realPhone} (LID ${match.lid} via uazapiGO).`,
          });
        }
        resumo.contadores.telefoneAtualizado++;
        resumo.itens.push({
          acao: dry ? 'planejado_atualizar_telefone' : 'telefone_atualizado',
          criterio: match.criterio,
          fakeId: fakeFullAtual.id,
          fakeNome: fakeFullAtual.contactName || fakeFullAtual.firstName || '',
          fakePhone: fakeFullAtual.phone,
          realPhoneMascarado: mascararTelefone(realPhone),
          lid: match.lid,
        });
        continue;
      }

      // CENÁRIO B: Contato real já existe (duplicado) -> transfere tags + customFields e exclui o fake
      const masterFullRes = await ghlFetch(`/contacts/${encodeURIComponent(existenteResumo.id)}`, { apiKey });
      const fakeFull = fakeFullAtual;
      const masterFull = masterFullRes?.contact || existenteResumo;

      // Tags a copiar
      const masterTags = Array.isArray(masterFull.tags) ? masterFull.tags : [];
      const masterTagSet = new Set(masterTags.map(normTag));
      const fakeTags = Array.isArray(fakeFull.tags) ? fakeFull.tags : [];
      const tagsParaAdicionar = fakeTags.filter(t => {
        const n = normTag(t);
        return n && !TAGS_NAO_COPIAR.has(n) && !masterTagSet.has(n);
      });

      // Custom fields a copiar (inclui GCLID, GBRAID, WBRAID, CODIGO_WHATSAPP, DATA_HORARIO e quaisquer outros)
      const fakeCf = extrairCustomFieldsMap(fakeFull);
      const masterCf = extrairCustomFieldsMap(masterFull);
      const customFieldsParaCopiar = [];
      for (const [fieldId, val] of fakeCf.entries()) {
        if (!masterCf.has(fieldId)) {
          customFieldsParaCopiar.push({ id: fieldId, value: val });
        }
      }

      const temOppGanhaNoFake = fakeOpps.some(o => String(o?.status || '').toLowerCase() === 'won');
      const deveExcluirFake = excluirDuplicado && !temOppGanhaNoFake;

      if (!dry) {
        const updatePayload = {};
        if (tagsParaAdicionar.length > 0) {
          updatePayload.tags = [...masterTags, ...tagsParaAdicionar];
        }
        if (customFieldsParaCopiar.length > 0) {
          updatePayload.customFields = customFieldsParaCopiar;
        }

        if (Object.keys(updatePayload).length > 0) {
          await ghlFetch(`/contacts/${encodeURIComponent(masterFull.id)}`, {
            method: 'PUT',
            apiKey,
            body: updatePayload,
          });
        }

        const resumoNota = [
          `[Higiene LID] Consolidado a partir do contato duplicado ${fakeFull.contactName || fakeFull.firstName || fakeFull.id} (${fakeFull.phone} / ${match.lid}).`,
          tagsParaAdicionar.length ? `Tags copiadas: ${tagsParaAdicionar.join(', ')}.` : 'Nenhuma tag nova necessária.',
          customFieldsParaCopiar.length ? `Campos personalizados copiados: ${customFieldsParaCopiar.length}.` : 'Nenhum campo personalizado novo.',
          deveExcluirFake ? 'Contato duplicado +1800555 excluído automaticamente.' : 'Contato duplicado mantido para revisão (oportunidade ganha).',
        ].join(' ');

        await criarNotaHigieneIdempotente({
          contactId: masterFull.id,
          apiKey,
          body: resumoNota,
        });

        if (deveExcluirFake) {
          await ghlFetch(`/contacts/${encodeURIComponent(fakeFull.id)}`, {
            method: 'DELETE',
            apiKey,
          });
        } else {
          const fakeTagSet = new Set(fakeTags.map(normTag));
          const novasFakeTags = [...fakeTags];
          if (!fakeTagSet.has('sem-follow')) novasFakeTags.push('sem-follow');
          if (!fakeTagSet.has('lid-duplicado-revisar')) novasFakeTags.push('lid-duplicado-revisar');
          await ghlFetch(`/contacts/${encodeURIComponent(fakeFull.id)}`, {
            method: 'PUT',
            apiKey,
            body: { tags: novasFakeTags },
          }).catch(() => {});
        }
      }

      if (deveExcluirFake) {
        resumo.contadores.consolidadoEExcluido++;
      } else {
        resumo.contadores.consolidadoMantidoOppGanha++;
      }

      resumo.itens.push({
        acao: dry
          ? (deveExcluirFake ? 'planejado_consolidar_e_excluir' : 'planejado_consolidar_manter_opp_ganha')
          : (deveExcluirFake ? 'consolidado_e_excluido' : 'consolidado_mantido_opp_ganha'),
        criterio: match.criterio,
        fakeId: fakeFull.id,
        fakeNome: fakeFull.contactName || fakeFull.firstName || '',
        fakePhone: fakeFull.phone,
        masterId: masterFull.id,
        masterNome: masterFull.contactName || masterFull.firstName || '',
        realPhoneMascarado: mascararTelefone(realPhone),
        tagsParaAdicionar,
        qtdCamposCopiados: customFieldsParaCopiar.length,
        temOppGanhaNoFake,
        lid: match.lid,
      });
    } catch (err) {
      resumo.contadores.erros++;
      resumo.itens.push({
        acao: 'erro',
        fakeId: fakeResumo.id,
        fakePhone: fakeResumo.phone,
        erro: String(err?.message || err).slice(0, 200),
      });
    }
  }

  return resumo;
}
