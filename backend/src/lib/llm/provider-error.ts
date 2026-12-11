// Blad HTTP dostawcy LLM -> komunikat, ktory wolno pokazac w czacie sprawy.
//
// Do 2026-10-10 openai.ts i openrouter.ts wkladaly do `err.message` SUROWE cialo
// odpowiedzi dostawcy, a stream-error.ts oddawal z niego 240 znakow do UI. Cialo
// bledu nie jest nasze: OpenAI przy 401 podaje zamaskowany fragment klucza, a
// OpenRouter przy moderacji dokleja `error.metadata` (powody, nazwa dostawcy,
// fragment zgloszonego wejscia). Normalizujemy raz, na granicy, ktora zna format:
// bierzemy wylacznie `error.message` (albo `error` jako napis), nigdy `metadata`
// ani reszty ciala, maskujemy wzorce kluczy i tniemy. Cialo nie-JSON (strona HTML
// z proxy) nie niesie nic, czego mecenas potrzebuje - zostaje sam status.
//
// Realny powod (brak klucza, nieznany model, 401, limit) zostaje widoczny: to byl
// cel zmiany z 2026-10-06 i nie wolno go zgubic.

export const PROVIDER_ERROR_DETAIL_MAX = 160;

// sk-..., sk-proj-..., sk-or-v1-..., sk-ant-... (takze z gwiazdkami maskowania
// dostawcy) oraz klucze Google AIza... Granica dlugosci odcina zwykle slowa.
const WZORZEC_KLUCZA = /\b(?:sk-[A-Za-z0-9_*-]{6,}|AIza[0-9A-Za-z_-]{10,})/g;

export function redactProviderKeys(text: string): string {
    return text.replace(WZORZEC_KLUCZA, "[klucz ukryty]");
}

function bezpiecznySzczegol(body: string): string {
    let parsed: unknown;
    try {
        parsed = JSON.parse(body);
    } catch {
        return "";
    }
    const error = (parsed as { error?: unknown } | null)?.error;
    const message =
        typeof error === "string"
            ? error
            : typeof (error as { message?: unknown } | null)?.message === "string"
              ? (error as { message: string }).message
              : "";
    return redactProviderKeys(message).replace(/\s+/g, " ").trim().slice(0, PROVIDER_ERROR_DETAIL_MAX);
}

/** Komunikat bledu HTTP dostawcy bez surowego ciala odpowiedzi. */
export function providerErrorMessage(provider: string, status: number, statusText: string, body: string): string {
    const detail = bezpiecznySzczegol(body) || statusText.trim();
    return `${provider} request failed (${status})${detail ? `: ${detail}` : ""}`;
}
