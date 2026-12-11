// Router panelu "Stan systemu" (audyt P3 #17 / Propozycja #3 + Raport CTO sek. G).
//
// Jeden endpoint zdrowia: warstwa wektorowa on/off, OCR on/off, model+wymiar
// embeddera, status kluczy API (per provider + zrodlo), zgody chmurowe (env),
// saldo kredytow OpenRouter. Koniec z "nie wiadomo, czemu nie dziala" (realny
// incydent: ujemne saldo OpenRouter bez sygnalu). READ-ONLY, nic nie zapisuje.
//
// Autoryzacja: requireAuth + requireAdmin (parytet z usage/audit - status niesie
// info o konfiguracji; desktop single-user: operator = admin). Saldo OpenRouter
// liczone best-effort (null gdy brak klucza / blad / timeout) - panel sie nie
// wywraca od niedostepnego dostawcy.

import { Router } from "express";
import { requireAuth, requireAdmin } from "../middleware/auth";
import { createServerSupabase, isSqliteBackend } from "../lib/supabase";
import { isVecEnabled, getDb } from "../lib/db/sqlite-connection";
import { isOcrConfigured } from "../lib/convert/ocrRunner";
import { appVersionReport, type AppVersionReport } from "../lib/app-version";
import { isLibreOfficeAvailable } from "../lib/convert";
import { getUserApiKeyStatus } from "../lib/userApiKeys";
import { getOpenRouterCredits } from "../lib/llm/openrouter";
import { allowUsProviders, allowPrivilegedCloud } from "../lib/routing/guard";

export const healthRouter = Router();

export interface SystemConsents {
  privilegedCloud: boolean;
  usProviders: boolean;
  pseudonimEgress: boolean;
  ragCrossCase: boolean;
}

/**
 * Zgody/przelaczniki operacyjne z env (dzis; P2 #6 przeniesie chmurowe do UI
 * per-sprawa). privilegedCloud/usProviders przez gettery guard.ts (single source
 * of truth z brama egress). Czysta - tylko czyta env.
 */
export function readConsents(): SystemConsents {
  return {
    privilegedCloud: allowPrivilegedCloud(),
    usProviders: allowUsProviders(),
    // Maskowanie PII przed chmura (ADR-0067/0110) - domyslnie ON.
    pseudonimEgress: process.env.PATRON_PSEUDONIM_EGRESS !== "false",
    // Przekrojowe wyszukiwanie RAG miedzy sprawami (ADR-0111) - domyslnie OFF.
    ragCrossCase: process.env.PATRON_RAG_CROSS_CASE === "true",
  };
}

/** Skladniki migawki stanu (wejscie czyste, bez I/O). */
export interface StatusParts {
  /** Wersja powloki + skad wzieta + edycja jezykowa instalacji (ADR-0155). */
  app: AppVersionReport & { locale: string | null };
  vectorEnabled: boolean;
  ocrConfigured: boolean;
  libreofficeAvailable: boolean;
  embedderModel: string | null;
  embedderDim: string | null;
  apiKeys: unknown;
  consents: SystemConsents;
  openrouterConfigured: boolean;
  credits: { totalCredits: number; totalUsage: number; balance: number } | null;
}

/**
 * Sklada payload panelu stanu z gotowych skladnikow (czysta, testowalna). Pole
 * `depleted` = wczesny sygnal wyczerpania kredytow OpenRouter (realny incydent);
 * null gdy salda nie udalo sie pobrac.
 */
export function buildStatusPayload(p: StatusParts) {
  return {
    ok: true,
    // Wersja RAPORTOWANA PRZEZ APLIKACJE (ADR-0155), nie z Panelu sterowania:
    // wpis deinstalacji w rejestrze Windows pisze instalator NSIS i potrafi po
    // podniesieniu wersji zostac nieprzepisany. Stad kancelaria bierze odpowiedz
    // na pytanie z rejestru czynnosci przetwarzania (RODO art. 30) i z
    // record-keepingu (AI Act art. 12). `locale` obok, bo dziewiec edycji dzieli
    // jeden wpis deinstalacji i Panel sterowania nie powie, ktora jest zainstalowana.
    app: p.app,
    vector: { enabled: p.vectorEnabled },
    ocr: { configured: p.ocrConfigured },
    // Ten sam ksztalt co `ocr` i z tego samego powodu: LibreOffice jest
    // OPCJONALNYM wymogiem zewnetrznym (nie jedzie w instalatorze - patrz
    // docs/INSTALACJA.md), a bez niego nie przyjmujemy starych `.doc`.
    // Bez tego pola aplikacja nie ma jak powiedziec, czego jej brakuje,
    // dopoki mecenas nie sprobuje wgrac pliku i nie dostanie 400.
    libreoffice: { available: p.libreofficeAvailable },
    embedder: { model: p.embedderModel, dim: p.embedderDim },
    apiKeys: p.apiKeys,
    consents: p.consents,
    openrouter: {
      configured: p.openrouterConfigured,
      credits: p.credits,
      depleted: p.credits ? p.credits.balance <= 0 : null,
    },
  };
}

/** Odczyt metadanej retrievalu (model/wymiar embeddera). null poza sqlite/bledzie. */
function readRetrievalMeta(key: string): string | null {
  if (!isSqliteBackend()) return null;
  try {
    const row = getDb()
      .prepare("select value from retrieval_meta where key = ?")
      .get(key) as { value: string } | undefined;
    return row?.value ?? null;
  } catch {
    return null;
  }
}

// GET /health - migawka stanu systemu (admin).
healthRouter.get("/", requireAuth, requireAdmin, async (_req, res) => {
  const userId = res.locals.userId as string;
  const db = createServerSupabase();

  let apiKeys: Awaited<ReturnType<typeof getUserApiKeyStatus>> | null = null;
  try {
    apiKeys = await getUserApiKeyStatus(userId, db);
  } catch {
    apiKeys = null;
  }

  // Saldo OpenRouter tylko gdy klucz skonfigurowany (env lub user). Best-effort.
  const openrouterConfigured = apiKeys?.openrouter ?? false;
  const credits = openrouterConfigured ? await getOpenRouterCredits() : null;

  res.json(
    buildStatusPayload({
      app: { ...appVersionReport(), locale: process.env.PATRON_LOCALE ?? null },
      vectorEnabled: isVecEnabled(),
      ocrConfigured: isOcrConfigured(),
      libreofficeAvailable: isLibreOfficeAvailable(),
      embedderModel: readRetrievalMeta("embed_model"),
      embedderDim: readRetrievalMeta("embed_dim"),
      apiKeys,
      consents: readConsents(),
      openrouterConfigured,
      credits,
    }),
  );
});

/**
 * Tresc `/health`. Wydzielona jako czysta funkcja, bo `instance_id` jest
 * KONTRAKTEM miedzy backendem a powloka desktop (desktop/main.js:
 * waitForOurBackend): bez niego okno adoptuje dowolny proces trzymajacy port
 * i moze pokazac akta z cudzej bazy. Brak zmiennej -> `null`, nigdy pusty
 * string ani `undefined` - powloka rozroznia "obcy" od "niepotwierdzony".
 */
export function buildHealthPayload(instanceId: string | undefined): {
    ok: true;
    instance_id: string | null;
} {
    return { ok: true, instance_id: instanceId ? instanceId : null };
}
