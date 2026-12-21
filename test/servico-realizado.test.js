import test from "node:test";
import assert from "node:assert/strict";
import { promoverServicosAgendadosVencidos } from "../lib/servico-realizado.js";
import { getClienteConfig } from "../lib/config.js";

test("promoverServicosAgendadosVencidos move vencidos, ignora futuros e protege reagendamentos", async () => {
  const config = getClienteConfig();
  const calId = config.ghl.calendarios.servicoAgendado.calendarId;
  const agoraMs = Date.parse("2026-12-21T15:00:00.000Z"); // 12:00 BRT

  const movidos = [];
  const notasCriadas = [];

  const ghlMock = {
    async getOpportunitiesByStage() {
      return [
        { id: "o-vencido", contactId: "c-vencido", name: "Marcello 18Dez 09:00", status: "open" },
        { id: "o-reagendar", contactId: "c-reagendar", name: "Viviane 21Dez 08:40", status: "open" },
        { id: "o-futuro", contactId: "c-futuro", name: "Gilson 28Dez 09:00", status: "open" },
      ];
    },
    async getContactAppointments(cid) {
      if (cid === "c-vencido") return [{ calendarId: calId, startTime: "2026-12-18T09:00:00-03:00", status: "confirmed" }];
      if (cid === "c-reagendar") return [{ calendarId: calId, startTime: "2026-12-21T08:40:00-03:00", status: "confirmed" }];
      if (cid === "c-futuro") return [{ calendarId: calId, startTime: "2026-12-28T09:00:00-03:00", status: "confirmed" }];
      return [];
    },
    async getRecentMessages(cid) {
      if (cid === "c-reagendar") {
        return {
          messages: [
            { direction: "outbound", body: "Vamos reagendar então", dateAdded: "2026-12-21T13:00:00.000Z" },
          ],
        };
      }
      return { messages: [{ direction: "outbound", body: "video", dateAdded: "2026-12-18T14:50:00.000Z" }] };
    },
    async getContactNotes() {
      return [];
    },
    async createContactNote(cid, body) {
      notasCriadas.push({ cid, body });
    },
    async updateOpportunity(id, patch) {
      movidos.push({ id, patch });
    },
  };

  const resumo = await promoverServicosAgendadosVencidos({
    ghl: ghlMock,
    config,
    horasAposAgendamento: 3,
    aplicar: true,
    agoraMs,
  });

  assert.equal(resumo.movidos, 1);
  assert.equal(resumo.puladosReagendamento, 1);
  assert.equal(resumo.puladosFuturos, 1);
  assert.equal(movidos.length, 1);
  assert.equal(movidos[0].id, "o-vencido");
  assert.equal(movidos[0].patch.pipelineStageId, config.ghl.etapas.servicoRealizado);
  assert.equal(notasCriadas.length, 1);
  assert.match(notasCriadas[0].body, /Ganho/);
});
