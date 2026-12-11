// Blad dostawcy LLM nie niesie do czatu sprawy surowego ciala odpowiedzi (2026-10-10).
// Ciala ponizej sa SYNTETYCZNE, w ksztalcie publicznie udokumentowanych odpowiedzi
// bledow OpenAI i OpenRouter; zaden klucz ani tekst nie pochodzi z prawdziwej sprawy.
import { afterEach, describe, expect, it, vi } from "vitest";
import { streamErrorReason } from "../chat/stream-error";
import { completeOpenAIText } from "./openai";
import { completeOpenRouterText } from "./openrouter";
import { PROVIDER_ERROR_DETAIL_MAX, providerErrorMessage, redactProviderKeys } from "./provider-error";

const OPENAI_401 = JSON.stringify({
    error: {
        message: "Incorrect API key provided: sk-proj-********************AbCd. You can find your API key at https://platform.openai.com/account/api-keys.",
        type: "invalid_request_error",
        param: null,
        code: "invalid_api_key",
    },
});

const SYNTETYCZNE_WEJSCIE = "Jan Kowalski wnosi o zasadzenie od Anny Nowak";
const OPENROUTER_MODERACJA = JSON.stringify({
    error: {
        code: 403,
        message: "anthropic/claude requires moderation on Example. Your input was flagged for \"harassment\". No credits were charged.",
        metadata: { reasons: ["harassment"], flagged_input: SYNTETYCZNE_WEJSCIE, provider_name: "Example", model_slug: "anthropic/claude" },
    },
});

const PROXY_HTML = "<html><body><h1>502 Bad Gateway</h1><p>upstream: 10.0.0.7:8443 /srv/app</p></body></html>";

describe("providerErrorMessage", () => {
    it("zostawia realny powod (to byl cel zmiany z 2026-10-06), ale bez klucza", () => {
        const m = providerErrorMessage("OpenAI", 401, "Unauthorized", OPENAI_401);
        expect(m).toContain("OpenAI request failed (401)");
        expect(m).toContain("Incorrect API key provided");
        expect(m).toContain("[klucz ukryty]");
        expect(m).not.toMatch(/sk-proj-/);
        expect(m).not.toContain("AbCd");
    });

    it("nigdy nie niesie error.metadata - przy moderacji tam lezy zgloszone wejscie", () => {
        const m = providerErrorMessage("OpenRouter", 403, "Forbidden", OPENROUTER_MODERACJA);
        expect(m).toContain("flagged");
        expect(m).not.toContain(SYNTETYCZNE_WEJSCIE);
        expect(m).not.toContain("Jan Kowalski");
        expect(m).not.toContain("flagged_input");
        expect(m).not.toContain("provider_name");
    });

    it("cialo nie-JSON (strona proxy) nie trafia do komunikatu - zostaje status", () => {
        expect(providerErrorMessage("OpenRouter", 502, "Bad Gateway", PROXY_HTML)).toBe(
            "OpenRouter request failed (502): Bad Gateway",
        );
    });

    it("error jako napis, puste cialo i pusty statusText", () => {
        expect(providerErrorMessage("OpenRouter", 400, "", JSON.stringify({ error: "No endpoints found for x/y" }))).toBe(
            "OpenRouter request failed (400): No endpoints found for x/y",
        );
        expect(providerErrorMessage("OpenAI", 500, "Internal Server Error", "")).toBe(
            "OpenAI request failed (500): Internal Server Error",
        );
        expect(providerErrorMessage("OpenAI", 500, "", "")).toBe("OpenAI request failed (500)");
    });

    it("tnie szczegol do granicy", () => {
        const dlugi = JSON.stringify({ error: { message: "x".repeat(5000) } });
        const m = providerErrorMessage("OpenAI", 400, "Bad Request", dlugi);
        expect(m.length).toBe("OpenAI request failed (400): ".length + PROVIDER_ERROR_DETAIL_MAX);
    });
});

describe("redactProviderKeys", () => {
    it("maskuje klucze OpenAI, OpenRouter, Anthropic i Google, nie rusza zwyklych slow", () => {
        const s = "a sk-or-v1-abcdef123456 b sk-ant-api03-XYZ123456 c AIzaSyA1234567890abcdef d skrypt sk-ok";
        const r = redactProviderKeys(s);
        expect(r).not.toMatch(/sk-or-v1-abcdef|sk-ant-api03|AIzaSy/);
        expect(r.match(/\[klucz ukryty\]/g)).toHaveLength(3);
        expect(r).toContain("skrypt sk-ok");
    });

    it("druga linia obrony: streamErrorReason maskuje klucz z dowolnego bledu SDK", () => {
        const r = streamErrorReason(new Error("API key not valid: AIzaSyA1234567890abcdef"));
        expect(r).toContain("[klucz ukryty]");
        expect(r).not.toContain("AIzaSy");
    });
});

describe("adaptery dostawcow przez prawdziwa sciezke fetch", () => {
    afterEach(() => vi.unstubAllGlobals());

    const zwroc = (status: number, statusText: string, body: string) =>
        vi.stubGlobal("fetch", vi.fn(async () => new Response(body, { status, statusText })));

    it("OpenRouter: blad moderacji nie wynosi metadata do komunikatu i zachowuje status", async () => {
        zwroc(403, "Forbidden", OPENROUTER_MODERACJA);
        const err = await completeOpenRouterText({
            model: "openrouter/anthropic/claude",
            user: "test",
            apiKeys: { openrouter: "sk-or-v1-testtesttest" },
        }).catch((e: unknown) => e);
        expect(err).toBeInstanceOf(Error);
        expect((err as Error).message).toContain("OpenRouter request failed (403)");
        expect((err as Error).message).not.toContain(SYNTETYCZNE_WEJSCIE);
    });

    it("OpenAI: 401 bez fragmentu klucza, z polem status dla logiki ponowien", async () => {
        zwroc(401, "Unauthorized", OPENAI_401);
        const err = await completeOpenAIText({
            model: "gpt-5",
            user: "test",
            apiKeys: { openai: "sk-proj-testtesttest" },
        }).catch((e: unknown) => e);
        expect(err).toBeInstanceOf(Error);
        expect((err as Error).message).toContain("OpenAI request failed (401)");
        expect((err as Error).message).not.toContain("AbCd");
        expect((err as { status?: number }).status).toBe(401);
    });
});
