// Zawieszony silnik OCR nie moze trzymac wgrywania bez konca (DON'T #7).
// Skan PDF idzie do OCR strona po stronie W TRAKCIE zadania wgrywania
// (documentIngest.ts, ADR-0019), wiec silnik, ktory sie nie konczy, zostawial
// mecenasa z wiecznym wgrywaniem i bez zadnego komunikatu. Atrapa silnika to
// proces Node, ktory nigdy sie nie konczy i zapisuje swoj PID - test sprawdza
// i blad z przyczyna, i to, ze proces naprawde zniknal.
import { describe, it, expect, afterEach, beforeAll, afterAll } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import { ocrTimeoutMs, runOcr, DEFAULT_OCR_TIMEOUT_MS } from "./ocrRunner";

const ENV_CMD = process.env.PATRON_OCR_CMD;
const ENV_TIMEOUT = process.env.PATRON_OCR_TIMEOUT_MS;
let dir = "";
let sleeper = "";
let pidFile = "";

beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "patron-ocr-timeout-"));
    sleeper = path.join(dir, "zawieszony-silnik.cjs");
    pidFile = path.join(dir, "pid.txt");
    fs.writeFileSync(
        sleeper,
        [
            "require('fs').writeFileSync(process.env.PATRON_TEST_PID_FILE, String(process.pid));",
            "setInterval(() => {}, 1000);",
        ].join("\n"),
    );
});

afterAll(() => {
    fs.rmSync(dir, { recursive: true, force: true });
});

afterEach(() => {
    if (ENV_CMD === undefined) delete process.env.PATRON_OCR_CMD;
    else process.env.PATRON_OCR_CMD = ENV_CMD;
    if (ENV_TIMEOUT === undefined) delete process.env.PATRON_OCR_TIMEOUT_MS;
    else process.env.PATRON_OCR_TIMEOUT_MS = ENV_TIMEOUT;
    delete process.env.PATRON_TEST_PID_FILE;
});

function zyje(pid: number): boolean {
    try {
        process.kill(pid, 0);
        return true;
    } catch {
        return false;
    }
}

describe("runOcr - limit czasu silnika", () => {
    it("zawieszony silnik: glosny blad z przyczyna i zabity proces", async () => {
        process.env.PATRON_OCR_CMD = `"${process.execPath}" "${sleeper}" {input}`;
        process.env.PATRON_OCR_TIMEOUT_MS = "800";
        process.env.PATRON_TEST_PID_FILE = pidFile;

        const t0 = Date.now();
        await expect(runOcr(Buffer.from("obraz"), "image", "strona-1.png")).rejects.toThrow(
            /limit czasu/,
        );
        expect(Date.now() - t0).toBeLessThan(5_000);

        const pid = Number(fs.readFileSync(pidFile, "utf8"));
        expect(pid).toBeGreaterThan(0);
        const koniec = Date.now() + 3_000;
        while (zyje(pid) && Date.now() < koniec) await new Promise((r) => setTimeout(r, 50));
        expect(zyje(pid)).toBe(false);
    }, 10_000);

    it("silnik w limicie: wynik jak dotad", async () => {
        const szybki = path.join(dir, "szybki-silnik.cjs");
        fs.writeFileSync(szybki, "process.stdout.write('ROZPOZNANY TEKST');");
        process.env.PATRON_OCR_CMD = `"${process.execPath}" "${szybki}" {input}`;
        process.env.PATRON_OCR_TIMEOUT_MS = "10000";
        await expect(runOcr(Buffer.from("obraz"), "image", "strona-1.png")).resolves.toBe(
            "ROZPOZNANY TEKST",
        );
    });

    it("limit z env, a wartosc zla albo brak = domyslny", () => {
        process.env.PATRON_OCR_TIMEOUT_MS = "1234";
        expect(ocrTimeoutMs()).toBe(1234);
        for (const zla of ["", "0", "-5", "abc", "1.5"]) {
            process.env.PATRON_OCR_TIMEOUT_MS = zla;
            expect(ocrTimeoutMs()).toBe(DEFAULT_OCR_TIMEOUT_MS);
        }
        delete process.env.PATRON_OCR_TIMEOUT_MS;
        expect(ocrTimeoutMs()).toBe(DEFAULT_OCR_TIMEOUT_MS);
    });
});
