-- Migration 026: brakujaca kolumna chat_messages.workflow (upstream cfdcda6).
-- Format UP/DOWN per ADR-0038.
--
-- Backend zapisuje pole `workflow` na wiadomosciach usera
-- (backend/src/routes/chat.ts, projectChat.ts) i czyta je przy renderowaniu
-- historii czatu (ktory workflow byl uzyty). Kolumny nie tworzyl ani schema.sql,
-- ani zadna migracja, wiec insert wiadomosci usera padal z PostgREST PGRST204
-- ("Could not find the 'workflow' column") i byl gubiony po cichu - po
-- przeladowaniu watku zostawala odpowiedz asystenta bez promptu usera.
-- Lustrzane do sasiednich kolumn jsonb content/files.
--
-- NUMER: w upstreamie i na galezi z 2026-07-31 to byla migracja 019; ten numer
-- jest zajety przez wydana migracje, wiec tu 026 (nastepny wolny po 025).
-- Tor SQLite (desktop): schema.sqlite.ts + ensureSchemaUpgrades
-- (sqlite-connection.ts) - ten plik dotyczy tylko trybu serwerowego Postgres.
-- Idempotentna.

-- UP
alter table public.chat_messages
  add column if not exists workflow jsonb;

-- DOWN
alter table public.chat_messages
  drop column if exists workflow;
