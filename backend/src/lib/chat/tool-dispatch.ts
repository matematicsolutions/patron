// Dispatch wszystkich narzedzi czatu (read/find/generate/edit/list/fetch/replicate/tabular/workflow).
// Wyciagniete z chatTools.ts w ramach refactoru Faza 2.3 iteracja 2.
// Helpery readDocumentContent / findInDocumentContent / normalize* sa prywatne dla
// dispatchera (uzywane tylko z wnetrza runToolCalls).

import {
    extractDocxBodyText,
    type EditInput,
} from "../docxTrackedChanges";
import { buildDownloadUrl } from "../downloadTokens";
import { createHash } from "crypto";
import { downloadFile } from "../storage";
import { createServerSupabase } from "../supabase";
import { citationReminder } from "./prompts";
import { resolveDocLabel } from "./citations";
import { extractPdfDocument, type PdfExtraction } from "./pdf";
import { uzupelnijStronyZOcr } from "./pdf-ocr-fallback";
import { boundedDocumentText } from "./document-window";
import { outlineForAgent, pagesSlice } from "./document-outline";
import { buildStructureTree, type StructureTreeNode } from "../structure-tree";
import {
    normalizeReplicateCount,
    replicateDocumentCopies,
    replicateInputToPayload,
    type ReplicateInput,
} from "./replicate";
import { analyzeInput, isHardThreat, inputSecurityEnforce } from "../input-security";
import { generateDocx } from "./docx-generate";
import { bladNarzedziaDlaModelu } from "./tool-error";
import {
    MAX_FIND_CONTEXT_CHARS,
    MAX_FIND_RESULTS,
    MAX_SEARCH_CORPUS_RESULTS,
    ogranicz,
} from "./tool-limits";
import {
    loadCurrentVersionBytes,
    runAddComments,
    runEditDocument,
} from "./docx-edit";
import { type CommentInput } from "../docxComments";
import { retrieve } from "../retrieval/retrieval";
import {
    LEGACY_PERSONAL_SCOPE,
    listMemories,
    personalScope,
    readMemory,
    saveMemory,
} from "../brain/store";
import { isSqliteBackend } from "../supabase";
import {
    MUTATION_APPROVAL_EVENT_TYPE,
    shouldStageMutation,
    stageMutationApproval,
    type StagedToolName,
} from "../mutation-approval";
import { appendAuditEvent } from "../audit";
import type {
    CommentAnnotation,
    DocIndex,
    DocStore,
    EditAnnotation,
    TabularCellStore,
    ToolCall,
    WorkflowStore,
} from "./types";

/**
 * Klasa bledu do logu operacyjnego: nazwa i kod (np. "Error:ENOENT"), bez
 * komunikatu - ten bywa nosnikiem sciezki storage albo fragmentu tresci (R-CC-06).
 */
export function errorClass(err: unknown): string {
    if (err instanceof Error) {
        const code = (err as { code?: unknown }).code;
        return typeof code === "string" ? `${err.name}:${code}` : err.name;
    }
    return typeof err;
}

async function readDocumentContent(
    docLabel: string,
    docStore: DocStore,
    write: (s: string) => void,
    docIndex?: DocIndex,
    db?: ReturnType<typeof createServerSupabase>,
    opts?: {
        emitEvents?: boolean;
        /**
         * Dla PDF: wynik ekstrakcji (tekst + zakladki) z TEGO SAMEGO odczytu, co
         * zwracany tekst. Wypelniany dopiero PO strazniku input-security - z
         * dokumentu wstrzymanego nie wychodzi nawet tytul zakladki.
         */
        pdfOut?: { value: PdfExtraction | null };
        /**
         * Jawny sygnal: true TYLKO gdy zwrocono tresc dokumentu. Zamiast zgadywac po
         * prefiksie tekstu (isReadFailureSentinel) - dokument zaczynajacy sie od
         * `Dokument "` bylby wtedy brany za wstrzymanie i oddany w calosci, bez okna.
         */
        okOut?: { value: boolean };
    },
): Promise<string> {
    const emitEvents = opts?.emitEvents ?? true;
    let pdfMeta: PdfExtraction | null = null;
    // R-CC-06: log operacyjny NIE niesie nazwy pliku pisma ani storage_path
    // (w kancelarii to czesto nazwisko klienta i rodzaj sprawy). Identyfikujemy
    // odczyt etykieta docLabel, document_id, typem i dlugosciami.
    console.log(`[read_document] called with docLabel="${docLabel}"`);
    const docInfo = docStore.get(docLabel);
    if (!docInfo) {
        console.log(
            `[read_document] MISS — docLabel "${docLabel}" not in docStore. Known labels:`,
            Array.from(docStore.keys()),
        );
        return "Document not found.";
    }
    const documentId = docIndex?.[docLabel]?.document_id;
    const logRef = `docLabel="${docLabel}" document_id=${documentId ?? "-"}`;
    console.log(
        `[read_document] docInfo: ${logRef} file_type="${docInfo.file_type}"`,
    );

    const emitDocRead = () => {
        if (!emitEvents) return;
        write(
            `data: ${JSON.stringify({
                type: "doc_read",
                filename: docInfo.filename,
                document_id: documentId,
            })}\n\n`,
        );
    };
    if (emitEvents)
        write(
            `data: ${JSON.stringify({
                type: "doc_read_start",
                filename: docInfo.filename,
                document_id: documentId,
            })}\n\n`,
        );
    try {
        // Prefer the current tracked-changes version (if any) so read_document
        // reflects accepted/pending edits rather than the original upload.
        let raw: ArrayBuffer | null = null;
        let sourcePath = docInfo.storage_path;
        if (documentId && db) {
            const current = await loadCurrentVersionBytes(documentId, db);
            if (current) {
                raw = current.bytes.buffer.slice(
                    current.bytes.byteOffset,
                    current.bytes.byteOffset + current.bytes.byteLength,
                ) as ArrayBuffer;
                sourcePath = current.storage_path;
                console.log(
                    `[read_document] using current version (bytes=${raw.byteLength}) ${logRef}`,
                );
            } else {
                console.log(
                    `[read_document] loadCurrentVersionBytes returned null for ${logRef}, falling back to original upload`,
                );
            }
        }
        if (!raw) {
            raw = await downloadFile(docInfo.storage_path);
            if (raw) {
                console.log(
                    `[read_document] fallback download of original upload (bytes=${raw.byteLength}) ${logRef}`,
                );
            }
        }
        if (!raw) {
            console.log(
                `[read_document] FAILED to download any bytes for ${logRef} (source=${sourcePath === docInfo.storage_path ? "original" : "version"})`,
            );
            emitDocRead();
            return "Document could not be read.";
        }
        // Log the first 8 bytes so we can identify real file format regardless
        // of the declared file_type. Valid .docx starts with "PK\x03\x04"
        // (zip). Legacy .doc starts with "\xD0\xCF\x11\xE0" (OLE/CFB).
        // %PDF-1 is a PDF even if mislabeled. Truncated uploads show as all-zero.
        {
            const head = Buffer.from(raw).subarray(0, 8);
            const hex = head.toString("hex");
            const ascii = head.toString("binary").replace(/[^\x20-\x7e]/g, ".");
            console.log(
                `[read_document] magic bytes hex=${hex} ascii="${ascii}" for ${logRef}`,
            );
        }
        let text: string;
        if (docInfo.file_type === "pdf") {
            // Ten sam tekst co extractPdfText (to cienka nakladka), plus zakladki
            // z tego samego otwarcia - dla get_document_outline.
            pdfMeta = await extractPdfDocument(raw);
            // Strony bez warstwy tekstu (skan, akta mieszane): tekst z OCR z
            // indeksu albo jawny komunikat - nigdy same znaczniki [Page N].
            pdfMeta = await uzupelnijStronyZOcr(pdfMeta, documentId, db);
            text = pdfMeta.text;
            console.log(
                `[read_document] pdf extracted length=${text.length} for ${logRef}`,
            );
        } else if (docInfo.file_type === "docx") {
            // Use the same flattening as the edit_document matcher so the
            // LLM sees exactly the characters it can anchor against.
            text = await extractDocxBodyText(Buffer.from(raw));
            console.log(
                `[read_document] docx extractDocxBodyText length=${text.length} for ${logRef}`,
            );
            if (!text) {
                console.log(
                    `[read_document] docx accepted-view extractor returned empty, falling back to mammoth for ${logRef}`,
                );
                const mammoth = await import("mammoth");
                const result = await mammoth.extractRawText({
                    buffer: Buffer.from(raw),
                });
                text = result.value;
                console.log(
                    `[read_document] docx mammoth fallback length=${text.length} for ${logRef}`,
                );
            }
        } else {
            console.log(
                `[read_document] unknown file_type="${docInfo.file_type}" for ${logRef}, trying mammoth`,
            );
            const mammoth = await import("mammoth");
            const result = await mammoth.extractRawText({
                buffer: Buffer.from(raw),
            });
            text = result.value;
            console.log(
                `[read_document] mammoth length=${text.length} for ${logRef}`,
            );
        }
        console.log(
            // Bez fragmentu tekstu: log jest lokalny, ale tresc pisma nie ma
            // w nim czego szukac (ADR-0157; test read-document-log.test.ts).
            `[read_document] DONE ${logRef} finalTextLength=${text.length}`,
        );

        // ADR-0020 W4: obrona w glab. Tuz przed podaniem tresci do promptu
        // sprawdzamy twarde sygnaly manipulacji (prompt-injection / ukryte akcje
        // PDF). Lapie dokumenty wgrane przed wpieciem skanu w ingest (W2) albo
        // oznaczone do przegladu. Lekko - blokujemy tylko na blocked/human_review.
        const guard = analyzeInput({
            text,
            fileName: docInfo.filename,
            declaredType:
                docInfo.file_type === "pdf" ? "application/pdf" : undefined,
            buffer: new Uint8Array(raw),
        });
        if (isHardThreat(guard, inputSecurityEnforce())) {
            console.log(
                `[read_document] WSTRZYMANY przez input-security action=${guard.action} ${logRef}`,
            );
            emitDocRead();
            return `Dokument "${docInfo.filename}" zostal wstrzymany przez kontrole bezpieczenstwa wejscia (mozliwa proba manipulacji modelem, np. wstrzykniete polecenie lub ukryta akcja). Tresc nie zostala wczytana do modelu. Zglos dokument Operatorowi/Inspektorowi do recznej oceny.`;
        }

        emitDocRead();
        if (opts?.pdfOut) opts.pdfOut.value = pdfMeta;
        if (opts?.okOut) opts.okOut.value = true;
        return text;
    } catch (err) {
        // Tylko klasa/kod bledu: komunikat (np. ENOENT ze sciezka storage,
        // blad parsera z fragmentem tresci) moglby niesc nazwe pliku albo tekst.
        console.log(`[read_document] THREW for ${logRef}:`, errorClass(err));
        if (emitEvents)
            write(
                `data: ${JSON.stringify({ type: "doc_read", filename: docInfo.filename })}\n\n`,
            );
        return "Document could not be read.";
    }
}

// Sentinele zwracane przez readDocumentContent gdy tresci NIE udalo sie podac
// do modelu (brak dokumentu, blad odczytu, wstrzymanie przez input-security).
// Dla groundingu (ADR-0005) traktujemy je jak brak zrodla -> null.
function isReadFailureSentinel(text: string): boolean {
    return (
        text === "Document not found." ||
        text === "Document could not be read." ||
        text.startsWith("Dokument \"") // komunikat wstrzymania input-security
    );
}

/**
 * ADR-0005: cichy odczyt pelnego tekstu dokumentu klienta dla mechanicznej
 * weryfikacji cytatow (citation grounding). Reuzywa readDocumentContent (ta sama
 * sciezka co read_document widziana przez model: wersja tracked-changes,
 * ekstrakcja PDF/DOCX, guard input-security), ale BEZ emisji eventow SSE.
 * Zwraca null gdy zrodla nie da sie pobrac - grounding oznaczy wtedy BRAK_ZRODLA.
 */
export async function getDocumentTextForGrounding(
    docLabel: string,
    docStore: DocStore,
    docIndex?: DocIndex,
    db?: ReturnType<typeof createServerSupabase>,
): Promise<string | null> {
    const text = await readDocumentContent(
        docLabel,
        docStore,
        () => {},
        docIndex,
        db,
        { emitEvents: false },
    );
    if (!isReadFailureSentinel(text)) return text;

    // Skany (jpg/png/tiff) nie maja warstwy tekstowej, wiec odczyt pliku zwraca
    // sentinel - a tekst Z OCR lezy w doc_chunks. Bez tego odwrotu cytat wziety
    // doslownie ze skanu dostawal BRAK_ZRODLA, mimo poprawnego rozpoznania
    // (zmierzone 2026-08-21: skan postanowienia, 9/9 slow kontrolnych w bazie,
    // grounding "nie dostarczono tekstu zrodlowego"). Akta papierowe musza dac
    // sie ugruntowac tak samo jak docx.
    const documentId = docIndex?.[docLabel]?.document_id;
    if (!documentId || !db) return null;
    try {
        const { data } = await db
            .from("doc_chunks")
            .select("content")
            .eq("document_id", documentId)
            .order("chunk_index", { ascending: true });
        const zChunkow = ((data ?? []) as { content?: string }[])
            .map((r) => r.content ?? "")
            .join("\n")
            .trim();
        return zChunkow.length > 0 ? zChunkow : null;
    } catch {
        return null;
    }
}

/**
 * Build a whitespace-collapsed, lowercased copy of `text`, plus a map from
 * each character index in the normalized form back to the corresponding
 * index in the original text. Used by `findInDocumentContent` so matches
 * are tolerant of case + whitespace variance but can still return the
 * exact original excerpt.
 */
function normalizeWithMap(text: string): { norm: string; origIdx: number[] } {
    const norm: string[] = [];
    const origIdx: number[] = [];
    let prevSpace = false;
    for (let i = 0; i < text.length; i++) {
        const ch = text[i];
        if (/\s/.test(ch)) {
            if (!prevSpace) {
                norm.push(" ");
                origIdx.push(i);
                prevSpace = true;
            }
        } else {
            norm.push(ch.toLowerCase());
            origIdx.push(i);
            prevSpace = false;
        }
    }
    return { norm: norm.join(""), origIdx };
}

function normalizeQuery(q: string): string {
    return q.trim().replace(/\s+/g, " ").toLowerCase();
}

/**
 * Ctrl+F helper. Returns a JSON-serializable result with up to `maxResults`
 * hits, each containing the original-text excerpt plus surrounding context.
 */
async function findInDocumentContent(params: {
    docLabel: string;
    query: string;
    maxResults?: number;
    contextChars?: number;
    docStore: DocStore;
    write: (s: string) => void;
    docIndex?: DocIndex;
    db?: ReturnType<typeof createServerSupabase>;
}): Promise<string> {
    const {
        docLabel,
        query,
        maxResults,
        contextChars,
        docStore,
        write,
        docIndex,
        db,
    } = params;

    if (!query || !query.trim()) {
        return JSON.stringify({ ok: false, error: "Empty query." });
    }

    const docInfo = docStore.get(docLabel);
    if (!docInfo) {
        return JSON.stringify({
            ok: false,
            error: `Document '${docLabel}' not found.`,
        });
    }

    // Announce the search to the UI, then reuse readDocumentContent for its
    // fallbacks — but suppress its own doc_read events so the user only sees
    // the doc_find block (not a competing doc_read block for the same op).
    write(
        `data: ${JSON.stringify({
            type: "doc_find_start",
            filename: docInfo.filename,
            query,
        })}\n\n`,
    );

    const text = await readDocumentContent(
        docLabel,
        docStore,
        write,
        docIndex,
        db,
        { emitEvents: false },
    );
    if (!text || text === "Document could not be read.") {
        write(
            `data: ${JSON.stringify({
                type: "doc_find",
                filename: docInfo.filename,
                query,
                total_matches: 0,
            })}\n\n`,
        );
        return JSON.stringify({
            ok: false,
            filename: docInfo.filename,
            error: "Document could not be read.",
        });
    }

    const wynik = znajdzTrafienia(text, query, maxResults, contextChars);
    if (!wynik.ok) {
        return JSON.stringify({ ok: false, error: wynik.error });
    }
    const { hits, totalMatches, limity } = wynik;

    write(
        `data: ${JSON.stringify({
            type: "doc_find",
            filename: docInfo.filename,
            query,
            total_matches: totalMatches,
        })}\n\n`,
    );

    return JSON.stringify({
        ok: true,
        filename: docInfo.filename,
        query,
        total_matches: totalMatches,
        returned: hits.length,
        truncated: totalMatches > hits.length,
        ...(limity ? { limits_applied: limity } : {}),
        hits,
    });
}

type TrafienieWDokumencie = {
    index: number;
    excerpt: string;
    context: string;
};

/**
 * Trafienia `query` w tekscie dokumentu (czysta funkcja). `maxResults` i
 * `contextChars` podaje MODEL - przycinamy je TUTAJ (MAX_FIND_RESULTS,
 * MAX_FIND_CONTEXT_CHARS), wiec granica obowiazuje kazde wywolanie: bez niej
 * jedno wywolanie z duzym kontekstem oddawalo przy kazdym trafieniu caly
 * dokument (przeglad 2026-10-08, "limit wierszy != limit danych").
 */
export function znajdzTrafienia(
    text: string,
    query: string,
    maxResultsArg?: number,
    contextCharsArg?: number,
):
    | { ok: false; error: string }
    | { ok: true; hits: TrafienieWDokumencie[]; totalMatches: number; limity?: string } {
    const maxResults = ogranicz(maxResultsArg, 1, MAX_FIND_RESULTS, 20);
    const contextChars = ogranicz(contextCharsArg, 0, MAX_FIND_CONTEXT_CHARS, 80);
    const przyciete = [
        typeof maxResultsArg === "number" && maxResultsArg !== maxResults
            ? `max_results=${maxResults}` : null,
        typeof contextCharsArg === "number" && contextCharsArg !== contextChars
            ? `context_chars=${contextChars}` : null,
    ].filter(Boolean).join(", ");
    const { norm, origIdx } = normalizeWithMap(text);
    const needle = normalizeQuery(query);
    if (!needle) {
        return { ok: false, error: "Empty query after normalization." };
    }

    const hits: TrafienieWDokumencie[] = [];
    let from = 0;
    while (from <= norm.length - needle.length && hits.length < maxResults) {
        const pos = norm.indexOf(needle, from);
        if (pos < 0) break;
        const endNormPos = pos + needle.length;
        const origStart = origIdx[pos] ?? 0;
        const origEnd =
            endNormPos - 1 < origIdx.length
                ? origIdx[endNormPos - 1] + 1
                : text.length;
        const ctxStart = Math.max(0, origStart - contextChars);
        const ctxEnd = Math.min(text.length, origEnd + contextChars);
        hits.push({
            index: hits.length,
            excerpt: text.slice(origStart, origEnd),
            context:
                (ctxStart > 0 ? "…" : "") +
                text.slice(ctxStart, ctxEnd).replace(/\s+/g, " ").trim() +
                (ctxEnd < text.length ? "…" : ""),
        });
        from = pos + Math.max(1, needle.length);
    }

    // Count total occurrences beyond the cap so the model knows whether to narrow the query.
    let totalMatches = hits.length;
    if (hits.length >= maxResults) {
        let probe = from;
        while (probe <= norm.length - needle.length) {
            const pos = norm.indexOf(needle, probe);
            if (pos < 0) break;
            totalMatches++;
            probe = pos + Math.max(1, needle.length);
        }
    }

    return { ok: true, hits, totalMatches, ...(przyciete ? { limity: przyciete } : {}) };
}

export type DocEditedResult = {
    filename: string;
    document_id: string;
    version_id: string;
    version_number: number | null;
    download_url: string;
    annotations: EditAnnotation[];
    errors?: { index: number; reason: string }[]; // edits NOT applied (audit D-10)
};

export type DocCommentedResult = {
    filename: string;
    document_id: string;
    version_id: string;
    version_number: number | null;
    download_url: string;
    annotations: CommentAnnotation[];
};

export type TurnEditState = Map<
    string,
    { versionId: string; versionNumber: number; storagePath: string }
>;

export type DocCreatedResult = {
    filename: string;
    download_url: string;
    document_id?: string;
    version_id?: string;
    version_number?: number | null;
};

export type DocReplicatedResult = {
    /** Filename of the source document being copied. */
    filename: string;
    /** How many copies were produced in this single tool call. */
    count: number;
    /** One entry per new copy. */
    copies: {
        new_filename: string;
        document_id: string;
        version_id: string;
    }[];
};

/**
 * Decyzja scope dla RAG (search_corpus) - audyt P2 #5. Izolacja tajemnicy
 * miedzy sprawami:
 *   - projectId ustawiony -> tylko dokumenty tej sprawy.
 *   - projectId null (czat ogolny) -> DOMYSLNIE tylko dokumenty bez sprawy
 *     (standalone). Wczesniej brak scope => retrieve przeszukiwal CALY korpus
 *     usera, mieszajac akta roznych klientow.
 *   - PATRON_RAG_CROSS_CASE=true -> swiadome wyszukiwanie przekrojowe (caly
 *     korpus), z ostrzezeniem; tymczasowa furtka env do czasu przelacznika UI.
 *
 * Zwraca `documentIds`: lista (scoped) albo undefined (caly korpus, tylko
 * cross-case). `[]` => retrieve zwraca zero trafien (NIE caly korpus).
 */
export async function resolveSearchScope(
    db: ReturnType<typeof createServerSupabase>,
    projectId: string | null | undefined,
    userId?: string,
): Promise<{
    documentIds: string[] | undefined;
    scopeNote?: string;
    crossCase: boolean;
}> {
    if (projectId) {
        // Sprawa: scope po project_id (wspoldzielenie obsluguje warstwa dostepu
        // do czatu/projektu - checkProjectAccess - wiec NIE zawezamy po user_id,
        // by collaborator widzial akta wspolnej sprawy).
        const { data: projDocs } = await db
            .from("documents")
            .select("id")
            .eq("project_id", projectId)
            .eq("status", "ready");
        return {
            documentIds: ((projDocs ?? []) as { id: string }[]).map((d) => d.id),
            crossCase: false,
        };
    }
    if (process.env.PATRON_RAG_CROSS_CASE === "true") {
        return {
            documentIds: undefined,
            crossCase: true,
            scopeNote:
                "UWAGA: wyszukiwanie przekrojowe (PATRON_RAG_CROSS_CASE) - wyniki moga pochodzic z roznych spraw; zweryfikuj proweniencje przed uzyciem.",
        };
    }
    // Czat ogolny: tylko dokumenty standalone WLASCICIELA. user_id zaweza
    // cross-tenant (tryb serwerowy multi-tenant: dokumenty standalone sa osobiste,
    // nigdy wspoldzielone - bez tego filtra czat ogolny moglby siegnac standalone
    // innego usera). Desktop single-user: filtr nieszkodliwy.
    let looseQuery = db
        .from("documents")
        .select("id")
        .is("project_id", null)
        .eq("status", "ready");
    if (userId) looseQuery = looseQuery.eq("user_id", userId);
    const { data: loose } = await looseQuery;
    return {
        documentIds: ((loose ?? []) as { id: string }[]).map((d) => d.id),
        crossCase: false,
        scopeNote:
            "Czat ogolny: przeszukano tylko dokumenty bez przypisanej sprawy (izolacja tajemnicy). Aby pytac o akta konkretnej sprawy, otworz czat w jej kontekscie.",
    };
}

/**
 * Wynik bramki stagingu (ADR-0137) dla pojedynczej akcji o skutkach ubocznych:
 *   - proceed -> staging wylaczony, wykonaj inline jak dotad,
 *   - staged  -> utworzono karte `pending`, akcja NIE wykonuje sie,
 *   - error   -> staging wlaczony, ale zapis karty zawiodl -> fail-closed (nie wykonuj).
 */
type StageOutcome =
    | { mode: "proceed" }
    | { mode: "staged"; approvalId: string }
    | { mode: "error"; error: string };

/**
 * Bramka human-in-the-loop przed wykonaniem narzedzia mutujacego (ADR-0137).
 * Gdy staging wlaczony - stage'uje akcje jako karte `pending` i sygnalizuje, ze
 * NIE nalezy jej wykonywac inline (czeka na zatwierdzenie czlowieka, AI Act
 * art. 14). Domyslnie WLACZONA (aktualizacja ADR-0137 2026-10-06, audyt B-02);
 * swiadome wylaczenie: PATRON_MUTATION_APPROVAL=false.
 */
async function maybeStageMutation(params: {
    toolName: StagedToolName;
    userId: string;
    db: ReturnType<typeof createServerSupabase>;
    chatId: string | null;
    documentId: string | null;
    toolPayload: Record<string, unknown>;
}): Promise<StageOutcome> {
    // Polityka US3 (ADR-0137 + ADR-0092): off/all/high-stakes (fail-closed).
    // Kontekst klasyfikatora pusty - metadane deliverable (typ/wartosc) nie sa
    // dzis dostepne na tym poziomie; high-stakes zachowuje sie jak all (rezerwacja).
    const decision = shouldStageMutation();
    if (!decision.stage) return { mode: "proceed" };
    // C-09: karta nosi czat tury. Kolumna mutation_approvals.chat_id to FK do
    // `chats` - czat tabular (osobna tabela) albo czat, ktorego nie ma, dalby
    // blad FK i fail-closed staging. Wtedy karta bez chat_id, a powiazanie z
    // tura zostaje w audit_log (kolumna chat_id audytu nie jest FK).
    const cardChatId = await chatRowExists(params.db, params.chatId, params.userId)
        ? params.chatId
        : null;
    // Bramka jest domyslnie wlaczona (2026-10-06): wyjatek bazy przy zapisie karty
    // nie moze przerwac calej tury - fail-closed jak przy bledzie zapisu (akcja
    // NIE wykonana, model i uzytkownik dostaja komunikat).
    let card: Awaited<ReturnType<typeof stageMutationApproval>> = null;
    try {
        card = await stageMutationApproval(params.db, {
            userId: params.userId,
            chatId: cardChatId,
            documentId: params.documentId,
            toolName: params.toolName,
            toolPayload: params.toolPayload,
        });
    } catch (err) {
        console.warn(
            "[mutation-approval] stage threw:",
            err instanceof Error ? err.name : typeof err,
        );
        card = null;
    }
    if (!card) {
        return {
            mode: "error",
            error: "Nie udalo sie utworzyc karty zatwierdzenia - akcja NIE zostala wykonana. Sprobuj ponownie.",
        };
    }
    // C-09: samo wstrzymanie zostawia slad w hash-chain (AI Act art. 12/14) -
    // takze takie, o ktorym nikt nigdy nie zdecyduje. Istniejacy event_type
    // decyzji z phase:"staged" (bez pola `decision` - decyzji jeszcze nie ma).
    // Minimalizacja jak przy decyzji: bez argumentow i tresci mutacji.
    await appendAuditEvent(params.db, {
        event_type: MUTATION_APPROVAL_EVENT_TYPE,
        actor_user_id: params.userId,
        chat_id: params.chatId,
        document_id: params.documentId,
        payload: {
            approval_id: card.id,
            tool_name: params.toolName,
            phase: "staged",
            staging_mode: decision.mode,
        },
    });
    return { mode: "staged", approvalId: card.id };
}

/** Czy `chatId` to wiersz `chats` tego uzytkownika (bezpieczny cel FK karty). */
async function chatRowExists(
    db: ReturnType<typeof createServerSupabase>,
    chatId: string | null,
    userId: string,
): Promise<boolean> {
    if (!chatId) return false;
    try {
        const { data, error } = await db
            .from("chats")
            .select("id")
            .eq("id", chatId)
            .eq("user_id", userId)
            .maybeSingle();
        return !error && !!data;
    } catch {
        return false;
    }
}

/** Tool-result dla akcji stage'owanej (model informuje usera o oczekiwaniu). */
function stagedToolResultContent(
    toolName: StagedToolName,
    approvalId: string,
): string {
    return JSON.stringify({
        ok: true,
        staged: true,
        status: "pending",
        approval_id: approvalId,
        note: `Akcja "${toolName}" zostala przygotowana i czeka na zatwierdzenie przez czlowieka (karta ${approvalId}). NIE zostala jeszcze wykonana. Poinformuj uzytkownika, ze musi zatwierdzic karte, aby zapis nastapil.`,
    });
}

/**
 * Read-time guard input-security dla tresci podawanej modelowi SPOZA
 * read_document (ADR-0020 W4; audyt B-03/B-12 - parytet obrony). Tylko w
 * trybie enforce (w OPEN niczego nie wstrzymujemy - jak read_document). Zwraca
 * akcje skanu, gdy tresc ma byc wstrzymana, inaczej null.
 */
export function heldByInputSecurity(
    text: string,
    fileName?: string,
): string | null {
    if (!inputSecurityEnforce()) return null;
    const scan = analyzeInput({ text, fileName });
    return isHardThreat(scan, true) ? scan.action : null;
}

const WITHHELD_MEMORY =
    "Wpis pamieci wstrzymany przez kontrole bezpieczenstwa wejscia (mozliwa proba manipulacji modelem). Tresc nie zostala podana modelowi; wpis wymaga recznej oceny.";

const WITHHELD_SEARCH_HIT =
    "[Tresc fragmentu wstrzymana przez kontrole bezpieczenstwa wejscia (mozliwa proba manipulacji modelem). Dokument wymaga recznej oceny Operatora/Inspektora.]";

/** Akcja agenta wstrzymana na karcie zatwierdzenia w tej turze (ADR-0137). */
export interface StagedMutationTrace {
    tool: StagedToolName;
    approval_id: string;
}

/**
 * Slad zapisu pamieci trwalej do audit_log (audyt B-04) - bez tresci: rodzaj
 * zakresu, akcja, dlugosci i skrot identyfikatora wpisu (slug z tytulu bywa
 * nazwiskiem klienta, wiec nie idzie otwartym tekstem; skrot pozwala Operatorowi
 * powiazac zdarzenie z plikiem w brain/).
 */
export interface MemoryWriteTrace {
    scope_kind: "case" | "personal";
    action: "created" | "updated";
    entry_sha256: string;
    title_chars: number;
    body_chars: number;
}

export function memoryWriteTrace(
    input: { scope: string; slug: string; title: string; body: string },
    action: "created" | "updated",
    caseScope: boolean,
): MemoryWriteTrace {
    return {
        scope_kind: caseScope ? "case" : "personal",
        action,
        entry_sha256: createHash("sha256")
            .update(`${input.scope}/${input.slug}`, "utf8")
            .digest("hex")
            .slice(0, 16),
        title_chars: input.title.length,
        body_chars: input.body.length,
    };
}

/**
 * Zakresy pamieci trwalej (ADR-0057) dla tury. Sprawa: katalog sprawy. Czat
 * ogolny: pamiec osobista KLUCZOWANA uzytkownikiem (audyt B-05 - wczesniej
 * wspolny katalog "personal" dla wszystkich prawnikow w trybie serwerowym).
 * Desktop (SQLite, single-user): odczyt takze z historycznego "personal",
 * zeby nie zgubic pamieci jedynego uzytkownika sprzed zmiany; zapis zawsze
 * do nowego zakresu. Tryb serwerowy NIE czyta historycznego katalogu - nie da
 * sie ustalic, czyj jest.
 */
function memoryScopes(
    projectId: string | null | undefined,
    userId: string,
): { write: string; read: string[] } {
    if (projectId) return { write: projectId, read: [projectId] };
    const own = personalScope(userId);
    return {
        write: own,
        read: isSqliteBackend() ? [own, LEGACY_PERSONAL_SCOPE] : [own],
    };
}

/**
 * Argumenty narzedzia od modelu. Zly JSON nie moze po cichu stac sie `{}`: narzedzie ruszyloby na
 * wartosciach domyslnych, a model nie dowiedzialby sie o swoim bledzie. Pusty ciag to brak argumentow.
 * Komunikat nie cytuje tresci, bo w argumentach bywaja dane sprawy.
 */
export function parseToolArguments(
    surowe: string | undefined,
): { ok: true; args: Record<string, unknown> } | { ok: false; error: string } {
    const blad = "Argumenty narzedzia to nieprawidlowy JSON albo nie obiekt. Wyslij poprawny obiekt JSON.";
    let wartosc: unknown;
    try {
        wartosc = JSON.parse(surowe || "{}");
    } catch {
        return { ok: false, error: blad };
    }
    if (wartosc === null || typeof wartosc !== "object" || Array.isArray(wartosc)) {
        return { ok: false, error: blad };
    }
    return { ok: true, args: wartosc as Record<string, unknown> };
}

export async function runToolCalls(
    toolCalls: ToolCall[],
    docStore: DocStore,
    userId: string,
    db: ReturnType<typeof createServerSupabase>,
    write: (s: string) => void,
    workflowStore?: WorkflowStore,
    tabularStore?: TabularCellStore,
    docIndex?: DocIndex,
    turnEditState?: TurnEditState,
    projectId?: string | null,
    /** Kontekst tury: czat, w ktorym agent proponuje akcje (C-09 - karta i audyt). */
    turnCtx?: { chatId?: string | null },
): Promise<{
    toolResults: unknown[];
    docsRead: { filename: string; document_id?: string }[];
    docsFound: { filename: string; query: string; total_matches: number }[];
    docsCreated: DocCreatedResult[];
    docsReplicated: DocReplicatedResult[];
    workflowsApplied: { workflow_id: string; title: string }[];
    docsEdited: DocEditedResult[];
    docsCommented: DocCommentedResult[];
    /** B-04: slad zapisow pamieci wykonanych inline (do llm_route tury). */
    memoryWrites: MemoryWriteTrace[];
    /**
     * ADR-0137 (aktualizacja 2026-10-06, B-02): akcje wstrzymane w tej turze na
     * karcie `pending`. Czat zamienia je na jawny sygnal SSE `mutation_staged`
     * ("akcja czeka na zatwierdzenie - przejdz do skrzynki"), utrwalany w
     * events wiadomosci - bez argumentow mutacji.
     */
    mutationsStaged: StagedMutationTrace[];
}> {
    const toolResults: unknown[] = [];
    const memoryWrites: MemoryWriteTrace[] = [];
    const mutationsStaged: StagedMutationTrace[] = [];
    // Jedno miejsce, w ktorym tura dowiaduje sie o wstrzymaniu - kazda galaz
    // mutujaca przechodzi przez te sama bramke (maybeStageMutation).
    const stageInTurn = async (
        p: Parameters<typeof maybeStageMutation>[0],
    ): Promise<StageOutcome> => {
        const outcome = await maybeStageMutation(p);
        if (outcome.mode === "staged") {
            mutationsStaged.push({ tool: p.toolName, approval_id: outcome.approvalId });
        }
        return outcome;
    };
    const docsRead: { filename: string; document_id?: string }[] = [];
    const docsFound: {
        filename: string;
        query: string;
        total_matches: number;
    }[] = [];
    const docsCreated: DocCreatedResult[] = [];
    const docsReplicated: DocReplicatedResult[] = [];
    const workflowsApplied: { workflow_id: string; title: string }[] = [];
    const docsEdited: DocEditedResult[] = [];
    const docsCommented: DocCommentedResult[] = [];
    const turnChatId = turnCtx?.chatId ?? null;

    for (const tc of toolCalls) {
        const parsed = parseToolArguments(tc.function.arguments);
        if (!parsed.ok) {
            toolResults.push({
                role: "tool",
                tool_call_id: tc.id,
                content: JSON.stringify({ error: parsed.error }),
            });
            continue;
        }
        const args = parsed.args;

        if (tc.function.name === "remember") {
            // Normalizacja PRZED bramka (ADR-0137, audyt B-04): karta i sciezka
            // inline zapisuja TEN SAM wpis (saveMemory na tych samych polach).
            const memInput = {
                scope: memoryScopes(projectId, userId).write,
                title: String(args.title ?? "").trim(),
                body: String(args.body ?? "").trim(),
                type: typeof args.type === "string" && args.type ? args.type : "notatka",
                slug: "",
            };
            memInput.slug = String(args.slug ?? memInput.title).trim();
            let content: string;
            if (!memInput.title || !memInput.body) {
                content = JSON.stringify({
                    error: "title i body sa wymagane",
                });
            } else {
                // B-04: remember to trwaly zapis agenta - ta sama bramka
                // human-in-the-loop co edit_document / generate_docx.
                const memStage = await stageInTurn({
                    toolName: "remember",
                    userId,
                    db,
                    chatId: turnChatId,
                    documentId: null,
                    toolPayload: { ...memInput },
                });
                if (memStage.mode === "staged") {
                    content = stagedToolResultContent("remember", memStage.approvalId);
                } else if (memStage.mode === "error") {
                    content = JSON.stringify({ error: memStage.error });
                } else {
                    try {
                        const r = saveMemory(memInput);
                        // Skrot liczony z sanityzowanych scope/slug = sciezka pliku.
                        memoryWrites.push(
                            memoryWriteTrace(
                                { ...memInput, scope: r.scope, slug: r.slug },
                                r.action,
                                !!projectId,
                            ),
                        );
                        content = JSON.stringify({
                            ok: true,
                            action: r.action,
                            slug: r.slug,
                            scope: r.scope,
                        });
                    } catch (e) {
                        content = JSON.stringify(bladNarzedziaDlaModelu("remember", e));
                    }
                }
            }
            toolResults.push({ role: "tool", tool_call_id: tc.id, content });
        } else if (tc.function.name === "recall") {
            const scopes = memoryScopes(projectId, userId);
            const scope = scopes.write;
            const slug = (args.slug as string | undefined)?.trim();
            let content: string;
            try {
                if (slug) {
                    let m: ReturnType<typeof readMemory> = null;
                    for (const sc of scopes.read) {
                        m = readMemory(sc, slug);
                        if (m) break;
                    }
                    // B-03: parytet z read_document - w trybie enforce wpis pamieci
                    // z twardym sygnalem manipulacji (zatruta pamiec trwala) nie
                    // trafia do modelu.
                    const held = m
                        ? heldByInputSecurity(
                              [m.meta.title, m.meta.description, m.body]
                                  .filter(Boolean)
                                  .join("\n"),
                          )
                        : null;
                    content = !m
                        ? JSON.stringify({ note: "Brak wpisu o tym slug." })
                        : held
                          ? JSON.stringify({ slug, withheld: true, note: WITHHELD_MEMORY })
                          : JSON.stringify({ slug, meta: m.meta, body: m.body });
                } else {
                    // Wpis z zakresu uzytkownika przeslania wpis o tym samym
                    // slug z zakresu historycznego (desktop, B-05).
                    const seen = new Set<string>();
                    const memories = scopes.read.flatMap((sc) =>
                        listMemories(sc).filter((x) => {
                            if (seen.has(x.slug)) return false;
                            seen.add(x.slug);
                            return true;
                        }),
                    ).map((x) =>
                        // B-03: tytul/opis wpisu tez ida do modelu.
                        heldByInputSecurity(`${x.title}\n${x.description}`)
                            ? { slug: x.slug, withheld: true as const, note: WITHHELD_MEMORY }
                            : x,
                    );
                    content = JSON.stringify({ scope, memories });
                }
            } catch (e) {
                content = JSON.stringify(bladNarzedziaDlaModelu("recall", e));
            }
            toolResults.push({ role: "tool", tool_call_id: tc.id, content });
        } else if (tc.function.name === "search_corpus") {
            const query = (args.query as string) ?? "";
            // Liczbe fragmentow podaje model - sufit MAX_SEARCH_CORPUS_RESULTS
            // (przeglad 2026-10-08): bez niego jedno wywolanie wciagalo cale akta.
            const maxResults = ogranicz(args.max_results, 1, MAX_SEARCH_CORPUS_RESULTS, 8);
            const maxResultsPrzyciete =
                typeof args.max_results === "number" && args.max_results !== maxResults;
            // Scope RAG (audyt P2 #5) - izolacja tajemnicy miedzy sprawami.
            // retrieve() degraduje do BM25+graf bez wektora. documentIds=[] =>
            // zero trafien (NIE caly korpus). Logika w resolveSearchScope.
            const {
                documentIds: docFilter,
                scopeNote,
                crossCase: crossCaseSearch,
            } = await resolveSearchScope(db, projectId, userId);
            let content: string;
            try {
                const hits = await retrieve(query, maxResults, {
                    documentIds: docFilter,
                });
                const ids = [...new Set(hits.map((h) => h.documentId))];
                // Proweniencja: dokument -> (plik, sprawa). Pozwala pokazac, z
                // ktorej sprawy pochodzi trafienie i ostrzec o przekroczeniu
                // granicy sprawy (audyt P2 #5).
                const fnMap = new Map<string, string>();
                const projOfDoc = new Map<string, string | null>();
                const securityOfDoc = new Map<string, string | null>();
                if (ids.length) {
                    const { data: docs } = await db
                        .from("documents")
                        .select("id, filename, project_id, security_status")
                        .in("id", ids);
                    for (const d of (docs ?? []) as {
                        id: string;
                        filename: string;
                        project_id: string | null;
                        security_status?: string | null;
                    }[]) {
                        fnMap.set(d.id, d.filename);
                        projOfDoc.set(d.id, d.project_id ?? null);
                        securityOfDoc.set(d.id, d.security_status ?? null);
                    }
                }
                // B-12: read-time guard jak w read_document (ADR-0020 W4). W trybie
                // enforce chunk dokumentu oznaczonego human_review/blocked (np.
                // zindeksowanego wczesniej w trybie OPEN) albo chunk, ktory sam
                // jest twardym sygnalem manipulacji, nie trafia do modelu -
                // trafienie zostaje (proweniencja), tresc jest wstrzymana.
                const enforce = inputSecurityEnforce();
                const hitText = (h: { documentId: string; content: string }): {
                    text: string;
                    withheld?: true;
                } => {
                    if (!enforce) return { text: h.content };
                    const docStatus = securityOfDoc.get(h.documentId);
                    const held =
                        docStatus === "human_review" ||
                        docStatus === "blocked" ||
                        heldByInputSecurity(h.content) !== null;
                    return held
                        ? { text: WITHHELD_SEARCH_HIT, withheld: true }
                        : { text: h.content };
                };
                const caseProjectIds = [
                    ...new Set(
                        [...projOfDoc.values()].filter(
                            (p): p is string => !!p,
                        ),
                    ),
                ];
                const caseNameMap = new Map<string, string>();
                if (caseProjectIds.length) {
                    const { data: projs } = await db
                        .from("projects")
                        .select("id, name")
                        .in("id", caseProjectIds);
                    for (const p of (projs ?? []) as {
                        id: string;
                        name: string;
                    }[]) {
                        caseNameMap.set(p.id, p.name);
                    }
                }
                const caseOf = (docId: string): string => {
                    const pid = projOfDoc.get(docId) ?? null;
                    return pid
                        ? (caseNameMap.get(pid) ?? pid)
                        : "bez sprawy";
                };
                // Ostrzezenie gdy trafienia przekraczaja granice jednej sprawy.
                const distinctCases = new Set(ids.map((id) => caseOf(id)));
                const crossNote =
                    distinctCases.size > 1
                        ? "UWAGA: wyniki pochodza z roznych spraw - sprawdz pole 'case' kazdego trafienia (granica tajemnicy)."
                        : undefined;
                content = JSON.stringify({
                    query,
                    cross_case: crossCaseSearch,
                    results: hits.map((h) => ({
                        document_id: h.documentId,
                        filename: fnMap.get(h.documentId) ?? h.documentId,
                        case: caseOf(h.documentId),
                        // Proweniencja strony (audyt P2 #10) - pozwala cytowac "str. N".
                        page: h.pageNo ?? null,
                        chunk_index: h.chunkIndex,
                        score: Number(h.score.toFixed(4)),
                        ...hitText(h),
                    })),
                    note:
                        [
                            hits.length
                                ? undefined
                                : "Brak trafien w korpusie dla tego zapytania.",
                            crossNote,
                            scopeNote,
                            maxResultsPrzyciete
                                ? `max_results ograniczone do ${MAX_SEARCH_CORPUS_RESULTS} - zawez zapytanie, zamiast prosic o wiecej.`
                                : undefined,
                        ]
                            .filter(Boolean)
                            .join(" ") || undefined,
                });
            } catch (e) {
                content = JSON.stringify({
                    query,
                    results: [],
                    ...bladNarzedziaDlaModelu("search_corpus", e),
                });
            }
            toolResults.push({ role: "tool", tool_call_id: tc.id, content });
        } else if (tc.function.name === "read_document") {
            const rawDocId = args.doc_id as string;
            const docId =
                resolveDocLabel(rawDocId, docStore, docIndex) ?? rawDocId;
            const content = await readDocumentContent(
                docId,
                docStore,
                write,
                docIndex,
                db,
            );
            const filename = docStore.get(docId)?.filename;
            const documentId = docIndex?.[docId]?.document_id;
            if (filename) docsRead.push({ filename, document_id: documentId });
            toolResults.push({
                role: "tool",
                tool_call_id: tc.id,
                content: filename
                    ? `${citationReminder(docId, filename)}\n\n${content}`
                    : content,
            });
        } else if (tc.function.name === "get_document_text") {
            // ADR-0117: stronicowany odczyt. Ta sama sciezka co read_document
            // (resolver, wersja tracked-changes, ekstrakcja, guard input-security
            // przez readDocumentContent), tylko zwracamy okno char_offset/max_chars
            // z jawnym next_offset/truncated zamiast calego tekstu.
            const rawDocId = args.doc_id as string;
            const docId =
                resolveDocLabel(rawDocId, docStore, docIndex) ?? rawDocId;
            const charOffset =
                typeof args.char_offset === "number" ? args.char_offset : 0;
            const maxChars =
                typeof args.max_chars === "number" ? args.max_chars : undefined;
            // Zakres stron (PDF, znaczniki [Page N]) - para z get_document_outline:
            // agent czyta spis, potem TYLKO strony wybranej sekcji.
            const startPage =
                typeof args.start_page === "number" ? args.start_page : undefined;
            const endPage =
                typeof args.end_page === "number" ? args.end_page : undefined;
            const pdfOut: { value: PdfExtraction | null } = { value: null };
            const okOut = { value: false };
            const full = await readDocumentContent(
                docId,
                docStore,
                write,
                docIndex,
                db,
                { pdfOut, okOut },
            );
            if (!okOut.value) {
                // Brak dokumentu / blad odczytu / wstrzymanie input-security -
                // zwroc komunikat bez okienkowania (jak read_document), nie udawaj
                // okna tekstu. Jawna flaga, nie prefiks tekstu.
                toolResults.push({
                    role: "tool",
                    tool_call_id: tc.id,
                    content: full,
                });
            } else {
                const filename = docStore.get(docId)?.filename;
                const documentId = docIndex?.[docId]?.document_id;
                if (filename)
                    docsRead.push({ filename, document_id: documentId });
                const zakres =
                    startPage !== undefined || endPage !== undefined
                        ? pagesSlice(
                              full,
                              pdfOut.value?.pageOffsets,
                              startPage,
                              endPage,
                          )
                        : null;
                if (zakres && "error" in zakres) {
                    toolResults.push({
                        role: "tool",
                        tool_call_id: tc.id,
                        content: JSON.stringify({
                            doc_id: docId,
                            filename: filename ?? docId,
                            error: zakres.error,
                        }),
                    });
                    continue;
                }
                // Z zakresem stron okno (char_offset/next_offset) liczy sie
                // WEWNATRZ tego zakresu - opisane w definicji narzedzia.
                const window = boundedDocumentText(
                    zakres ? zakres.text : full,
                    charOffset,
                    maxChars,
                );
                toolResults.push({
                    role: "tool",
                    tool_call_id: tc.id,
                    content: JSON.stringify({
                        doc_id: docId,
                        filename: filename ?? docId,
                        ...(zakres
                            ? {
                                  start_page: zakres.start_page,
                                  end_page: zakres.end_page,
                                  page_count: zakres.page_count,
                                  end_page_clamped: zakres.clamped,
                              }
                            : {}),
                        char_offset: window.charOffset,
                        max_chars: window.maxChars,
                        total_chars: window.totalChars,
                        next_offset: window.nextOffset,
                        truncated: window.truncated,
                        note: filename
                            ? citationReminder(docId, filename)
                            : undefined,
                        text: window.text,
                    }),
                });
            }
        } else if (tc.function.name === "get_document_outline") {
            // Spis tresci z zakladek PDF z zakresami stron. Drzewo liczone z TYCH
            // SAMYCH bajtow i TEGO SAMEGO odczytu co tekst (biezaca wersja, guard
            // input-security) - nie z documents.structure_tree, ktore powstaje
            // przy wgraniu oryginalu i po nowej wersji wskazywaloby inne strony.
            const rawDocId = args.doc_id as string;
            const docId =
                resolveDocLabel(rawDocId, docStore, docIndex) ?? rawDocId;
            const pdfOut: { value: PdfExtraction | null } = { value: null };
            const okOut = { value: false };
            const full = await readDocumentContent(
                docId,
                docStore,
                write,
                docIndex,
                db,
                { pdfOut, okOut },
            );
            let content: string;
            if (!okOut.value) {
                // Komunikat porazki odczytu (krotki, bez tresci dokumentu).
                content = full;
            } else {
                const filename = docStore.get(docId)?.filename ?? docId;
                const spis = pdfOut.value
                    ? outlineForAgent(
                          buildStructureTree("pdf", pdfOut.value, "") as
                              | StructureTreeNode[]
                              | null,
                          pdfOut.value.pageCount,
                          {
                              maxDepth:
                                  typeof args.max_depth === "number"
                                      ? args.max_depth
                                      : undefined,
                              nodeId:
                                  typeof args.node_id === "string"
                                      ? args.node_id
                                      : undefined,
                          },
                      )
                    : {
                          available: false,
                          reason: "An outline is available only for PDF documents with bookmarks. Use find_in_document for targeted lookups or get_document_text to read the document.",
                      };
                content = JSON.stringify({ doc_id: docId, filename, ...spis });
            }
            toolResults.push({ role: "tool", tool_call_id: tc.id, content });
        } else if (tc.function.name === "find_in_document") {
            const rawDocId = args.doc_id as string;
            const docId =
                resolveDocLabel(rawDocId, docStore, docIndex) ?? rawDocId;
            const query = (args.query as string) ?? "";
            const maxResults =
                typeof args.max_results === "number"
                    ? args.max_results
                    : undefined;
            const contextChars =
                typeof args.context_chars === "number"
                    ? args.context_chars
                    : undefined;
            const content = await findInDocumentContent({
                docLabel: docId,
                query,
                maxResults,
                contextChars,
                docStore,
                write,
                docIndex,
                db,
            });
            const filename = docStore.get(docId)?.filename;
            if (filename) {
                let totalMatches = 0;
                try {
                    const parsed = JSON.parse(content) as {
                        total_matches?: number;
                    };
                    totalMatches = parsed.total_matches ?? 0;
                } catch {
                    /* ignore — still record the find attempt */
                }
                docsFound.push({
                    filename,
                    query,
                    total_matches: totalMatches,
                });
            }
            toolResults.push({ role: "tool", tool_call_id: tc.id, content });
        } else if (tc.function.name === "list_documents") {
            const list = Array.from(docStore.entries()).map(
                ([doc_id, info]) => ({
                    doc_id,
                    filename: info.filename,
                    file_type: info.file_type,
                }),
            );
            toolResults.push({
                role: "tool",
                tool_call_id: tc.id,
                content: JSON.stringify(list),
            });
        } else if (tc.function.name === "fetch_documents") {
            const rawDocIds = (args.doc_ids as string[]) ?? [];
            const docIds = rawDocIds.map(
                (id) => resolveDocLabel(id, docStore, docIndex) ?? id,
            );
            const parts: string[] = [];
            for (const docId of docIds) {
                const content = await readDocumentContent(
                    docId,
                    docStore,
                    write,
                    docIndex,
                    db,
                );
                const filename = docStore.get(docId)?.filename ?? docId;
                parts.push(
                    `--- ${filename} (${docId}) ---\n${citationReminder(docId, filename)}\n\n${content}`,
                );
                if (docStore.get(docId)) {
                    const documentId = docIndex?.[docId]?.document_id;
                    docsRead.push({ filename, document_id: documentId });
                }
            }
            toolResults.push({
                role: "tool",
                tool_call_id: tc.id,
                content: parts.join("\n\n"),
            });
        } else if (tc.function.name === "list_workflows") {
            const list = workflowStore
                ? Array.from(workflowStore.entries()).map(([id, w]) => ({
                      id,
                      title: w.title,
                  }))
                : [];
            toolResults.push({
                role: "tool",
                tool_call_id: tc.id,
                content: JSON.stringify(list),
            });
        } else if (tc.function.name === "read_workflow") {
            const wfId = args.workflow_id as string;
            const wf = workflowStore?.get(wfId);
            if (wf) {
                write(
                    `data: ${JSON.stringify({ type: "workflow_applied", workflow_id: wfId, title: wf.title })}\n\n`,
                );
                workflowsApplied.push({ workflow_id: wfId, title: wf.title });
            }
            toolResults.push({
                role: "tool",
                tool_call_id: tc.id,
                content: wf ? wf.prompt_md : `Workflow '${wfId}' not found.`,
            });
        } else if (tc.function.name === "read_table_cells" && tabularStore) {
            const colIndices = args.col_indices as number[] | undefined;
            const rowIndices = args.row_indices as number[] | undefined;

            const filteredCols = colIndices?.length
                ? tabularStore.columns.filter((_, i) => colIndices.includes(i))
                : tabularStore.columns;
            const filteredDocs = rowIndices?.length
                ? tabularStore.documents.filter((_, i) =>
                      rowIndices.includes(i),
                  )
                : tabularStore.documents;

            const label = `${filteredCols.length} ${filteredCols.length === 1 ? "column" : "columns"} × ${filteredDocs.length} ${filteredDocs.length === 1 ? "row" : "rows"}`;
            write(
                `data: ${JSON.stringify({ type: "doc_read_start", filename: label })}\n\n`,
            );

            const lines: string[] = [];
            for (const col of filteredCols) {
                const colPos = tabularStore.columns.findIndex(
                    (c) => c.index === col.index,
                );
                for (const doc of filteredDocs) {
                    const rowPos = tabularStore.documents.findIndex(
                        (d) => d.id === doc.id,
                    );
                    const cell = tabularStore.cells.get(
                        `${col.index}:${doc.id}`,
                    );
                    lines.push(
                        `[COL:${colPos} "${col.name}" | ROW:${rowPos} "${doc.filename}"]`,
                    );
                    if (cell?.summary) {
                        lines.push(`Summary: ${cell.summary}`);
                        if (cell.flag) lines.push(`Flag: ${cell.flag}`);
                        if (cell.reasoning)
                            lines.push(`Reasoning: ${cell.reasoning}`);
                    } else {
                        lines.push(`(not yet generated)`);
                    }
                    lines.push("");
                }
            }

            write(
                `data: ${JSON.stringify({ type: "doc_read", filename: label })}\n\n`,
            );
            docsRead.push({ filename: label });
            toolResults.push({
                role: "tool",
                tool_call_id: tc.id,
                content: lines.join("\n") || "No cells found.",
            });
        } else if (tc.function.name === "edit_document" && docIndex) {
            const rawDocId = args.doc_id as string;
            const editsRaw = args.edits as unknown[] | undefined;
            const docId =
                resolveDocLabel(rawDocId, docStore, docIndex) ?? rawDocId;
            const docInfo = docStore.get(docId);
            const indexed = docIndex?.[docId];

            const emitEditError = (
                filename: string,
                documentId: string,
                error: string,
            ) => {
                // Surface the failure as a failed "Edited" block in the UI
                // (start → done-with-error) so it matches the shape the
                // success/late-failure paths already use.
                write(
                    `data: ${JSON.stringify({
                        type: "doc_edited_start",
                        filename,
                    })}\n\n`,
                );
                write(
                    `data: ${JSON.stringify({
                        type: "doc_edited",
                        filename,
                        document_id: documentId,
                        version_id: "",
                        download_url: "",
                        annotations: [],
                        error,
                    })}\n\n`,
                );
            };

            if (!docInfo || !indexed) {
                const err = `Document '${docId}' not found in this chat's attachments.`;
                emitEditError(docId, indexed?.document_id ?? "", err);
                toolResults.push({
                    role: "tool",
                    tool_call_id: tc.id,
                    content: JSON.stringify({ error: err }),
                });
            } else if (!Array.isArray(editsRaw) || editsRaw.length === 0) {
                const err = "edits array is required and must not be empty.";
                emitEditError(docInfo.filename, indexed.document_id, err);
                toolResults.push({
                    role: "tool",
                    tool_call_id: tc.id,
                    content: JSON.stringify({ error: err }),
                });
            } else if (docInfo.file_type !== "docx") {
                const err = "edit_document only supports .docx files.";
                emitEditError(docInfo.filename, indexed.document_id, err);
                toolResults.push({
                    role: "tool",
                    tool_call_id: tc.id,
                    content: JSON.stringify({ error: err }),
                });
            } else {
                // Normalizacja edits PRZED bramka, by sciezka staged i inline
                // wykonywaly DOKLADNIE te same (skoercowane) edits - parytet.
                const edits: EditInput[] = (
                    editsRaw as Record<string, unknown>[]
                ).map((e) => ({
                    find: String(e.find ?? ""),
                    replace: String(e.replace ?? ""),
                    context_before: String(e.context_before ?? ""),
                    context_after: String(e.context_after ?? ""),
                    reason: e.reason ? String(e.reason) : undefined,
                }));
                // ADR-0137: bramka human-in-the-loop przed zapisem dokumentu.
                const stageOutcome = await stageInTurn({
                    toolName: "edit_document",
                    userId,
                    db,
                    chatId: turnChatId,
                    documentId: indexed.document_id,
                    toolPayload: {
                        doc_id: docId,
                        document_id: indexed.document_id,
                        filename: docInfo.filename,
                        edits,
                    },
                });
                if (stageOutcome.mode !== "proceed") {
                    if (stageOutcome.mode === "staged") {
                        write(
                            `data: ${JSON.stringify({
                                type: "doc_edited",
                                filename: docInfo.filename,
                                document_id: indexed.document_id,
                                version_id: "",
                                download_url: "",
                                annotations: [],
                                staged: true,
                                approval_id: stageOutcome.approvalId,
                            })}\n\n`,
                        );
                        toolResults.push({
                            role: "tool",
                            tool_call_id: tc.id,
                            content: stagedToolResultContent(
                                "edit_document",
                                stageOutcome.approvalId,
                            ),
                        });
                    } else {
                        emitEditError(
                            docInfo.filename,
                            indexed.document_id,
                            stageOutcome.error,
                        );
                        toolResults.push({
                            role: "tool",
                            tool_call_id: tc.id,
                            content: JSON.stringify({ error: stageOutcome.error }),
                        });
                    }
                    continue;
                }
                write(
                    `data: ${JSON.stringify({
                        type: "doc_edited_start",
                        filename: docInfo.filename,
                    })}\n\n`,
                );
                const reuseVersion = turnEditState?.get(indexed.document_id);
                const result = await runEditDocument({
                    documentId: indexed.document_id,
                    userId,
                    edits,
                    db,
                    reuseVersion,
                });

                if (result.ok) {
                    turnEditState?.set(indexed.document_id, {
                        versionId: result.version_id,
                        versionNumber: result.version_number,
                        storagePath: result.storage_path,
                    });
                    // Keep the chat-local doc label pointed at the latest
                    // edited version so any follow-up read_document call in
                    // the same assistant turn reads and cites the same bytes.
                    if (docIndex[docId]) {
                        docIndex[docId] = {
                            ...docIndex[docId],
                            version_id: result.version_id,
                            version_number: result.version_number,
                        };
                    }
                    const currentDocStore = docStore.get(docId);
                    if (currentDocStore) {
                        docStore.set(docId, {
                            ...currentDocStore,
                            storage_path: result.storage_path,
                        });
                    }
                    const payload: DocEditedResult = {
                        filename: docInfo.filename,
                        document_id: indexed.document_id,
                        version_id: result.version_id,
                        version_number: result.version_number,
                        download_url: result.download_url,
                        annotations: result.annotations,
                        ...(result.errors.length > 0 ? { errors: result.errors } : {}),
                    };
                    docsEdited.push(payload);
                    write(
                        `data: ${JSON.stringify({
                            type: "doc_edited",
                            ...payload,
                        })}\n\n`,
                    );
                    toolResults.push({
                        role: "tool",
                        tool_call_id: tc.id,
                        content: JSON.stringify({
                            ok: true,
                            doc_id: docId,
                            document_id: indexed.document_id,
                            version_id: result.version_id,
                            version_number: result.version_number,
                            applied: result.annotations.length,
                            errors: result.errors,
                        }),
                    });
                } else {
                    write(
                        `data: ${JSON.stringify({
                            type: "doc_edited",
                            filename: docInfo.filename,
                            document_id: indexed.document_id,
                            version_id: "",
                            download_url: "",
                            annotations: [],
                            error: result.error,
                        })}\n\n`,
                    );
                    toolResults.push({
                        role: "tool",
                        tool_call_id: tc.id,
                        content: JSON.stringify({
                            ok: false,
                            error: result.error,
                        }),
                    });
                }
            }
        } else if (tc.function.name === "add_comments" && docIndex) {
            const rawDocId = args.doc_id as string;
            const commentsRaw = args.comments as unknown[] | undefined;
            const docId =
                resolveDocLabel(rawDocId, docStore, docIndex) ?? rawDocId;
            const docInfo = docStore.get(docId);
            const indexed = docIndex?.[docId];

            const emitCommentError = (
                filename: string,
                documentId: string,
                error: string,
            ) => {
                write(
                    `data: ${JSON.stringify({
                        type: "doc_commented_start",
                        filename,
                    })}\n\n`,
                );
                write(
                    `data: ${JSON.stringify({
                        type: "doc_commented",
                        filename,
                        document_id: documentId,
                        version_id: "",
                        download_url: "",
                        annotations: [],
                        error,
                    })}\n\n`,
                );
            };

            if (!docInfo || !indexed) {
                const err = `Document '${docId}' not found in this chat's attachments.`;
                emitCommentError(docId, indexed?.document_id ?? "", err);
                toolResults.push({
                    role: "tool",
                    tool_call_id: tc.id,
                    content: JSON.stringify({ error: err }),
                });
            } else if (!Array.isArray(commentsRaw) || commentsRaw.length === 0) {
                const err = "comments array is required and must not be empty.";
                emitCommentError(docInfo.filename, indexed.document_id, err);
                toolResults.push({
                    role: "tool",
                    tool_call_id: tc.id,
                    content: JSON.stringify({ error: err }),
                });
            } else if (docInfo.file_type !== "docx") {
                const err = "add_comments only supports .docx files.";
                emitCommentError(docInfo.filename, indexed.document_id, err);
                toolResults.push({
                    role: "tool",
                    tool_call_id: tc.id,
                    content: JSON.stringify({ error: err }),
                });
            } else {
                // Normalizacja PRZED bramka - parytet staged/inline (jak edit).
                const comments: CommentInput[] = (
                    commentsRaw as Record<string, unknown>[]
                ).map((c) => ({
                    find: String(c.find ?? ""),
                    context_before: String(c.context_before ?? ""),
                    context_after: String(c.context_after ?? ""),
                    text: String(c.text ?? ""),
                }));
                // ADR-0137 (US3): bramka human-in-the-loop przed dodaniem komentarzy.
                const stageOutcome = await stageInTurn({
                    toolName: "add_comments",
                    userId,
                    db,
                    chatId: turnChatId,
                    documentId: indexed.document_id,
                    toolPayload: {
                        doc_id: docId,
                        document_id: indexed.document_id,
                        filename: docInfo.filename,
                        comments,
                    },
                });
                if (stageOutcome.mode !== "proceed") {
                    if (stageOutcome.mode === "staged") {
                        write(
                            `data: ${JSON.stringify({
                                type: "doc_commented",
                                filename: docInfo.filename,
                                document_id: indexed.document_id,
                                version_id: "",
                                download_url: "",
                                annotations: [],
                                staged: true,
                                approval_id: stageOutcome.approvalId,
                            })}\n\n`,
                        );
                        toolResults.push({
                            role: "tool",
                            tool_call_id: tc.id,
                            content: stagedToolResultContent(
                                "add_comments",
                                stageOutcome.approvalId,
                            ),
                        });
                    } else {
                        emitCommentError(
                            docInfo.filename,
                            indexed.document_id,
                            stageOutcome.error,
                        );
                        toolResults.push({
                            role: "tool",
                            tool_call_id: tc.id,
                            content: JSON.stringify({ error: stageOutcome.error }),
                        });
                    }
                    continue;
                }
                write(
                    `data: ${JSON.stringify({
                        type: "doc_commented_start",
                        filename: docInfo.filename,
                    })}\n\n`,
                );
                const reuseVersion = turnEditState?.get(indexed.document_id);
                const result = await runAddComments({
                    documentId: indexed.document_id,
                    userId,
                    comments,
                    db,
                    reuseVersion,
                });

                if (result.ok) {
                    turnEditState?.set(indexed.document_id, {
                        versionId: result.version_id,
                        versionNumber: result.version_number,
                        storagePath: result.storage_path,
                    });
                    if (docIndex[docId]) {
                        docIndex[docId] = {
                            ...docIndex[docId],
                            version_id: result.version_id,
                            version_number: result.version_number,
                        };
                    }
                    const currentDocStore = docStore.get(docId);
                    if (currentDocStore) {
                        docStore.set(docId, {
                            ...currentDocStore,
                            storage_path: result.storage_path,
                        });
                    }
                    const payload: DocCommentedResult = {
                        filename: docInfo.filename,
                        document_id: indexed.document_id,
                        version_id: result.version_id,
                        version_number: result.version_number,
                        download_url: result.download_url,
                        annotations: result.annotations,
                    };
                    docsCommented.push(payload);
                    write(
                        `data: ${JSON.stringify({
                            type: "doc_commented",
                            ...payload,
                        })}\n\n`,
                    );
                    toolResults.push({
                        role: "tool",
                        tool_call_id: tc.id,
                        content: JSON.stringify({
                            ok: true,
                            doc_id: docId,
                            document_id: indexed.document_id,
                            version_id: result.version_id,
                            version_number: result.version_number,
                            applied: result.annotations.length,
                            errors: result.errors,
                        }),
                    });
                } else {
                    write(
                        `data: ${JSON.stringify({
                            type: "doc_commented",
                            filename: docInfo.filename,
                            document_id: indexed.document_id,
                            version_id: "",
                            download_url: "",
                            annotations: [],
                            error: result.error,
                        })}\n\n`,
                    );
                    toolResults.push({
                        role: "tool",
                        tool_call_id: tc.id,
                        content: JSON.stringify({
                            ok: false,
                            error: result.error,
                        }),
                    });
                }
            }
        } else if (tc.function.name === "replicate_document" && docIndex) {
            const rawDocId = args.doc_id as string;
            const requestedFilename =
                typeof args.new_filename === "string" &&
                args.new_filename.trim()
                    ? args.new_filename.trim()
                    : null;
            const requestedCount = normalizeReplicateCount(args.count);
            const sourceLabel =
                resolveDocLabel(rawDocId, docStore, docIndex) ?? rawDocId;
            const sourceInfo = docStore.get(sourceLabel);
            const sourceIndexed = docIndex[sourceLabel];
            const sourceFilename = sourceInfo?.filename ?? rawDocId;

            write(
                `data: ${JSON.stringify({
                    type: "doc_replicate_start",
                    filename: sourceFilename,
                    count: requestedCount,
                })}\n\n`,
            );

            const fail = (error: string) => {
                write(
                    `data: ${JSON.stringify({
                        type: "doc_replicated",
                        filename: sourceFilename,
                        count: requestedCount,
                        copies: [],
                        error,
                    })}\n\n`,
                );
                toolResults.push({
                    role: "tool",
                    tool_call_id: tc.id,
                    content: JSON.stringify({ ok: false, error }),
                });
            };

            if (!sourceInfo || !sourceIndexed) {
                fail(`Document '${rawDocId}' not found in this project.`);
            } else if (!projectId) {
                fail("replicate_document is only available in project chats.");
            } else {
                // Normalizacja PRZED bramka (ADR-0137, audyt B-04): karta i
                // sciezka inline wykonuja replicateDocumentCopies na TYCH SAMYCH
                // argumentach.
                const replicateInput: ReplicateInput = {
                    sourceDocumentId: sourceIndexed.document_id,
                    sourceFilename: sourceInfo.filename,
                    sourceFileType: sourceInfo.file_type,
                    sourceStoragePath: sourceInfo.storage_path,
                    requestedFilename,
                    requestedCount,
                    projectId,
                };
                const repStage = await stageInTurn({
                    toolName: "replicate_document",
                    userId,
                    db,
                    chatId: turnChatId,
                    documentId: sourceIndexed.document_id,
                    toolPayload: {
                        ...replicateInputToPayload(replicateInput),
                        // Do wyswietlenia na karcie (inbox) - nazwa zrodla.
                        filename: sourceInfo.filename,
                    },
                });
                if (repStage.mode === "staged") {
                    write(
                        `data: ${JSON.stringify({
                            type: "doc_replicated",
                            filename: sourceFilename,
                            count: 0,
                            copies: [],
                            staged: true,
                            approval_id: repStage.approvalId,
                        })}\n\n`,
                    );
                    toolResults.push({
                        role: "tool",
                        tool_call_id: tc.id,
                        content: stagedToolResultContent(
                            "replicate_document",
                            repStage.approvalId,
                        ),
                    });
                } else if (repStage.mode === "error") {
                    fail(repStage.error);
                } else {
                    try {
                        const rep = await replicateDocumentCopies(
                            replicateInput,
                            userId,
                            db,
                        );
                        if (!rep.ok) {
                            fail(rep.error);
                        } else {
                            // Register every copy under a fresh doc-N slug so
                            // the model can edit/read any of them in the same turn.
                            const existingLabels = new Set(Object.keys(docIndex));
                            let nextLabelIdx = 0;
                            const copies: {
                                new_filename: string;
                                document_id: string;
                                version_id: string;
                            }[] = [];
                            const toolPayloadCopies: {
                                doc_id: string;
                                document_id: string;
                                version_id: string;
                                filename: string;
                                download_url: string;
                            }[] = [];
                            for (const c of rep.copies) {
                                while (existingLabels.has(`doc-${nextLabelIdx}`))
                                    nextLabelIdx++;
                                const slug = `doc-${nextLabelIdx}`;
                                existingLabels.add(slug);
                                docIndex[slug] = {
                                    document_id: c.document_id,
                                    filename: c.filename,
                                };
                                docStore.set(slug, {
                                    storage_path: c.storage_path,
                                    file_type: sourceInfo.file_type,
                                    filename: c.filename,
                                });
                                copies.push({
                                    new_filename: c.filename,
                                    document_id: c.document_id,
                                    version_id: c.version_id,
                                });
                                toolPayloadCopies.push({
                                    doc_id: slug,
                                    document_id: c.document_id,
                                    version_id: c.version_id,
                                    filename: c.filename,
                                    download_url: buildDownloadUrl(
                                        c.storage_path,
                                        c.filename,
                                    ),
                                });
                            }

                            write(
                                `data: ${JSON.stringify({
                                    type: "doc_replicated",
                                    filename: sourceFilename,
                                    count: copies.length,
                                    copies,
                                })}\n\n`,
                            );
                            docsReplicated.push({
                                filename: sourceFilename,
                                count: copies.length,
                                copies,
                            });
                            toolResults.push({
                                role: "tool",
                                tool_call_id: tc.id,
                                content: JSON.stringify({
                                    ok: true,
                                    count: copies.length,
                                    copies: toolPayloadCopies,
                                }),
                            });
                        }
                    } catch (e) {
                        fail(`replicate_document failed (${bladNarzedziaDlaModelu("replicate_document", e).error_class})`);
                    }
                }
            }
        } else if (tc.function.name === "generate_docx") {
            const title = args.title as string;
            const landscape = !!args.landscape;
            const kancelaria = !!args.kancelaria;
            console.log(
                // R-CC-06: tytul pisma to czesto nazwisko klienta - logujemy dlugosc.
                `[generate_docx] titleLength=${typeof title === "string" ? title.length : 0} landscape=${landscape} kancelaria=${kancelaria}`,
            );
            const previewFilename = `${
                title
                    .replace(/[^a-zA-Z0-9 _-]/g, "")
                    .trim()
                    .slice(0, 64) || "document"
            }.docx`;
            // ADR-0137: bramka human-in-the-loop przed wygenerowaniem dokumentu.
            const genStage = await stageInTurn({
                toolName: "generate_docx",
                userId,
                db,
                chatId: turnChatId,
                documentId: null,
                toolPayload: {
                    title,
                    sections: args.sections,
                    landscape,
                    kancelaria,
                    projectId: projectId ?? null,
                    filename: previewFilename,
                },
            });
            if (genStage.mode !== "proceed") {
                if (genStage.mode === "staged") {
                    write(
                        `data: ${JSON.stringify({
                            type: "doc_created",
                            filename: previewFilename,
                            download_url: "",
                            staged: true,
                            approval_id: genStage.approvalId,
                        })}\n\n`,
                    );
                    toolResults.push({
                        role: "tool",
                        tool_call_id: tc.id,
                        content: stagedToolResultContent(
                            "generate_docx",
                            genStage.approvalId,
                        ),
                    });
                } else {
                    write(
                        `data: ${JSON.stringify({
                            type: "doc_created",
                            filename: previewFilename,
                            download_url: "",
                            error: genStage.error,
                        })}\n\n`,
                    );
                    toolResults.push({
                        role: "tool",
                        tool_call_id: tc.id,
                        content: JSON.stringify({ error: genStage.error }),
                    });
                }
                continue;
            }
            write(
                `data: ${JSON.stringify({ type: "doc_created_start", filename: previewFilename })}\n\n`,
            );
            const result = await generateDocx(
                title,
                args.sections as unknown[],
                userId,
                db,
                { landscape, kancelaria, projectId: projectId ?? null },
            );
            let newDocLabel: string | null = null;
            if ("filename" in result && "download_url" in result) {
                const dlFilename = result.filename as string;
                const dlUrl = result.download_url as string;
                const documentId = (result as { document_id?: string })
                    .document_id;
                const versionId = (result as { version_id?: string })
                    .version_id;
                const versionNumber =
                    (result as { version_number?: number }).version_number ??
                    null;
                const storagePath = (result as { storage_path?: string })
                    .storage_path;

                // Register the generated doc in the chat context so
                // edit_document (and read_document / find_in_document)
                // can act on it within the same assistant turn. New label
                // is the next free `doc-N` index. Subsequent turns pick
                // it up via the normal attachment/project doc query.
                if (documentId && storagePath && docIndex) {
                    const existingLabels = new Set(Object.keys(docIndex));
                    let i = 0;
                    while (existingLabels.has(`doc-${i}`)) i++;
                    newDocLabel = `doc-${i}`;
                    docIndex[newDocLabel] = {
                        document_id: documentId,
                        filename: dlFilename,
                    };
                    docStore.set(newDocLabel, {
                        storage_path: storagePath,
                        file_type: "docx",
                        filename: dlFilename,
                    });
                }

                write(
                    `data: ${JSON.stringify({
                        type: "doc_created",
                        filename: dlFilename,
                        download_url: dlUrl,
                        document_id: documentId,
                        version_id: versionId,
                        version_number: versionNumber,
                    })}\n\n`,
                );
                docsCreated.push({
                    filename: dlFilename,
                    download_url: dlUrl,
                    document_id: documentId,
                    version_id: versionId,
                    version_number: versionNumber,
                });
            } else {
                write(
                    `data: ${JSON.stringify({ type: "doc_created", filename: previewFilename, download_url: "" })}\n\n`,
                );
            }
            // Surface the chat-local doc label in the tool result so the
            // model can pass it as `doc_id` to edit_document / read_document
            // / find_in_document in the same turn. Without this the model
            // only sees the DB UUID, which isn't valid as a doc_id anchor.
            const { download_url, storage_path, ...safeToolResult } =
                result as Record<string, unknown>;
            const toolResultPayload = newDocLabel
                ? {
                      ...safeToolResult,
                      doc_id: newDocLabel,
                      next_required_action: `Before writing your final response, call read_document with doc_id "${newDocLabel}". Describe and cite the generated document using doc_id "${newDocLabel}", not the source/template document.`,
                  }
                : safeToolResult;
            toolResults.push({
                role: "tool",
                tool_call_id: tc.id,
                content: JSON.stringify(toolResultPayload),
            });
        }
    }

    return {
        toolResults,
        docsRead,
        docsFound,
        docsCreated,
        docsReplicated,
        workflowsApplied,
        docsEdited,
        docsCommented,
        memoryWrites,
        mutationsStaged,
    };
}

// ---------------------------------------------------------------------------
// LLM streaming loop
// ---------------------------------------------------------------------------

