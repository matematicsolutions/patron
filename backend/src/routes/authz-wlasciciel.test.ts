// Sprawa udostepniona (shared_with): czlonek pracuje na sprawie, ale jej definicji
// nie zmienia. Dwie sciezki przeniesione z upstreamu (mike 15f65f5, 2a6d9ea):
// usuniecie folderu projektu i zmiana ustawien przegladu tabelarycznego.
// Kazdy przypadek "czlonek" ma obok kontrole pozytywna "wlasciciel" - inaczej
// czerwony test moglby mierzyc zepsuta fixture, a nie brak bramki.

import fs from "fs";
import os from "os";
import path from "path";
import http from "http";
import type { AddressInfo } from "net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const tmpDb = path.join(os.tmpdir(), `patron-authz-${process.pid}-${Date.now()}.db`);
const storeDir = fs.mkdtempSync(path.join(os.tmpdir(), "patron-authz-store-"));
const brainDir = fs.mkdtempSync(path.join(os.tmpdir(), "patron-authz-brain-"));
let server: http.Server;
let base = "";
let conn: typeof import("../lib/db/sqlite-connection");
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let db: any;
let USER = "";
let EMAIL = "";
const INNY = "wlasciciel-inny-0001";

beforeAll(async () => {
  process.env.PATRON_DB_BACKEND = "sqlite";
  process.env.PATRON_DISABLE_VEC = "1";
  process.env.PATRON_STORAGE = "fs";
  process.env.PATRON_DB_PATH = tmpDb;
  process.env.PATRON_STORAGE_DIR = storeDir;
  process.env.PATRON_BRAIN_DIR = brainDir;
  conn = await import("../lib/db/sqlite-connection");
  conn.getDb();
  db = (await import("../lib/supabase")).createServerSupabase();
  const shim = await import("../lib/db/supabase-shim");
  USER = shim.LOCAL_USER_ID;
  EMAIL = shim.LOCAL_USER_EMAIL;
  const express = (await import("express")).default;
  const { projectsRouter } = await import("./projects");
  const { tabularRouter } = await import("./tabular");
  const app = express();
  app.use(express.json());
  app.use("/projects", projectsRouter);
  app.use("/tabular-review", tabularRouter);
  server = app.listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}, 60_000);

afterAll(() => {
  server?.close();
  conn.closeDb();
  for (const f of [tmpDb, `${tmpDb}-wal`, `${tmpDb}-shm`]) {
    try {
      fs.unlinkSync(f);
    } catch {
      /* ignore */
    }
  }
  fs.rmSync(storeDir, { recursive: true, force: true });
  fs.rmSync(brainDir, { recursive: true, force: true });
});

/** Sprawa nalezaca do `owner`; gdy owner != USER, lokalny uzytkownik jest czlonkiem. */
async function mkSprawa(owner: string): Promise<string> {
  const shared = owner === USER ? [] : [EMAIL];
  return (
    await db
      .from("projects")
      .insert({ user_id: owner, name: "Sprawa testowa", shared_with: shared })
      .select("id")
      .single()
  ).data.id;
}

async function mkFolder(pid: string, owner: string): Promise<string> {
  return (
    await db
      .from("project_subfolders")
      .insert({ project_id: pid, user_id: owner, name: "Pisma" })
      .select("id")
      .single()
  ).data.id;
}

async function mkPrzeglad(pid: string, owner: string): Promise<string> {
  return (
    await db
      .from("tabular_reviews")
      .insert({ project_id: pid, user_id: owner, title: "Przeglad pierwotny", columns_config: [], document_ids: [] })
      .select("id")
      .single()
  ).data.id;
}

const folderRows = (id: string) =>
  (conn.getDb().prepare("select count(*) c from project_subfolders where id = ?").get(id) as { c: number }).c;
const tytul = (id: string) =>
  (conn.getDb().prepare("select title from tabular_reviews where id = ?").get(id) as { title: string }).title;

describe("DELETE /projects/:pid/folders/:fid - tylko wlasciciel", () => {
  it("wlasciciel usuwa folder (kontrola pozytywna)", async () => {
    const pid = await mkSprawa(USER);
    const fid = await mkFolder(pid, USER);
    const res = await fetch(`${base}/projects/${pid}/folders/${fid}`, { method: "DELETE" });
    expect(res.status).toBe(204);
    expect(folderRows(fid)).toBe(0);
  });

  it("czlonek sprawy udostepnionej nie usuwa folderu - 404, folder zostaje", async () => {
    const pid = await mkSprawa(INNY);
    const fid = await mkFolder(pid, INNY);
    const res = await fetch(`${base}/projects/${pid}/folders/${fid}`, { method: "DELETE" });
    expect(res.status).toBe(404);
    expect(folderRows(fid)).toBe(1);
  });
});

describe("PATCH /tabular-review/:id - ustawienia tylko wlasciciel", () => {
  it("wlasciciel zmienia tytul (kontrola pozytywna)", async () => {
    const pid = await mkSprawa(USER);
    const rid = await mkPrzeglad(pid, USER);
    const res = await fetch(`${base}/tabular-review/${rid}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ title: "Nowy tytul" }),
    });
    expect(res.status).toBe(200);
    expect(tytul(rid)).toBe("Nowy tytul");
  });

  for (const pole of [
    { title: "Podmieniony" },
    { columns_config: [{ index: 0, name: "X", prompt: "x" }] },
    { document_ids: [] },
    { project_id: null },
  ]) {
    it(`czlonek nie zmienia ${Object.keys(pole)[0]} - 403, przeglad bez zmian`, async () => {
      const pid = await mkSprawa(INNY);
      const rid = await mkPrzeglad(pid, INNY);
      const res = await fetch(`${base}/tabular-review/${rid}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(pole),
      });
      expect(res.status).toBe(403);
      const row = conn.getDb().prepare("select title, project_id from tabular_reviews where id = ?").get(rid) as {
        title: string;
        project_id: string | null;
      };
      expect(row.title).toBe("Przeglad pierwotny");
      expect(row.project_id).toBe(pid);
    });
  }
});
