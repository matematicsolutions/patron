# ADR-0155 - Wersje raportuje aplikacja, nie wpis w rejestrze Windows

- **Status:** Przyjety; wdrozony czesciowo w 1.5.0 (2026-12-11) - patrz "Stan wdrozenia" na koncu
- **Data:** 2026-09-09
- **Galaz:** `claude/compassionate-haibt-0ecfd4` (2026-09-09, nie scalona); przeniesione recznie do `release/1.5.0`
- **Zrodlo:** pomiar na maszynie Operatora 2026-09-09, przy okazji innej pracy
- **Mapuje na:** ADR-0091 (pakowanie instalatora desktop), ADR-0100 (bundling zasobow),
  ADR-0132/0139 (jeden jezyk per instalacja, profile jurysdykcji),
  ADR-0066 (pakiet dowodowy deliverable - pole `model_versions.patron` zarezerwowane tam),
  ADR-0152 (wpiecie pakietu dowodowego), Konstytucja Art. 3 (audytowalnosc)

## Kontekst

### Pomiar

Na maszynie Operatora, 2026-09-09:

| Co | Wartosc | Data zapisu |
|---|---|---|
| `...\Programs\PATRON\PATRON.exe` (ProductVersion) | 1.3.0.0 | 2026-08-24 15:49:08 |
| `...\Programs\PATRON\Uninstall PATRON.exe` (FileVersion) | 1.3.0 | 2026-08-24 15:49:18 |
| `resources\backend\package.json` | 1.3.0 | 2026-08-24 |
| `HKCU\...\Uninstall\dbe14abe-...` `DisplayName` | **PATRON 1.2.0** | **2026-08-23 11:43:13** |
| `HKCU\...\Uninstall\dbe14abe-...` `DisplayVersion` | **1.2.0** | j.w. |
| `HKCU\SOFTWARE\dbe14abe-...` (`InstallLocation`) | `...\Programs\PATRON` | **2026-08-23 11:43:13** |

Panel sterowania / Aplikacje i funkcje pokazuje wersje **sprzed dwoch wydan**.

### Dlaczego to nie jest kosmetyka

"Jaka wersje oprogramowania przetwarzajacego dane osobowe mieliscie wdrozona w dniu X" to
pytanie z rejestru czynnosci przetwarzania (RODO art. 30) i pytanie audytowe z
record-keepingu (AI Act art. 12). Kancelaria odpowiadajaca na nie z Panelu sterowania
odpowiada zle. Osobno: administrator kancelarii odinstalowujacy "PATRON 1.2.0" nie wie, ze
usuwa 1.3.0.

### Mechanizm - co ustalono

Sprawdzone w zrodlach `electron-updater` 6.x i szablonach NSIS `app-builder-lib` 26.15.3
zainstalowanych w `desktop/node_modules`:

1. **Aktualizacja NIE omija instalatora.** `NsisUpdater.doInstall` uruchamia pobrany
   `.exe` z `--updated /S [--force-run]` (`out/NsisUpdater.js`). Sciezka differential
   (blockmap) tez konczy sie uruchomieniem instalatora - inaczej podmienia sie tylko bajty
   pliku, ktorego nikt nie uruchamia.
2. **Sekcja instalacyjna przepisuje wpis BEZWARUNKOWO.** `templates/nsis/installSection.nsh`
   wola `installApplicationFiles`, a bezposrednio po niej `registryAddInstallInfo`
   (`include/installer.nsh:103`), ktore pisze `DisplayName`, `DisplayVersion`,
   `UninstallString`, `EstimatedSize`. **Nie ma tam bramki `${isUpdated}`.**
3. **To NIE jest bledna konfiguracja `nsis` w `desktop/package.json`.** Sprawdzono
   trzy tropy z briefu:
   - `differentialPackage` - dotyczy pakowania web-installera (`APP_PACKAGE_URL`),
     u nas nieuzywanego; nie ma wplywu na krok rejestrowy;
   - `artifactName` - `build-locale.cjs` zmienia nazwe artefaktu PO buildzie i patchuje
     `latest[-xx].yml`; sciezka dziala (poprawiona 2026-08-17), z rejestrem nie ma zwiazku;
   - `guid` - nieustawiony, wiec electron-builder liczy `UUIDv5(appId)`. Policzone:
     `UUIDv5("co.matematicsolutions.patron", 50e065bc-...)` = `dbe14abe-fe96-5b2e-bb1a-57c198576533`,
     **dokladnie ten klucz, ktory jest w rejestrze**. Klucz jest wiec STABILNY miedzy
     wydaniami - nie ma osieroconych wpisow ani duplikatow (potwierdzone: w HKCU i HKLM jest
     dokladnie jeden wpis PATRON).

Czego **nie** udalo sie ustalic z artefaktow: co przerwalo instalacje 24.08 miedzy
`installApplicationFiles` (pliki + deinstalator 1.3.0 zapisane) a `registryAddInstallInfo`
(rejestr nietkniety od 23.08). Obie makra sasiaduja w tej samej sekcji. Nie ma logu
instalatora ani logu `electron-updater`, z ktorego dalo by sie to odczytac. **Nie zgaduje** -
i to jest wlasnie argument za decyzja ponizej: skoro krok rejestrowy potrafi nie wykonac sie
w sposob, ktorego po fakcie nie da sie zdiagnozowac, to nie jest to zrodlo, na ktorym
kancelaria ma opierac odpowiedz dla regulatora.

### Czy dotyczy wszystkich dziewieciu edycji

Tak, i mocniej niz sama wersja. Wszystkie dziewiec edycji (`pl en it de es fr pt gb us`)
dzieli:

- **ten sam `appId`** (`co.matematicsolutions.patron`) -> ten sam GUID -> **jeden wpis
  deinstalacji i jeden katalog instalacji dla calej rodziny**,
- **ten sam `productName`** (`PATRON`) -> `DisplayName` domyslnie `"${productName} ${version}"`,
  czyli **"PATRON 1.3.0" niezaleznie od edycji**.

Panel sterowania nie umie wiec powiedziec, ktora edycja jest zainstalowana - a edycje roznia
sie zestawem konektorow MCP i profilem jurysdykcyjnym promptow (ADR-0139). Dla rejestru
czynnosci przetwarzania to jest istotna roznica. Kanaly auto-update sa natomiast rozdzielone
poprawnie: `UPDATE_CHANNEL_SUFFIX` w `main.js` pokrywa wszystkie dziewiec edycji i zgadza sie
z `LOCALES` w `build-locale.cjs` (sprawdzone mechanicznie, patrz bramka nizej). Komentarz w
`main.js` twierdzacy, ze "pt (BR) brakuje tak samo jak w release-all.cjs", byl nieaktualny -
poprawiony.

## Decyzja

1. **Zrodlem prawdy o wersji jest `desktop/package.json`.** Ta sama liczba trafia w
   `ProductVersion` pliku `.exe`, w define `VERSION` instalatora NSIS i w `app.getVersion()`.
2. **Wersje raportuje APLIKACJA, w miejscu, ktore i tak jest wiarygodne** - nie rejestr:
   - powloka podaje ja backendowi jako `PATRON_APP_VERSION` (`desktop/main.js`,
     `backendLocalEnv`), tym samym seamem, ktorym podaje `PATRON_LOCALE`;
   - `backend/src/lib/app-version.ts` czyta zmienna, a w trybie serwerowym (docker, bez
     Electrona) spada na `package.json` backendu; wartosc niepodobna do semvera jest
     odrzucana - do dowodu audytowego lepszy jest `null` niz liczba nie do obrony;
   - `GET /api/status` (panel "Stan systemu") niesie `app: { version, source, locale }`;
     `source` mowi wprost, skad wersja pochodzi, bo audytor ma prawo to wiedziec;
   - **pakiet dowodowy deliverable** (`GET /api/audit/bundle/:messageId`) wypelnia
     zarezerwowane w ADR-0066 pole `model_versions.patron`. Przez cztery wydania jechalo puste:
     pakiet mowil, JAKIM MODELEM powstal deliverable, ale nie mowil, JAKA WERSJA Patrona.
3. **Wpis w rejestrze przestaje niesc wersje w nazwie.** `nsis.uninstallDisplayName` =
   `${productName}` zamiast domyslnego `${productName} ${version}`. Dotad dwa pola
   (`DisplayName` i `DisplayVersion`) niosly te sama wersje i klamaly razem. Zostaje jedno
   pole wersji, best-effort; zrodlem prawdy jest aplikacja.
4. **Wpis w rejestrze zaczyna niesc EDYCJE.** `build-locale.cjs` podaje
   `--config.nsis.uninstallDisplayName=PATRON (IT)` itd. (PL zostaje samym `PATRON`).
   Administrator widzi, ktora edycje odinstalowuje. Dodane tez `author` w
   `desktop/package.json` -> `Publisher` w Panelu sterowania, ktorego dotad nie bylo.
5. **Bramka** (`desktop/scripts/version-gate.cjs` + `version-gate.test.cjs`): czerwienieje,
   gdy wersja raportowana przez aplikacje rozjedzie sie ze zrodlem prawdy. Sprawdza lancuch
   `desktop/package.json -> backend/package.json -> frontend/package.json ->
   resources/backend/package.json (w paczce)` oraz parytet tabel edycji (kanal auto-update w
   `main.js` vs suffix artefaktu w `build-locale.cjs`). **Rejestru Windows nie czyta** - ani
   tu, ani w CI: rejestr jest skutkiem, nie zrodlem, a test zalezny od stanu jednej maszyny
   nie jest deterministyczny. Wpieta w `prepare:resources`, `build`, `build:dir`,
   `build-locale.cjs` (przed buildem) i `e2e-smoke.cjs` (na artefakcie). Test bramki na
   siedmiu znanych-zlych - bramka, ktorej nie widzialem na czerwono, nie jest bramka.
   Osobno `backend/src/lib/app-version.test.ts` porownuje to, co raportuje aplikacja, wprost
   z `desktop/package.json`.

## Konsekwencje

- Kancelaria odpowiada na pytanie o wersje z panelu "Stan systemu" albo z pakietu dowodowego,
  nie z Panelu sterowania. Pakiet dowodowy niesie ja od teraz w kazdym wyniesionym
  deliverable - dowod jest zwiazany z konkretnym dokumentem, a nie ze stanem maszyny w dniu
  pytania.
- Wpis w rejestrze pozostaje best-effort i moze byc nieaktualny. To jest **swiadome**: nie
  kontrolujemy go w czasie dzialania (pisze go raz skrypt NSIS, edytuje dowolny administrator,
  GPO albo czyszczarka). Zmiana z pkt. 3-4 sprawia, ze przestaje klamac na dwa glosy i mowi
  przynajmniej, ktora edycje trzyma.
- Zmiana `uninstallDisplayName` obowiazuje od NASTEPNEJ instalacji. Istniejace wpisy
  ("PATRON 1.2.0" u Operatora) zostana przepisane przy najblizszym uruchomieniu instalatora -
  nie ruszamy ich zadnym skryptem naprawczym (patrz alternatywy).
- `StatusParts` w `routes/health.ts` ma nowe **wymagane** pole `app` - kazdy przyszly caller
  musi je podac swiadomie, zamiast po cichu pomijac wersje.
- Panel "Stan systemu" nie ma dzis konsumenta we frontendzie (`/api/status` jest wystawiony,
  ekranu nie ma). Wersja jest w payloadzie i w pakiecie dowodowym; **ekran admina zostaje do
  zbudowania osobno** - nie udajemy, ze go dostarczono.

## Alternatywy odrzucone

- **Skrypt naprawiajacy wpis w rejestrze przy starcie aplikacji.** Odrzucone: aplikacja
  pisalaby do rejestru poza instalatorem, przy kazdym starcie, po to zeby naprawic pole,
  ktorego i tak nie kontroluje. Leczy objaw, zostawia zaleznosc od zrodla spoza naszej
  kontroli - i dorzuca zapis do systemu, ktorego kancelaria nam nie zlecila.
- **Przypiecie `nsis.guid` na sztywno** (`dbe14abe-...`). Kuszace: zamrozilo by klucz
  deinstalacji, wiec przyszla zmiana `appId` nie osierocilaby istniejacych instalacji.
  Odrzucone na teraz: wartosc jest wyliczalna i stabilna, a wpisana recznie staje sie magiczna
  stala, ktorej pomylka daje dokladnie te awarie, ktorej ma zapobiegac. Do rozwazenia razem ze
  zmiana `appId`, jesli taka kiedys wejdzie.
- **Osobny `appId` (i GUID) per edycja**, zeby dziewiec edycji dalo sie zainstalowac obok
  siebie i miec osobne wpisy. Odrzucone: zmiana lamiaca dla wszystkich istniejacych instalacji
  (osierocony wpis + drugi katalog), a jeden komputer w kancelarii i tak ma jedna edycje
  (ADR-0132: jeden jezyk per instalacja). Oznaczenie edycji w `DisplayName` daje audytowi to,
  czego potrzebuje, bez lamania.
- **`artifactName` w konfiguracji zamiast rename po buildzie.** Usunelo by taniec
  rename + patch `latest.yml` w `build-locale.cjs`. Odrzucone w tej zmianie: to refaktor
  dzialajacej i zmierzonej sciezki wydania (poprawionej 2026-08-17), a z wersja w rejestrze
  nie ma zwiazku. Osobna decyzja, jesli kiedys.
- **Stempel wersji w osobnym pliku `patron-build.json`** (wzorem `patron-locale.json`).
  Odrzucone jako zbedne ogniwo: `app.getVersion()` czyta `package.json` z asara, czyli te sama
  liczbe, ktora electron-builder wpisal w `.exe` i w instalator. Kazdy dodatkowy plik to
  kolejne miejsce do rozjechania sie.

## Stan wdrozenia (1.5.0, 2026-12-11)

Galaz z 2026-09-09 nie zostala scalona przed 1.4.0 i rozjechala sie z linia wydania
(konflikty w `health.ts`, `audit.ts`, `build-locale.cjs`, `package.json`). Do 1.5.0
przeniesiono recznie to, co odpowiada na pytanie audytowe, a pominieto to, co zmienia
proces budowania dziewieciu instalatorow tuz przed wydaniem.

**Wdrozone w 1.5.0:**

- pkt 1-2: `PATRON_APP_VERSION` z powloki (`desktop/main.js`), `backend/src/lib/app-version.ts`,
  pole `app: { version, source, locale }` w `GET /api/status`, `model_versions.patron` w pakiecie
  dowodowym (`GET /api/audit/bundle/:messageId`);
- pkt 3: `nsis.uninstallDisplayName` = `${productName}` oraz `author` (Publisher) w `desktop/package.json`;
- pkt 5 w wersji ograniczonej: `backend/src/lib/app-version.test.ts` porownuje wersje raportowana
  przez aplikacje oraz `backend/package.json` i `frontend/package.json` z `desktop/package.json`.
  Przed ta zmiana backend i frontend niosly `1.3.0` przy desktopie `1.5.0` - test byl czerwony
  na obu, zanim podniesiono wersje.

**Niewdrozone (osobna decyzja, po 1.5.0):**

- pkt 4: edycja w nazwie wpisu deinstalacji (`build-locale.cjs`) - wymaga zmiany cytowania
  argumentow w skrypcie budowania wszystkich edycji;
- pkt 5 w pelnej postaci: `desktop/scripts/version-gate.cjs` wpiety w `prepare:resources`,
  `build`, `build:dir`, `build-locale.cjs` i `e2e-smoke.cjs`, w tym parytet kanalu
  auto-update w `main.js` z suffixem artefaktu. Do czasu wdrozenia parytet kanalow sprawdza
  recznie skrypt sum kontrolnych wydania (9 kanalow `latest*.yml` vs 9 instalatorow).

Ekran "Stan systemu" we frontendzie nadal nie istnieje: wersja jest w payloadzie
`/api/status` i w pakiecie dowodowym.
