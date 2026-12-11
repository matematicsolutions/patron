// Wersja aplikacji raportowana PRZEZ APLIKACJE (ADR-0155).
//
// Po co osobny modul, skoro Windows ma wpis deinstalacji: bo ten wpis klamie.
// Zmierzone 2026-09-09 na maszynie Operatora: pliki aplikacji z 2026-08-24
// niosly 1.3.0 (PATRON.exe ProductVersion 1.3.0.0, "Uninstall PATRON.exe"
// FileVersion 1.3.0), a HKCU\...\Uninstall\<guid> mial DisplayVersion "1.2.0"
// i date ostatniego zapisu 2026-08-23 - czyli krok rejestrowy instalatora nie
// wykonal sie przy podniesieniu wersji, a nikt tego nie zauwazyl.
//
// Wpis w rejestrze jest POZA nasza kontrola w czasie dzialania (pisze go raz
// skrypt NSIS electron-buildera, edytuje go dowolny administrator, GPO albo
// czyszczarka). Nasz wlasny raport nie jest. A pytanie "jaka wersje
// oprogramowania przetwarzajacego dane osobowe mieliscie wdrozona w dniu X"
// jest pytaniem audytowym (AI Act art. 12) i pytaniem z rejestru czynnosci
// przetwarzania (RODO art. 30) - kancelaria odpowiadajaca na nie z Panelu
// sterowania odpowiada zle.
//
// Zrodlo prawdy: `desktop/package.json` -> ta sama liczba, ktora electron-builder
// wpisuje w ProductVersion pliku .exe i w define ${VERSION} instalatora NSIS.
// Powloka Electrona podaje ja backendowi jako PATRON_APP_VERSION (main.js,
// backendLocalEnv), tak samo jak podaje PATRON_LOCALE. W trybie serwerowym
// (docker, bez Electrona) zmiennej nie ma i zostaje package.json backendu -
// parytet backend/frontend wobec desktop/package.json pilnuje
// `backend/src/lib/app-version.test.ts` (skrypt bramki w buildzie - ADR-0155,
// "Stan wdrozenia" - nie jest wdrozony).
//
// Rdzen czysty (DI), zeby dalo sie go przetestowac bez procesu i bez dysku.

import fs from "node:fs";
import path from "node:path";

/** Skad wzieta jest raportowana wersja - jawnie, bo audytor ma prawo wiedziec. */
export type AppVersionSource = "shell" | "package" | "unknown";

export interface AppVersionReport {
    /** Wersja produktu (semver) albo null, gdy nie da sie jej ustalic. */
    version: string | null;
    source: AppVersionSource;
}

/** Odrzuca smieci (pusty string, "dev", podmieniona zmienna) - do dowodu audytowego
 *  lepiej wpisac null niz liczbe, ktorej nie umiemy obronic. */
export function isPlausibleVersion(v: unknown): v is string {
    return typeof v === "string" && /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(v.trim());
}

/**
 * Rdzen: wybiera wersje ze zmiennej srodowiskowej powloki, a w jej braku z
 * package.json. Czysta - zero IO, zero process.env. Nigdy nie rzuca.
 */
export function resolveAppVersion(args: {
    envVersion?: string | undefined;
    packageVersion?: string | null | undefined;
}): AppVersionReport {
    if (isPlausibleVersion(args.envVersion)) {
        return { version: args.envVersion.trim(), source: "shell" };
    }
    if (isPlausibleVersion(args.packageVersion)) {
        return { version: args.packageVersion.trim(), source: "package" };
    }
    return { version: null, source: "unknown" };
}

/**
 * Wersja z najblizszego package.json nad tym modulem. Dziala tak samo dla
 * `src/lib/` (dev, testy) jak dla `dist/lib/` (paczka desktop: zasoby leza w
 * resources/backend/{dist,package.json}). null przy kazdym problemie.
 */
export function readPackageVersion(startDir: string = __dirname): string | null {
    let dir = startDir;
    for (let i = 0; i < 6; i++) {
        const kandydat = path.join(dir, "package.json");
        try {
            if (fs.existsSync(kandydat)) {
                const parsed = JSON.parse(fs.readFileSync(kandydat, "utf8")) as {
                    version?: unknown;
                };
                return typeof parsed.version === "string" ? parsed.version : null;
            }
        } catch {
            return null;
        }
        const rodzic = path.dirname(dir);
        if (rodzic === dir) break;
        dir = rodzic;
    }
    return null;
}

/** Raport dla runtime (panel stanu, pakiet dowodowy). Nigdy nie rzuca. */
export function appVersionReport(): AppVersionReport {
    return resolveAppVersion({
        envVersion: process.env.PATRON_APP_VERSION,
        packageVersion: readPackageVersion(),
    });
}

/** Skrot tam, gdzie potrzebna jest sama liczba (albo null). */
export function appVersion(): string | null {
    return appVersionReport().version;
}
