import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
    appVersionReport,
    isPlausibleVersion,
    readPackageVersion,
    resolveAppVersion,
} from "./app-version";

describe("resolveAppVersion", () => {
    it("bierze wersje z powloki, gdy powloka ja poda", () => {
        expect(resolveAppVersion({ envVersion: "1.3.0", packageVersion: "1.2.0" })).toEqual({
            version: "1.3.0",
            source: "shell",
        });
    });

    it("spada na package.json w trybie serwerowym (brak Electrona, brak zmiennej)", () => {
        expect(resolveAppVersion({ envVersion: undefined, packageVersion: "1.3.0" })).toEqual({
            version: "1.3.0",
            source: "package",
        });
    });

    it("nie raportuje smiecia z podmienionej zmiennej - woli package.json", () => {
        for (const smiec of ["", "  ", "dev", "latest", "1.3", "v1.3.0", "${VERSION}"]) {
            expect(resolveAppVersion({ envVersion: smiec, packageVersion: "1.3.0" })).toEqual({
                version: "1.3.0",
                source: "package",
            });
        }
    });

    it("gdy nie da sie ustalic niczego, mowi to wprost zamiast zgadywac", () => {
        // Dla dowodu audytowego (AI Act art. 12) null jest uczciwy, a zgadnieta
        // liczba jest falszem, ktorego nikt pozniej nie odrozni od prawdy.
        expect(resolveAppVersion({ envVersion: undefined, packageVersion: null })).toEqual({
            version: null,
            source: "unknown",
        });
    });

    it("przycina biale znaki, ktore zlapal spawn powloki", () => {
        expect(resolveAppVersion({ envVersion: " 1.3.0 " })).toEqual({
            version: "1.3.0",
            source: "shell",
        });
    });

    it("przyjmuje wersje przedwydaniowa i z metadanymi buildu", () => {
        expect(isPlausibleVersion("2.0.0-rc.1")).toBe(true);
        expect(isPlausibleVersion("1.3.0+win.x64")).toBe(true);
        expect(isPlausibleVersion("1.3")).toBe(false);
    });
});

describe("readPackageVersion", () => {
    it("znajduje package.json backendu idac w gore od modulu", () => {
        expect(readPackageVersion()).toBe(
            JSON.parse(
                fs.readFileSync(path.resolve(__dirname, "..", "..", "package.json"), "utf8"),
            ).version,
        );
    });

    it("zwraca null zamiast rzucac, gdy nad katalogiem nie ma package.json", () => {
        expect(readPackageVersion(path.parse(process.cwd()).root)).toBeNull();
    });
});

describe("appVersionReport", () => {
    it("raportuje wersje, ktora zgadza sie ze zrodlem prawdy desktop/package.json", () => {
        // TO JEST BRAMKA (ADR-0155 pkt 4): jesli wersja raportowana przez
        // aplikacje rozjedzie sie z `desktop/package.json` - liczba, ktora
        // electron-builder wpisuje w ProductVersion .exe i w define ${VERSION}
        // instalatora NSIS - ten test czerwienieje. Deterministyczny: czyta
        // dwa pliki repo, nie dotyka rejestru Windows.
        const desktopPkg = path.resolve(__dirname, "..", "..", "..", "desktop", "package.json");
        if (!fs.existsSync(desktopPkg)) {
            // Obraz serwerowy nie wiezie katalogu desktop/ - parytetu nie ma z czym
            // porownac i nie udajemy, ze sprawdzilismy.
            expect(appVersionReport().version).not.toBeNull();
            return;
        }
        const zrodloPrawdy = JSON.parse(fs.readFileSync(desktopPkg, "utf8")).version as string;
        expect(appVersionReport().version).toBe(zrodloPrawdy);
    });
});

describe("parytet wersji paczek (ADR-0155 pkt 5, wersja bez skryptu bramki)", () => {
    // W trybie serwerowym backend raportuje version z WLASNEGO package.json, a
    // frontend z wlasnego - oba maja niesc te sama liczbe co desktop/package.json.
    // Do 1.5.0 backend i frontend staly na 1.3.0 przez dwa wydania.
    const korzen = path.resolve(__dirname, "..", "..", "..");
    const wersja = (rel: string): string | null => {
        const p = path.join(korzen, rel);
        return fs.existsSync(p) ? (JSON.parse(fs.readFileSync(p, "utf8")).version as string) : null;
    };

    it("backend/package.json == desktop/package.json", () => {
        const desktop = wersja("desktop/package.json");
        if (desktop === null) return; // obraz serwerowy bez desktop/ - nie udajemy porownania
        expect(wersja("backend/package.json")).toBe(desktop);
    });

    it("frontend/package.json == desktop/package.json", () => {
        const desktop = wersja("desktop/package.json");
        const frontend = wersja("frontend/package.json");
        if (desktop === null || frontend === null) return;
        expect(frontend).toBe(desktop);
    });
});
