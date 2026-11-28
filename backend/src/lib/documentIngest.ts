// Kanoniczny ingest dokumentu - wspolny dla single-document (routes/documents.ts),
// dokumentow projektowych (routes/projects.ts) ORAZ importu z folderu lokalnego
// (Folder Sprawy - ADR-0056).
//
// Warstwy:
//   ingestDocument(params)  - headless rdzen: skan -> persist -> RAG-index.
//                             Zwraca {httpStatus, body, documentId}. Bez req/res.
//   handleDocumentUpload()  - cienki wrapper HTTP (multer req -> ingestDocument).
//   ingestFolder()          - import wszystkich wspieranych plikow z katalogu.
//
// Historycznie istnialy dwie kopie logiki uploadu, ktore rozjechaly sie: sciezka
// projektowa NIE robila skanu input-security (ADR-0019/0020). Jedno zrodlo prawdy
// (ADR-0055) eliminuje te klase regresji; ADR-0056 dokłada headless ingest +
// import z folderu (zero HTTP, backend czyta dysk lokalnie w trybie desktop).

import fs from "fs";
import path from "path";
import { uploadFile, storageKey, deleteFile } from "./storage";
import {
  docxToPdf,
  docToDocx,
  convertedPdfKey,
  isLibreOfficeAvailable,
} from "./convert";
import { extractDocxBodyText } from "./docxTrackedChanges";
import {
  extractPdfDocument,
  type PdfExtraction,
  type PdfOutlineItem,
} from "./chat/pdf";
import { scheduleIndexing } from "./retrieval/index-queue";
import { appendAuditEvent } from "./audit";
import {
  analyzeInput,
  resolveIngestOutcome,
  toAuditPayload,
  inputSecurityEnforce,
  INPUT_SECURITY_AUDIT_EVENT,
} from "./input-security";
import { createServerSupabase } from "./supabase";
import { convertToMarkdown } from "./convert/toMarkdown";
import { runOcr, isOcrConfigured } from "./convert/ocrRunner";
import { logErrorClass } from "./log-error-class";

// ADR-0074: typy bazowe zawsze; obrazy/skany akceptowane tylko gdy OCR (Chandra)
// jest skonfigurowany - build bez OCR zachowuje sie jak dotad (czyste odrzucenie).
const BASE_TYPES = new Set(["pdf", "docx"]);
const IMAGE_TYPES = new Set(["jpg", "jpeg", "png", "tiff", "tif", "bmp", "webp"]);
// Stary, BINARNY `.doc` (format OLE) wymaga LibreOffice - bez niego nie umiemy go
// ani przeczytac, ani pokazac: `extractDocxBodyText` to parser ZIP-a (OOXML), wiec
// ekstrakcja pada, tekst jest pusty, dokument nie wchodzi do indeksu, a przegladarka
// DocxView tez go nie wyrenderuje. Do 2026-09-09 konczylo sie to CICHO - plik
// ladowal w bazie ze statusem "ready" i po prostu znikal z zycia mecenasa.
// Ten sam wzorzec co obrazy pod OCR: brak silnika = czyste, nazwane odrzucenie.
// Z LibreOffice tekst `.doc` idzie przez konwersje `.doc -> .docx` (extractDocText,
// R-TI-03); gdy i ona nie da tresci - jawny blad, nigdy "ready" bez tekstu.
const LIBREOFFICE_TYPES = new Set(["doc"]);

/**
 * Konwersja DOCX/DOC -> PDF poza sciezka zadania.
 *
 * Nie rzuca: wolajacy juz odpowiedzial klientowi, wiec jedyne, co mozna tu
 * zrobic z bledem, to go zapisac. `pdf_storage_path` zostaje wtedy puste i obie
 * powierzchnie podgladu ida wariantem zapasowym.
 */
async function renderPdfInBackground(args: {
  content: Buffer;
  userId: string;
  docId: string;
  versionId: string;
  db: IngestParams["db"];
}): Promise<void> {
  const { content, userId, docId, versionId, db } = args;
  if (!isLibreOfficeAvailable()) {
    // Nie probujemy i nie udajemy, ze probowalismy. Dla .docx to stan normalny
    // (DocxView renderuje bez PDF-a); .doc w ogole tu nie dojdzie, bo odpada
    // wczesniej na isAllowedType.
    // R-CC-06: w logu operacyjnym document_id zamiast nazwy pliku pisma.
    console.info(
      `[ingest] podglad PDF dla dokumentu ${docId} pominiety: brak LibreOffice ` +
        "(opcjonalny wymog zewnetrzny - docs/INSTALACJA.md)",
    );
    return;
  }
  try {
    const pdfBuf = await docxToPdf(content);
    // R-TI-04: konwersja trwa 25-40 s, a w tym oknie dokument mogl zostac
    // usuniety (DELETE dokumentu, "zapomnij sprawe"). Wtedy nie zapisujemy
    // pliku, do ktorego nie prowadzilby zaden wiersz bazy.
    if (!(await versionStillExists(db, versionId))) {
      console.info(
        `[ingest] podglad PDF porzucony: dokument ${docId} usuniety w trakcie konwersji`,
      );
      return;
    }
    const pdfKey = convertedPdfKey(userId, docId);
    await uploadFile(
      pdfKey,
      pdfBuf.buffer.slice(
        pdfBuf.byteOffset,
        pdfBuf.byteOffset + pdfBuf.byteLength,
      ) as ArrayBuffer,
      "application/pdf",
    );
    // Wyscig miedzy sprawdzeniem a zapisem: UPDATE z RETURNING mowi, czy wiersz
    // wersji nadal istnieje. Gdy nie - kasacja wyprzedzila nas, sprzatamy swoj
    // plik sami. Gdy tak, a kasacja przyjdzie pozniej - sciezka jest juz w
    // wersji, a DELETE/forget i tak sprzataja po prefiksie converted-pdfs/<u>/<doc>
    // PO usunieciu wierszy (convertedPdfPrefix). Jedna z dwoch stron zawsze widzi plik.
    const { data: updated, error: updErr } = await db
      .from("document_versions")
      .update({ pdf_storage_path: pdfKey })
      .eq("id", versionId)
      .select("id");
    if (updErr || !Array.isArray(updated) || updated.length === 0) {
      await deleteFile(pdfKey).catch((e) =>
        console.error(
          `[ingest] nie udalo sie usunac osieroconego podgladu dokumentu ${docId}:`,
          logErrorClass(e),
        ),
      );
    }
  } catch (err) {
    console.error(
      `[ingest] DOCX→PDF conversion failed for document ${docId}:`,
      logErrorClass(err),
    );
  }
}


async function versionStillExists(
  db: IngestParams["db"],
  versionId: string,
): Promise<boolean> {
  const { data, error } = await db
    .from("document_versions")
    .select("id")
    .eq("id", versionId);
  // Blad odczytu: nie wiemy - zapisujemy, a UPDATE z RETURNING rozstrzygnie.
  if (error) return true;
  return Array.isArray(data) && data.length > 0;
}

/**
 * Tekst binarnego `.doc` (R-TI-03): LibreOffice `.doc -> .docx`, potem ten sam
 * parser OOXML co dla `.docx`. Bez tego `.doc` szedl prosto do parsera ZIP-a,
 * ktory na formacie OLE pada - tekst byl pusty, a dokument i tak dostawal "ready".
 */
async function extractDocText(buf: Buffer): Promise<string> {
  const docx = await docToDocx(buf);
  return extractDocxBodyText(docx);
}

/** Zdolnosci srodowiska, od ktorych zalezy zbior przyjmowanych typow. */
export interface ZdolnosciKonwersji {
  libreoffice: boolean;
  ocr: boolean;
}

/**
 * Czy przyjmujemy ten typ pliku - CZYSTA funkcja zdolnosci srodowiska.
 *
 * Wyjeta z `isAllowedType`, bo tamta pyta system plikow i zmienne srodowiskowe,
 * wiec jej wynik zalezy od tego, co akurat jest zainstalowane na maszynie
 * testujacej. Konwencja jak w `routes/security.test.ts`: logika decyzyjna osobno,
 * odpytanie srodowiska osobno.
 */
export function typDozwolony(
  suffix: string,
  zdolnosci: ZdolnosciKonwersji,
): boolean {
  if (BASE_TYPES.has(suffix)) return true;
  if (LIBREOFFICE_TYPES.has(suffix)) return zdolnosci.libreoffice;
  if (IMAGE_TYPES.has(suffix)) return zdolnosci.ocr;
  return false;
}

/** Lista typow do komunikatu 400 - ta sama wiedza co `typDozwolony`, jeden dom. */
export function opisDozwolonychTypow(zdolnosci: ZdolnosciKonwersji): string {
  const czesci = ["pdf", "docx"];
  if (zdolnosci.libreoffice) czesci.push("doc");
  if (zdolnosci.ocr) czesci.push("jpg, png, tiff (skany/zdjecia przez OCR)");
  return czesci.join(", ");
}

/**
 * Podpowiedz, KTOREGO skladnika brakuje. Bez niej mecenas widzi "nieobslugiwany
 * typ" przy pliku, ktory obslugujemy po doinstalowaniu jednego programu, i nie
 * ma jak sie domyslic ktorego.
 */
export function podpowiedzBrakujacegoSkladnika(
  suffix: string,
  zdolnosci: ZdolnosciKonwersji,
): string {
  if (LIBREOFFICE_TYPES.has(suffix) && !zdolnosci.libreoffice) {
    return (
      " Format .doc wymaga programu LibreOffice (bezplatny, libreoffice.org)." +
      " Zapisz plik jako .docx albo zainstaluj LibreOffice i uruchom Patrona ponownie."
    );
  }
  if (IMAGE_TYPES.has(suffix) && !zdolnosci.ocr) {
    return " Skany i zdjecia wymagaja skonfigurowanego silnika OCR.";
  }
  return "";
}

function zdolnosci(): ZdolnosciKonwersji {
  return { libreoffice: isLibreOfficeAvailable(), ocr: isOcrConfigured() };
}

function isAllowedType(suffix: string): boolean {
  return typDozwolony(suffix, zdolnosci());
}

function contentTypeFor(suffix: string): string {
  if (suffix === "pdf") return "application/pdf";
  if (suffix === "docx" || suffix === "doc")
    return "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
  const img: Record<string, string> = {
    jpg: "image/jpeg",
    jpeg: "image/jpeg",
    png: "image/png",
    tiff: "image/tiff",
    tif: "image/tiff",
    bmp: "image/bmp",
    webp: "image/webp",
  };
  return img[suffix] ?? "application/octet-stream";
}

export interface IngestParams {
  content: Buffer;
  filename: string;
  userId: string;
  projectId: string | null;
  db: ReturnType<typeof createServerSupabase>;
}

export interface IngestResponse {
  httpStatus: number;
  body: unknown;
  /** Ustawione gdy dokument zostal utrwalony (allowed/quarantined/human_review). */
  documentId?: string;
}

function suffixOf(filename: string): string {
  return filename.includes(".")
    ? filename.split(".").pop()!.toLowerCase()
    : "";
}

/**
 * Headless rdzen ingestu. Skan input-security (ADR-0019/0020) -> utrwalenie ->
 * wersja V1 -> RAG-index (ADR-0054, gate allowIndex). Deterministyczny, lokalny.
 * Nie dotyka req/res - zwraca status + body do wyslania przez wywolujacego.
 */
export async function ingestDocument(
  params: IngestParams,
): Promise<IngestResponse> {
  const { content, filename, userId, projectId, db } = params;
  const suffix = suffixOf(filename);
  if (!isAllowedType(suffix)) {
    const z = zdolnosci();
    const allowed = opisDozwolonychTypow(z);
    const podpowiedz = podpowiedzBrakujacegoSkladnika(suffix, z);
    return {
      httpStatus: 400,
      body: {
        detail: `Unsupported file type: ${suffix}. Allowed: ${allowed}.${podpowiedz}`,
      },
    };
  }

  const { data: doc, error: insertErr } = await db
    .from("documents")
    .insert({
      project_id: projectId,
      user_id: userId,
      filename,
      file_type: suffix,
      size_bytes: content.byteLength,
      status: "processing",
    })
    .select("*")
    .single();
  if (insertErr || !doc) {
    return {
      httpStatus: 500,
      body: { detail: "Failed to create document record" },
    };
  }

  const docId = doc.id as string;
  try {
    const key = storageKey(userId, docId, filename);
    const contentType = contentTypeFor(suffix);

    const rawBuf = content.buffer.slice(
      content.byteOffset,
      content.byteOffset + content.byteLength,
    ) as ArrayBuffer;

    // ADR-0019/0020: skan bezpieczenstwa wejscia PRZED utrwaleniem bajtow i
    // RAG-indeksacja. Deterministyczny, lokalny, zero-LLM. Wynik -> kolumny
    // documents.security_* + audit_log (zdarzenie input_security_scan).
    // blocked => bajty NIE trafiaja do storage (return przed uploadFile).
    // ADR-0074: konwersja wejscia -> Markdown przez silnik konwersji. Zachowawcze
    // dla pdf/docx (te same extractPdfText/extractDocxBodyText), a skany-PDF bez
    // warstwy tekstu i obrazy ida przez OCR (Chandra, lokalnie). Best-effort:
    // blad konwersji/OCR nie wywala ingestu (dokument utrwalony, detektory binarne
    // dzialaja na buforze niezaleznie).
    // ADR-0156: PDF otwierany JEDEN raz. Liczba stron i zakladki pochodza z tego
    // samego `PDFDocumentProxy` co tekst; wczesniej byly dwa dodatkowe pelne
    // `getDocument()` na tym samym buforze. Wynik lapiemy w punkcie wstrzykniecia,
    // zeby przetrwal wyjatek z galezi OCR (skan bez warstwy tekstu ma strony,
    // choc konwersja moze sie nie udac).
    let scanText = "";
    // Uchwyt, nie `let` - przypisanie z domkniecia ponizej; TS nie sledzi zapisow
    // przez domkniecie i zawezilby zmienna do `null`.
    const pdfMeta: { meta: PdfExtraction | null } = { meta: null };
    try {
      const conv = await convertToMarkdown(
        { buffer: content, filename },
        {
          // ADR-0156 (jedno otwarcie PDF) + R-TI-03 (stary .doc przez LibreOffice).
          extractPdf: async (b) => {
            pdfMeta.meta = await extractPdfDocument(b);
            return pdfMeta.meta;
          },
          extractDocxText:
            suffix === "doc" ? extractDocText : extractDocxBodyText,
          ocr: runOcr,
        },
      );
      scanText = conv.markdown;
    } catch (e) {
      // R-CC-06: document_id i klasa bledu; komunikat parsera/OCR moze
      // niesc fragment tresci, a nazwa pliku - nazwisko klienta.
      console.warn(
        `[ingest] konwersja->MD nieudana dla dokumentu ${docId} (${suffix}):`,
        logErrorClass(e),
      );
    }
    const scan = analyzeInput({
      text: scanText,
      fileName: filename,
      declaredType: contentType,
      buffer: new Uint8Array(rawBuf),
    });
    const outcome = resolveIngestOutcome(scan, inputSecurityEnforce());
    await appendAuditEvent(db, {
      event_type: INPUT_SECURITY_AUDIT_EVENT,
      actor_user_id: userId,
      document_id: docId,
      payload: toAuditPayload(scan),
    });
    if (!outcome.persist) {
      await db
        .from("documents")
        .update({
          status: outcome.documentStatus,
          security_status: outcome.securityStatus,
          security_report_id: scan.reportId,
        })
        .eq("id", docId);
      return {
        httpStatus: outcome.httpStatus,
        body: {
          detail:
            "Dokument odrzucony: wykryto zagrozenie bezpieczenstwa wejscia.",
          security: {
            action: scan.action,
            threat_level: scan.threatLevel,
            report_id: scan.reportId,
          },
        },
      };
    }

    // R-TI-03: `.doc` bez odczytanego tekstu NIE moze byc "ready" - nie trafi do
    // indeksu, czat i tabular go nie zobacza, a mecenas nie ma jak sie o tym
    // dowiedziec. Jawny blad (status "error" widoczny na liscie dokumentow +
    // komunikat 422 przy uploadzie). Bajty nie trafiaja do storage - jak przy
    // odrzuceniu ze skanu: rekord jest sladem proby, nie kopia akt.
    if (suffix === "doc" && !scanText.trim()) {
      await db
        .from("documents")
        .update({
          status: "error",
          security_status: outcome.securityStatus,
          security_report_id: scan.reportId,
        })
        .eq("id", docId);
      return {
        httpStatus: 422,
        body: {
          detail:
            "Nie udalo sie odczytac tekstu z pliku .doc (konwersja LibreOffice " +
            "nie zwrocila tresci). Dokument nie zostal zindeksowany. Zapisz plik " +
            "jako .docx albo PDF i wgraj ponownie.",
        },
      };
    }

    await uploadFile(key, rawBuf, contentType);

    const tree = buildStructureTree(suffix, pdfMeta.meta, scanText);
    const pageCount = pdfMeta.meta?.pageCount ?? null;

    // Rendition PDF do podgladu. Dla PDF-a jest nim on sam - za darmo, od reki.
    //
    // Dla DOCX/DOC konwersja idzie W TLE (ADR-0150 nie dotyczy; pomiar 2026-09-09).
    // Powod: `docxToPdf` odpala LibreOffice i kosztuje 25-40 s NA DOKUMENT, bez
    // rozgrzewania sie. Stala na sciezce zadania, wiec import folderu z 50 pismami
    // trwal ponad 20 minut - a tuz obok `indexDocument` bylo juz zdjete z tej
    // sciezki z komentarzem "embedding trwa kilka sekund, nie blokujemy
    // odpowiedzi". Czterdziestosekundowy etap blokowal, kilkusekundowy nie.
    //
    // Nic nie czeka na ten plik synchronicznie: `DocPanel` wybiera przegladarke
    // po NAZWIE pliku i dla .docx zawsze uzywa DocxView, a `TRSidePanel` ma
    // dzialajacy wariant zapasowy, gdy `pdf_storage_path` jest puste. Dokument
    // jest juz utrwalony i "ready" - rendition dochodzi pozniej albo wcale.
    const pdfStoragePath: string | null = suffix === "pdf" ? key : null;

    // storage_path / pdf_storage_path live on document_versions now — create
    // the V1 "upload" row and point documents.current_version_id at it.
    const { data: versionRow, error: verErr } = await db
      .from("document_versions")
      .insert({
        document_id: docId,
        storage_path: key,
        pdf_storage_path: pdfStoragePath,
        source: "upload",
        version_number: 1,
        display_name: filename,
      })
      .select("id")
      .single();
    if (verErr || !versionRow) {
      throw new Error(
        `Failed to record upload version: ${verErr?.message ?? "unknown"}`,
      );
    }

    await db
      .from("documents")
      .update({
        current_version_id: versionRow.id,
        size_bytes: content.byteLength,
        page_count: pageCount,
        structure_tree: tree ?? null,
        status: outcome.documentStatus,
        security_status: outcome.securityStatus,
        security_report_id: scan.reportId,
        updated_at: new Date().toISOString(),
      })
      .eq("id", docId);

    // Rendition PDF w tle - patrz komentarz przy `pdfStoragePath` wyzej.
    // Best-effort dokladnie jak indeksacja nizej: gdy sie nie uda (brak
    // LibreOffice, uszkodzony plik), `pdf_storage_path` zostaje puste, a obie
    // powierzchnie podgladu maja wariant zapasowy.
    if (suffix === "docx" || suffix === "doc") {
      void renderPdfInBackground({
        content,
        userId,
        docId,
        versionId: versionRow.id as string,
        db,
      });
    }

    // ADR-0054: indeksacja do hybrid retrieval + graf cytowan. Tylko gdy skan
    // bezpieczenstwa dopuscil (outcome.allowIndex) - quarantined/human_review
    // NIE trafiaja do indeksu.
    //
    // ADR-0156 + ADR-0154: przez kolejke, nie przez `void indexDocument(...)`.
    // `void` nie odsuwal niczego - przy wylaczonej warstwie wektorowej
    // indeksacja nie ma punktu oddania sterowania i wykonywala sie w calosci
    // PRZED odpowiedzia HTTP. Kolejka startuje zadanie dopiero w nastepnej
    // fazie petli zdarzen (`setImmediate`) i pilnuje gornej granicy liczby
    // rownoczesnych indekserow, ktora wczesniej byla rowna liczbie plikow
    // w importowanym folderze.
    if (outcome.allowIndex && scanText.trim()) {
      scheduleIndexing(docId, scanText);
    }

    const { data: updated } = await db
      .from("documents")
      .select("*")
      .eq("id", docId)
      .single();
    // Surface storage paths to the caller for backward compatibility.
    const responseDoc = updated
      ? {
          ...updated,
          storage_path: key,
          pdf_storage_path: pdfStoragePath,
          security: {
            action: scan.action,
            threat_level: scan.threatLevel,
            report_id: scan.reportId,
          },
        }
      : updated;
    // 202 dla human_review (utrwalony, czeka na decyzje Operatora/Inspektora),
    // 201 dla allowed/quarantined. allowIndex=false => RAG ma pominac.
    return { httpStatus: outcome.httpStatus, body: responseDoc, documentId: docId };
  } catch (e) {
    await db.from("documents").update({ status: "error" }).eq("id", docId);
    return {
      httpStatus: 500,
      body: { detail: `Document processing failed: ${String(e)}` },
    };
  }
}

/**
 * Wrapper HTTP nad ingestDocument. Wyciaga plik z multera i mapuje wynik na res.
 */
export async function handleDocumentUpload(
  req: import("express").Request,
  res: import("express").Response,
  userId: string,
  projectId: string | null,
  db: ReturnType<typeof createServerSupabase>,
) {
  const file = req.file;
  if (!file) return void res.status(400).json({ detail: "file is required" });
  const result = await ingestDocument({
    content: file.buffer,
    filename: file.originalname,
    userId,
    projectId,
    db,
  });
  return void res.status(result.httpStatus).json(result.body);
}

export interface FolderIngestEntry {
  file: string;
  httpStatus: number;
  documentId?: string;
}

/** Zbiera wspierane pliki z katalogu REKURENCYJNIE (podkatalogi tez). Zwraca
 *  pary {absolutna sciezka, sciezka wzgledna do korzenia} - sciezka wzgledna idzie
 *  do pola `file` (audyt/UI pokazuje z ktorego podfolderu, np. "Cz. 1/IMG_2462.JPG").
 *  Akta papierowe sa czesto cyfryzowane w podfolderach (Cz. 1/2/3) - pomijanie
 *  podkatalogow czynilo import bezuzytecznym dla realnych spraw (pilot Rumpole). */
async function collectSupportedFiles(
  rootPath: string,
): Promise<{ abs: string; rel: string }[]> {
  const out: { abs: string; rel: string }[] = [];
  const walk = async (dir: string, relBase: string): Promise<void> => {
    const entries = await fs.promises.readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      const abs = path.join(dir, entry.name);
      const rel = relBase ? path.posix.join(relBase, entry.name) : entry.name;
      if (entry.isDirectory()) {
        await walk(abs, rel);
      } else if (entry.isFile() && isAllowedType(suffixOf(entry.name))) {
        out.push({ abs, rel });
      }
    }
  };
  await walk(rootPath, "");
  return out;
}

/**
 * Importuje wszystkie wspierane pliki (pdf/docx/doc + skany jpg/png/tiff gdy OCR
 * skonfigurowany) z katalogu lokalnego REKURENCYJNIE przez ingestDocument.
 * Fundament Folder Sprawy (ADR-0056): backend dziala lokalnie w trybie desktop,
 * wiec czyta dysk bezposrednio - bez HTTP/multipart. Niewspierane rozszerzenia sa
 * pomijane; podkatalogi sa PRZESZUKIWANE (sciezka wzgledna w polu `file`). Kazdy
 * plik przechodzi pelny skan + RAG-index jak zwykly upload.
 */
export async function ingestFolder(
  folderPath: string,
  userId: string,
  projectId: string | null,
  db: ReturnType<typeof createServerSupabase>,
): Promise<FolderIngestEntry[]> {
  const files = await collectSupportedFiles(folderPath);
  const results: FolderIngestEntry[] = [];
  for (const { abs, rel } of files) {
    const content = await fs.promises.readFile(abs);
    const r = await ingestDocument({
      content,
      filename: path.basename(abs),
      userId,
      projectId,
      db,
    });
    results.push({
      file: rel,
      httpStatus: r.httpStatus,
      documentId: r.documentId,
    });
  }
  return results;
}

/**
 * Buduje drzewo struktury dokumentu z JUZ posiadanych danych - bez ponownego
 * otwierania pliku (ADR-0156).
 *
 * PDF: z zakladek - z ich hierarchia (`level`, `children`) i stronami
 * (`page_number`, rozwiazane w `extractPdfDocument`); a gdy zakladek nie ma -
 * lista stron. Strona spoza dokumentu albo nierozwiazana = `null`: nieznana
 * strona jest uczciwa, zla strona klamie. Dokumenty do 5 stron nie dostaja
 * drzewa (spis tresci dla trzech stron to szum, nie nawigacja).
 * DOCX/DOC: pierwsze 30 niepustych linii tekstu, ktory ekstrakcja juz zwrocila.
 * Obrazy/skany: brak drzewa - tak jak dotad. Wczesniej wychodzilo to przypadkiem
 * (mammoth rzucal na JPEG-u, `catch` dawal null); teraz jest napisane wprost, zeby
 * ta zmiana nie przemycila nowego elementu do UI.
 *
 * Czysta funkcja: zero I/O, zero pdfjs, deterministyczna.
 */
export function buildStructureTree(
  fileType: string,
  pdf: PdfExtraction | null,
  text: string,
): unknown[] | null {
  if (fileType === "pdf") {
    if (!pdf?.pageCount || pdf.pageCount <= 5) return null;
    if (pdf.outline?.length) {
      return outlineToNodes(pdf.outline, pdf.pageCount, 1, "");
    }
    return Array.from({ length: pdf.pageCount }, (_, i) => ({
      id: `page-${i + 1}`,
      title: `Page ${i + 1}`,
      level: 1,
      page_number: i + 1,
      children: [],
    }));
  }

  if (fileType !== "docx" && fileType !== "doc") return null;

  const nodes = text
    .split("\n")
    .filter((l) => l.trim())
    .slice(0, 30)
    .map((line, i) => ({
      id: `h1-${i}`,
      title: line.slice(0, 100),
      level: 1,
      page_number: null,
      children: [],
    }));
  return nodes.length ? nodes : null;
}

/** Wezel drzewa struktury - lustro `StructureNode` z frontend/.../shared/types.ts. */
export interface StructureTreeNode {
  id: string;
  title: string;
  level: number;
  page_number: number | null;
  children: StructureTreeNode[];
}

/**
 * Zakladki -> wezly drzewa. `id` poziomu 1 zostaje `h1-<i>` (jak przed zmiana),
 * glebsze niosa sciezke: `h2-0.1`, `h3-0.1.0`.
 */
function outlineToNodes(
  items: PdfOutlineItem[],
  pageCount: number,
  level: number,
  prefix: string,
): StructureTreeNode[] {
  return items.map((item, i) => {
    const sciezka = prefix ? `${prefix}.${i}` : String(i);
    const page = item.page;
    const title = item.title?.trim();
    return {
      id: `h${level}-${sciezka}`,
      title: title ? title : `Item ${i + 1}`,
      level,
      page_number:
        typeof page === "number" && Number.isInteger(page) && page >= 1 && page <= pageCount
          ? page
          : null,
      children: item.items?.length
        ? outlineToNodes(item.items, pageCount, level + 1, sciezka)
        : [],
    };
  });
}

/**
 * Walidator drzewa struktury - zwraca liste problemow, pusta = poprawne.
 *
 * Sprawdza: strona w granicach dokumentu, rodzenstwo nie cofa sie w stronach,
 * dziecko nie zaczyna sie przed rodzicem. Strona nieznana (`null`) niczego nie
 * rozstrzyga - nie jest bledem i nie przesuwa punktu odniesienia.
 * Wzorzec: walidator struktury w VectifyAI/PageIndex (MIT) - idea, nie kod.
 */
export function validateStructureTree(
  nodes: StructureTreeNode[],
  pageCount: number,
): string[] {
  const problemy: string[] = [];
  const odwiedz = (grupa: StructureTreeNode[], rodzic: StructureTreeNode | null) => {
    let poprzednia: number | null = null;
    for (const n of grupa) {
      const p = n.page_number;
      if (p !== null) {
        if (!Number.isInteger(p) || p < 1 || p > pageCount) {
          problemy.push(`[${n.id}] strona ${p} poza dokumentem (1-${pageCount})`);
        } else {
          if (rodzic?.page_number != null && p < rodzic.page_number) {
            problemy.push(
              `[${n.id}] strona ${p} przed rodzicem ${rodzic.id} (strona ${rodzic.page_number})`,
            );
          }
          if (poprzednia !== null && p < poprzednia) {
            problemy.push(`[${n.id}] strona ${p} przed poprzednim rodzenstwem (strona ${poprzednia})`);
          }
          poprzednia = p;
        }
      }
      odwiedz(n.children, n);
    }
  };
  odwiedz(nodes, null);
  return problemy;
}
