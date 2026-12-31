-- Executar uma vez antes da primeira rodada do novo relatório.
CREATE TABLE IF NOT EXISTS gitex_avisos_agenda (
  location_id TEXT NOT NULL,
  dia TEXT NOT NULL,
  turno TEXT NOT NULL CHECK (turno IN ('diario','lembrete')),
  chaves JSONB NOT NULL,
  enviado BOOLEAN NOT NULL DEFAULT FALSE,
  PRIMARY KEY (location_id, dia, turno)
);
