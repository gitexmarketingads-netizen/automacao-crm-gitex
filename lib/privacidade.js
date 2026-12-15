export function reduzirTextoMensagem(texto) {
  if (!texto) return "";
  return String(texto)
    // Remove CPF/CNPJ
    .replace(/\b\d{3}\.?\d{3}\.?\d{3}-?\d{2}\b/g, "[CPF]")
    .replace(/\b\d{2}\.?\d{3}\.?\d{3}\/?\d{4}-?\d{2}\b/g, "[CNPJ]")
    // Remove e-mails
    .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, "[EMAIL]")
    // Remove telefones longos
    .replace(/(?:\+?55\s?)?(?:\(?\d{2}\)?\s?)?\d{4,5}-?\d{4}\b/g, "[TELEFONE]")
    // Remove CEP
    .replace(/\b\d{5}-?\d{3}\b/g, "[CEP]")
    // Remove coordenadas de mapas
    .replace(/https?:\/\/(?:www\.)?google\.com\/maps\S+/gi, "[LOCALIZACAO_ENVIADA]")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 1200);
}

export function prepararHistoricoParaIA(mensagens, maxMensagens = 35) {
  const filtradas = (mensagens || [])
    .filter((m) => {
      const tipo = String(m.messageType || m.type || "");
      if (tipo.startsWith("TYPE_ACTIVITY_")) return false;
      return Boolean((m.body && String(m.body).trim()) || (m.attachments && m.attachments.length));
    })
    .slice(-maxMensagens);

  return filtradas.map((m) => {
    const direcao = m.direction === "inbound" ? "CLIENTE" : "EQUIPE";
    const data = m.dateAdded ? new Date(m.dateAdded).toISOString().slice(0, 16).replace("T", " ") : "";
    const corpo = reduzirTextoMensagem(m.body);
    const anexos = m.attachments?.length ? ` [${m.attachments.length} anexo(s)]` : "";
    return `[${data}] ${direcao}: ${corpo || "[mídia sem texto]"}${anexos}`;
  });
}

export function normalizarNomeCliente(primeiro, sobrenome) {
  const limpar = (s) => {
    if (!s || typeof s !== "string") return null;
    const limpo = s
      .replace(/[^\p{L}\s'-]/gu, " ")
      .replace(/\s+/g, " ")
      .trim();
    if (limpo.length < 2 || limpo.length > 40) return null;
    return limpo
      .split(" ")
      .map((w) => w.charAt(0).toLocaleUpperCase("pt-BR") + w.slice(1).toLocaleLowerCase("pt-BR"))
      .join(" ");
  };

  const firstName = limpar(primeiro);
  if (!firstName) return null;
  const lastName = limpar(sobrenome);
  return { firstName, lastName };
}

export function nomePerfilPareceEstranho(firstName, lastName) {
  const full = `${firstName || ""} ${lastName || ""}`.trim();
  if (!full || full.length < 2) return true;
  if (/^\+?\d[\d\s()-]+$/.test(full)) return true; // só número de telefone
  if (/[\p{Extended_Pictographic}]/u.test(full)) return true; // emojis
  if (/[~_*#@!|\\/[\]{}]/.test(full)) return true; // símbolos de perfil WhatsApp
  if (/^(lead|cliente|usuario|sem nome|unknown|whatsapp)$/i.test(full)) return true;
  return false;
}

export function sanitizarDecisaoParaBanco(decisao) {
  if (!decisao || typeof decisao !== "object") return {};
  return {
    ...decisao,
    primeiro_nome_sugerido: decisao.primeiro_nome_sugerido ? "[NOME OMITIDO]" : null,
    sobrenome_sugerido: decisao.sobrenome_sugerido ? "[NOME OMITIDO]" : null,
  };
}
