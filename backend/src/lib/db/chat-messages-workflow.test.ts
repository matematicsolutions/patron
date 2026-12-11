// chat_messages.workflow (upstream cfdcda6). routes/chat.ts i routes/projectChat.ts
// zapisuja `workflow` na wiadomosci usera, a schemat kolumny nie mial. Na SQLite shim
// po cichu odfiltrowywal nieznana kolumne (workflow ginal z historii), na Postgres
// insert padal PGRST204 i znikal caly prompt usera. Dwa przypadki: swieza baza
// (schema.sqlite.ts) i baza z wydania 1.4.0, w ktorej tabela juz istnieje bez kolumny
// (ensureSchemaUpgrades) - `create table if not exists` kolumny nie doda.

import fs from "fs";
import os from "os";
import path from "path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it, vi } from "vitest";

const pliki: string[] = [];

afterEach(async () => {
  const conn = await import("./sqlite-connection");
  conn.closeDb();
  vi.resetModules();
  for (const f of pliki.splice(0)) {
    for (const s of ["", "-wal", "-shm"]) {
      try {
        fs.unlinkSync(f + s);
      } catch {
        /* ignore */
      }
    }
  }
});

async function otworz(dbPath: string) {
  process.env.PATRON_DB_BACKEND = "sqlite";
  process.env.PATRON_DISABLE_VEC = "1";
  process.env.PATRON_DB_PATH = dbPath;
  const conn = await import("./sqlite-connection");
  conn.getDb();
  const db = (await import("../supabase")).createServerSupabase();
  const { LOCAL_USER_ID } = await import("./supabase-shim");
  return { conn, db, USER: LOCAL_USER_ID };
}

async function zapiszIOdczytaj(dbPath: string) {
  const { db, USER } = await otworz(dbPath);
  const chat = await db.from("chats").insert({ user_id: USER, title: "Watek" }).select("id").single();
  expect(chat.error).toBeNull();
  const chatId = (chat.data as { id: string }).id;
  const workflow = { id: "wf-test-1", title: "Analiza umowy najmu" };
  const ins = await db.from("chat_messages").insert({ chat_id: chatId, role: "user", content: "Pytanie", workflow });
  expect(ins.error).toBeNull();
  const { data } = await db.from("chat_messages").select("*").eq("chat_id", chatId).single();
  return { data, workflow };
}

describe("chat_messages.workflow", () => {
  it("swieza baza: workflow wiadomosci usera wraca z historii", async () => {
    const dbPath = path.join(os.tmpdir(), `patron-wf-swieza-${process.pid}-${Date.now()}.db`);
    pliki.push(dbPath);
    const { data, workflow } = await zapiszIOdczytaj(dbPath);
    expect(data.workflow).toEqual(workflow);
  });

  it("baza z 1.4.0 (tabela bez kolumny): upgrade dodaje kolumne, workflow wraca", async () => {
    const dbPath = path.join(os.tmpdir(), `patron-wf-stara-${process.pid}-${Date.now()}.db`);
    pliki.push(dbPath);
    const stara = new Database(dbPath);
    stara.exec(`create table chat_messages (
      id text primary key,
      chat_id text not null,
      role text not null,
      content text,
      files text,
      annotations text,
      created_at text not null
    );`);
    stara.close();
    const { data, workflow } = await zapiszIOdczytaj(dbPath);
    expect(data.workflow).toEqual(workflow);
  });
});
