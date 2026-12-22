const DEFAULT_BASE = "https://services.leadconnectorhq.com";

export function criarClienteGHL({
  apiKey = process.env.GHL_API_KEY,
  locationId = process.env.GHL_LOCATION_ID,
  baseUrl = process.env.GHL_API_BASE_URL || DEFAULT_BASE,
} = {}) {
  if (!apiKey) throw new Error("GHL_API_KEY não configurada.");
  if (!locationId) throw new Error("GHL_LOCATION_ID não configurada.");

  async function request(path, { method = "GET", version = "2021-07-28", body } = {}) {
    const headers = {
      Authorization: `Bearer ${apiKey.trim()}`,
      Version: version,
      Accept: "application/json",
    };
    if (body !== undefined) {
      headers["Content-Type"] = "application/json";
    }

    const res = await fetch(`${baseUrl}${path}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });

    const text = await res.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = { raw: text };
    }

    if (!res.ok) {
      const err = new Error(`GHL ${method} ${path} falhou (${res.status}): ${text.slice(0, 240)}`);
      err.status = res.status;
      err.body = json;
      throw err;
    }
    return json;
  }

  return {
    locationId,

    async getContact(contactId) {
      const data = await request(`/contacts/${encodeURIComponent(contactId)}`);
      return data?.contact || data;
    },

    async updateContact(contactId, payload) {
      return request(`/contacts/${encodeURIComponent(contactId)}`, {
        method: "PUT",
        version: "2021-07-28",
        body: payload,
      });
    },

    async getOpportunitiesByContact(contactId) {
      const qs = new URLSearchParams({
        location_id: locationId,
        contact_id: contactId,
        limit: "20",
      });
      const data = await request(`/opportunities/search?${qs.toString()}`);
      return data?.opportunities || [];
    },

    async getOpportunity(opportunityId) {
      const data = await request(`/opportunities/${encodeURIComponent(opportunityId)}`);
      return data?.opportunity || data;
    },

    async updateOpportunity(opportunityId, payload) {
      return request(`/opportunities/${encodeURIComponent(opportunityId)}`, {
        method: "PUT",
        version: "2021-07-28",
        body: payload,
      });
    },

    async createOpportunity(payload) {
      const data = await request(`/opportunities/`, {
        method: "POST",
        version: "2021-07-28",
        body: {
          locationId,
          ...payload,
        },
      });
      return data?.opportunity || data;
    },

    async getRecentMessages(contactId, limit = 40) {
      const qs = new URLSearchParams({
        locationId,
        contactId,
        limit: "5",
      });
      const convData = await request(`/conversations/search?${qs.toString()}`);
      const conv = convData?.conversations?.[0];
      if (!conv?.id) return { conversationId: null, messages: [] };

      const msgData = await request(
        `/conversations/${encodeURIComponent(conv.id)}/messages?limit=${limit}`
      );
      const raw = msgData?.messages?.messages || msgData?.messages || [];
      // Ordem cronológica (mais antiga -> mais recente)
      const ordered = [...raw].reverse();
      return { conversationId: conv.id, messages: ordered };
    },

    async getContactNotes(contactId) {
      const data = await request(`/contacts/${encodeURIComponent(contactId)}/notes`);
      return data?.notes || [];
    },

    async createContactNote(contactId, bodyText) {
      return request(`/contacts/${encodeURIComponent(contactId)}/notes`, {
        method: "POST",
        version: "2021-07-28",
        body: { body: bodyText },
      });
    },

    async addContactTags(contactId, tags) {
      return request(`/contacts/${encodeURIComponent(contactId)}/tags`, {
        method: "POST",
        version: "2021-07-28",
        body: { tags },
      });
    },

    async removeContactTags(contactId, tags) {
      return request(`/contacts/${encodeURIComponent(contactId)}/tags`, {
        method: "DELETE",
        version: "2021-07-28",
        body: { tags },
      });
    },

    async getOpportunitiesByStage(pipelineId, stageId) {
      let page = 1;
      const all = [];
      while (page <= 10) {
        const qs = new URLSearchParams({
          location_id: locationId,
          pipeline_id: pipelineId,
          pipeline_stage_id: stageId,
          limit: "100",
          page: String(page),
        });
        const data = await request(`/opportunities/search?${qs.toString()}`);
        const opps = data?.opportunities || [];
        all.push(...opps);
        if (opps.length < 100) break;
        page++;
      }
      return all;
    },

    async getContactAppointments(contactId) {
      const data = await request(`/contacts/${encodeURIComponent(contactId)}/appointments`, {
        method: "GET",
        version: "2021-07-28",
      });
      return data?.events || data?.appointments || [];
    },

    async createAppointment(payload) {
      return request(`/calendars/events/appointments`, {
        method: "POST",
        version: "2021-04-15",
        body: {
          locationId,
          ...payload,
        },
      });
    },

    async updateAppointment(eventId, payload) {
      return request(`/calendars/events/appointments/${encodeURIComponent(eventId)}`, {
        method: "PUT",
        version: "2021-04-15",
        body: payload,
      });
    },

    async sendMessage({ contactId, message, type = "SMS", replyMessageId = null }) {
      const payload = {
        type,
        contactId,
        message,
      };
      if (replyMessageId) {
        payload.replyMessageId = replyMessageId;
      }
      return request(`/conversations/messages`, {
        method: "POST",
        version: "2021-04-15",
        body: payload,
      });
    },
  };
}
