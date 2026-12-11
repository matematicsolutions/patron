const { app, BrowserWindow, shell, Menu, safeStorage, ipcMain, dialog, screen } = require('electron');
const { spawn } = require('child_process');
const path = require('path');
const http = require('http');
const fs = require('fs');
const crypto = require('crypto');

const isDev = process.argv.includes('--dev');

// Izolacja profilu dla testow spakowanej aplikacji (weryfikacja 2026-10-06).
// Na Windows Electron bierze userData z FOLDERID_RoamingAppData, NIE ze zmiennej
// APPDATA - przekierowanie env w e2e-smoke niczego nie izolowalo i kazdy przebieg
// pisal (migracje + wpisy audytu) do roboczego profilu maszyny. Sciezka dziala
// tylko w jawnym trybie testu (PATRON_E2E=1) i tylko dla sciezki bezwzglednej;
// musi poprzedzac requestSingleInstanceLock, bo blokada tez zyje w userData.
if (process.env.PATRON_E2E === '1' && process.env.PATRON_USER_DATA_DIR) {
  const katalogTestu = process.env.PATRON_USER_DATA_DIR;
  if (!path.isAbsolute(katalogTestu)) {
    console.error(`[e2e] PATRON_USER_DATA_DIR musi byc sciezka bezwzgledna: ${katalogTestu}`);
    process.exit(2);
  }
  fs.mkdirSync(katalogTestu, { recursive: true });
  app.setPath('userData', katalogTestu);
}

// D2: bez tej blokady kazde kolejne uruchomienie skrotu startowalo PELNA druga
// instancje. Jej backend dostawal EADDRINUSE i umieral, ale okno i tak sie
// otwieralo, bo waitForPort sprawdza tylko "czy KTOKOLWIEK odpowiada na porcie",
// a nie "czy wstal MOJ backend" - druga instancja po cichu sterowala backendem
// pierwszej (zmierzone 2026-08-21: trzy rownolegle instancje, 17 procesow,
// ~2,4 GB RAM, zadna sie nie poskarzyla).
const mamBlokadeInstancji = app.requestSingleInstanceLock();
if (!mamBlokadeInstancji) {
  app.quit();
} else {
  app.on('second-instance', () => {
    // Uzytkownik kliknal skrot jeszcze raz - przywroc istniejace okno zamiast
    // otwierac nowe (typowe pod presja demo).
    if (win) {
      if (win.isMinimized()) win.restore();
      win.focus();
    }
  });
}

// D2b: waitForPort odpowiada na pytanie "czy KTOKOLWIEK slucha na porcie", a nie
// "czy to MOJ backend". Blokada instancji wyzej zapobiega drugiemu PATRONowi, ale
// NIE zapobiega adopcji obcego procesu, ktory juz trzyma 3001 (zapomniany backend
// z repo, inna aplikacja, pozostalosc po awarii). Zmierzone 2026-08-21: okno
// pokazalo projekt, ktorego NIE MA w bazie tej instalacji - czyli UI wyswietlilo
// dane z cudzego backendu. W produkcie objetym tajemnica zawodowa (Konstytucja
// Art. 1) to nie jest marnotrawstwo pamieci, tylko pokazanie nie tych akt.
// Dlatego backend musi sie PRZEDSTAWIC: losowy identyfikator per uruchomienie,
// wstrzykiwany do backendu i sprawdzany w /health przed pokazaniem okna.
const INSTANCE_ID = crypto.randomUUID();

const BACKEND_PORT = 3001;
const FRONTEND_PORT = 3000;

// Korzen zasobow. W trybie spakowanym (instalator NSIS) backend i frontend
// leza w process.resourcesPath (extraResources electron-builder), nie obok
// main.js. W trybie dev/repo - katalog nadrzedny repo.
const RES = () => (app.isPackaged ? process.resourcesPath : path.join(__dirname, '..'));

// Uruchamianie podprocesow przez Node WBUDOWANY w Electron (process.execPath +
// ELECTRON_RUN_AS_NODE=1) - bez wymogu zewnetrznego node/npm na maszynie klienta
// (cel "jeden instalator", ADR-0091). W trybie dev zostaje zewnetrzny toolchain
// (deweloper go ma) - nizej rozgalezienie po app.isPackaged.
const ELECTRON_NODE = process.execPath;

// ── Tryb local (zero-cloud single-user, ADR-0053/0062) ──────────────────────
// Sekrety per-instalacja: generowane raz i persystowane w userData. MUSZA byc
// stabilne miedzy uruchomieniami - inaczej zaszyfrowane klucze API usera staja
// sie nieodczytywalne, a linki download (HMAC) przestaja sie walidowac.
function getOrCreateSecret(name) {
  const dir = path.join(app.getPath('userData'), 'secrets');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, name);
  try {
    const existing = fs.readFileSync(file, 'utf8').trim();
    if (existing) return existing;
  } catch {
    /* brak pliku - wygeneruj ponizej */
  }
  const secret = crypto.randomBytes(32).toString('hex');
  fs.writeFileSync(file, secret, { mode: 0o600 });
  return secret;
}

// ADR-0072: klucz szyfrowania at-rest bazy SQLite chroniony przez OS keychain /
// DPAPI (Electron safeStorage). W przeciwienstwie do getOrCreateSecret (plik
// plaintext 0600) klucz bazy NIGDY nie lezy na dysku w jawnej postaci - tylko
// jako blob zaszyfrowany przez OS. Zwraca jawny klucz (do wstrzykniecia w env
// backendu) albo null gdy szyfrowanie wylaczone.
//
// Aktywne tylko gdy PATRON_DB_ENCRYPTION=on. Wymaga w backendzie sterownika
// cipher-capable (better-sqlite3-multiple-ciphers) - inaczej backend rzuci
// fail-loud (lib/db/atrest.ts). Domyslnie OFF = baza plaintext jak dotad.
function getOrCreateDbKey() {
  if (process.env.PATRON_DB_ENCRYPTION !== 'on') return null;
  if (!safeStorage.isEncryptionAvailable()) {
    throw new Error(
      '[PATRON] PATRON_DB_ENCRYPTION=on, ale OS keychain/DPAPI niedostepny - ' +
      'NIE utworze klucza w plaintext. Przerwij lub wylacz szyfrowanie.',
    );
  }
  const dir = path.join(app.getPath('userData'), 'secrets');
  fs.mkdirSync(dir, { recursive: true });
  const blobFile = path.join(dir, 'db_key.enc');
  try {
    const enc = fs.readFileSync(blobFile);
    const key = safeStorage.decryptString(enc);
    if (key) return key;
  } catch {
    /* brak/nieczytelny blob - wygeneruj nowy ponizej */
  }
  const key = crypto.randomBytes(32).toString('hex');
  fs.writeFileSync(blobFile, safeStorage.encryptString(key), { mode: 0o600 });
  return key;
}

// Locale instalacji (ADR-0132/0135/0139): zapisany przez prepare-resources.cjs
// do backend/patron-locale.json przy buildzie. main.js przekazuje go backendowi
// jako PATRON_LOCALE - bez tego backend spada na default "pl" i agent odpowiada
// po polsku takze w instalatorze EN/IT/DE/ES/FR. Jawny process.env.PATRON_LOCALE
// Operatora ma pierwszenstwo (dev override).
function installLocale() {
  if (process.env.PATRON_LOCALE && process.env.PATRON_LOCALE.trim()) {
    return process.env.PATRON_LOCALE.trim();
  }
  try {
    const raw = fs.readFileSync(path.join(RES(), 'backend', 'patron-locale.json'), 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed.locale === 'string') return parsed.locale;
  } catch {
    /* brak pliku (stary build / dev) - default pl w backendzie */
  }
  return null;
}

// ── Auto-update (spec 008, A2-2) ────────────────────────────────────────────
// electron-updater z GitHub Releases (repo publiczne matematicsolutions/patron,
// bez tokena). Kanal per edycja jezykowa: pl=latest, en=latest-en, it=latest-it,
// de=latest-de, es=latest-es, fr=latest-fr - edycja IT nigdy nie dostanie
// instalatora PL. Pliki latest[-xx].yml produkuje build-locale.cjs.
// Instalacja TYLKO po decyzji czlowieka (dialog) - zadnego restartu w trakcie
// pracy nad sprawa. Kill-switch: PATRON_AUTO_UPDATE=off.
// NOTE: "pt" (BR) brakuje tu tak samo jak w release-all.cjs - istniejaca luka
// z galezi feature/patron-br-edition, poza zakresem edycji US (brief: "nie
// martw sie o pt/br"). "us" dodany: jurysdykcja USA, UI+dialog po angielsku
// (identyczne z "en" - jedyna roznica to kanal auto-update, stad osobny suffix).
const UPDATE_CHANNEL_SUFFIX = { pl: '', en: '-en', it: '-it', de: '-de', es: '-es', fr: '-fr', pt: '-br', gb: '-gb', us: '-us' };
const UPDATE_DIALOG_TEXT = {
  pl: { title: 'Aktualizacja PATRON', msg: (v) => `Pobrano wersję ${v}. Zainstalować teraz (restart aplikacji)?`, now: 'Zainstaluj teraz', later: 'Przy zamknięciu' },
  en: { title: 'PATRON update', msg: (v) => `Version ${v} downloaded. Install now (restarts the app)?`, now: 'Install now', later: 'On quit' },
  it: { title: 'Aggiornamento PATRON', msg: (v) => `Versione ${v} scaricata. Installare ora (riavvio dell'app)?`, now: 'Installa ora', later: 'Alla chiusura' },
  de: { title: 'PATRON-Update', msg: (v) => `Version ${v} heruntergeladen. Jetzt installieren (App-Neustart)?`, now: 'Jetzt installieren', later: 'Beim Beenden' },
  es: { title: 'Actualización de PATRON', msg: (v) => `Versión ${v} descargada. ¿Instalar ahora (reinicia la aplicación)?`, now: 'Instalar ahora', later: 'Al cerrar' },
  fr: { title: 'Mise à jour PATRON', msg: (v) => `Version ${v} téléchargée. Installer maintenant (redémarre l'application) ?`, now: 'Installer maintenant', later: 'À la fermeture' },
  gb: { title: 'PATRON update', msg: (v) => `Version ${v} downloaded. Install now (restarts the app)?`, now: 'Install now', later: 'On quit' },
  pt: { title: 'Atualizacao do PATRON', msg: (v) => `Versao ${v} baixada. Instalar agora (reinicia o aplicativo)?`, now: 'Instalar agora', later: 'Ao sair' },
  us: { title: 'PATRON update', msg: (v) => `Version ${v} downloaded. Install now (restarts the app)?`, now: 'Install now', later: 'On quit' },
};

function setupAutoUpdate() {
  if (!app.isPackaged) return; // dev: brak app-update.yml, nie ma czego sprawdzac
  if ((process.env.PATRON_AUTO_UPDATE || '').toLowerCase() === 'off') {
    console.log('[PATRON] auto-update wylaczony (PATRON_AUTO_UPDATE=off)');
    return;
  }
  let autoUpdater;
  try {
    ({ autoUpdater } = require('electron-updater'));
  } catch (err) {
    console.error('[PATRON] electron-updater niedostepny:', err.message);
    return;
  }
  const locale = installLocale() || 'pl';
  const suffix = UPDATE_CHANNEL_SUFFIX[locale] ?? '';
  autoUpdater.channel = `latest${suffix}`;
  autoUpdater.autoDownload = true;
  autoUpdater.autoInstallOnAppQuit = true;
  autoUpdater.on('update-downloaded', (info) => {
    const txt = UPDATE_DIALOG_TEXT[locale] ?? UPDATE_DIALOG_TEXT.pl;
    dialog
      .showMessageBox({
        type: 'info',
        title: txt.title,
        message: txt.msg(info.version),
        buttons: [txt.now, txt.later],
        defaultId: 1,
        cancelId: 1,
      })
      .then(({ response }) => {
        if (response === 0) autoUpdater.quitAndInstall();
        // 1: autoInstallOnAppQuit zainstaluje przy zamknieciu
      })
      .catch(() => {});
  });
  autoUpdater.on('error', (err) => {
    // Fail-open: offline / brak assets = log, aplikacja pracuje dalej.
    console.error('[PATRON] auto-update:', err?.message ?? err);
  });
  autoUpdater.checkForUpdates().catch((err) => {
    console.error('[PATRON] auto-update check:', err?.message ?? err);
  });
}

// Env wstrzykiwany do backendu: SQLite + storage FS + dane w userData + sekrety.
function backendLocalEnv() {
  const ud = app.getPath('userData');
  const env = {
    PATRON_INSTANCE_ID: INSTANCE_ID,
    PATRON_DB_BACKEND: 'sqlite',
    PATRON_STORAGE: 'fs',
    PATRON_DB_PATH: path.join(ud, 'patron.db'),
    PATRON_STORAGE_DIR: path.join(ud, 'sprawy'),
    PATRON_BRAIN_DIR: path.join(ud, 'brain'),
    DOWNLOAD_SIGNING_SECRET: getOrCreateSecret('download_signing_secret'),
    USER_API_KEYS_ENCRYPTION_SECRET: getOrCreateSecret('api_keys_encryption_secret'),
    // Desktop single-user: adwokat JEST Operatorem na wlasnej maszynie. Wybor modelu
    // chmurowego (dostawca spoza EOG) dla spraw BEZ tajemnicy zostaje odblokowany.
    //
    // Sprawy objete tajemnica: domyslnie TYLKO model lokalny (audyt 2026-09, A-01).
    // Globalna zgoda z ADR-0101 opierala sie na zalozeniu "PII jest maskowane przed
    // wyslaniem", ktore nie obejmowalo tresci dokumentow (wyniki narzedzi) i
    // przepuszczalo wiekszosc nazwisk. Zgoda na chmure dla KONKRETNEJ sprawy idzie
    // przelacznikiem w ustawieniach sprawy (ADR-0128, projects.cloud_consent, slad
    // w audit_log). Globalne wlaczenie nadal mozliwe swiadomie przez env
    // PATRON_ALLOW_PRIVILEGED_CLOUD=true. Pilnuje tego scripts/egress-defaults-gate.test.cjs.
    ALLOW_US_PROVIDERS: process.env.ALLOW_US_PROVIDERS ?? 'true',
    PATRON_ALLOW_PRIVILEGED_CLOUD: process.env.PATRON_ALLOW_PRIVILEGED_CLOUD ?? 'false',
    // Karty zatwierdzen (ADR-0137, aktualizacja 2026-10-06, audyt B-02): akcje
    // agenta o skutkach ubocznych (edycja/generowanie/kopie dokumentu, komentarze,
    // zapis pamieci) czekaja na zatwierdzenie czlowieka. Domyslnie wlaczone (jak
    // w backendzie); swiadome wylaczenie: PATRON_MUTATION_APPROVAL=false.
    PATRON_MUTATION_APPROVAL: process.env.PATRON_MUTATION_APPROVAL ?? 'true',
  };
  const dbKey = getOrCreateDbKey();
  if (dbKey) env.PATRON_DB_ENCRYPTION_KEY = dbKey;

  // Jezyk agenta = locale instalacji (mirror frontendu, ADR-0135/0139).
  const loc = installLocale();
  if (loc) env.PATRON_LOCALE = loc;

  // Wersja powloki dla backendu (ADR-0155). app.getVersion() czyta version z
  // package.json zapakowanego w asar, czyli te liczbe, ktora electron-builder
  // wpisal w ProductVersion pliku PATRON.exe i w define VERSION instalatora.
  // Backend raportuje ja na /api/status i wpisuje do pakietu dowodowego.
  env.PATRON_APP_VERSION = app.getVersion();

  // Embedder RAG: wskaz lokalnie zbundlowane wagi (dist-resources/backend/models),
  // jesli sa. Bez tego transformers.js probowalby pobrac z sieci (zablokowane
  // fail-closed) i retrieval degradowalby do BM25+graf. Ustawiamy tylko gdy
  // katalog faktycznie istnieje - inaczej nie nadpisujemy domyslnej sciezki.
  const modelsDir = path.join(RES(), 'backend', 'models');
  if (fs.existsSync(modelsDir)) {
    env.PATRON_EMBED_MODELS_PATH = modelsDir;
  }

  // Indeks orzecznictwa Corte Costituzionale (build IT, ADR-0139): wskaz
  // zbundlowany plik, jesli jest. Bez pliku narzedzia it_case_* zglaszaja brak
  // indeksu wprost (fail-loud) - legislacja Normattiva dziala niezaleznie.
  const itCaselawDb = path.join(RES(), 'backend', 'data', 'it-eli-caselaw', 'cost.sqlite');
  if (!process.env.IT_ELI_CASELAW_DB && fs.existsSync(itCaselawDb)) {
    env.IT_ELI_CASELAW_DB = itCaselawDb;
  }

  // OCR skanow/zdjec (ADR-0074/0075): silnik LOKALNY zero-cloud. Bez tego
  // isOcrConfigured()=false i obrazy (jpg/png/tiff) sa odrzucane na wejsciu -
  // realny blocker uzytecznosci dla akt papierowych (pilot Rumpole: "nie czyta
  // dokumentow"). PATRON_OCR_CMD jest engine-agnostic (silnik wybierany env, nie
  // kodem). Priorytet rezolucji:
  //   1) jawny override Operatora (process.env.PATRON_OCR_CMD) - nie ruszamy,
  //   2) Tesseract zbundlowany w instalatorze (dist-resources/backend/ocr/...),
  //   3) Tesseract zainstalowany recznie w znanej lokalizacji (maszyna dev).
  // Sciezka silnika ZAWSZE w cudzyslowie - tokenizer ocrRunner.ts respektuje
  // cudzyslowy, wiec "C:\Program Files\..." ze spacjami nie rozpada sie na argv.
  const ocr = resolveOcr();
  if (ocr) {
    env.PATRON_OCR_CMD = ocr.cmd;
    if (ocr.tessdata) env.TESSDATA_PREFIX = ocr.tessdata;
  }
  return env;
}

// Jezyk OCR = jezyk edycji instalatora (ADR-0139). Do 2026-08-24 bylo tu wpisane
// na sztywno 'pol', wiec kazda z dziewieciu edycji rozpoznawala skany po polsku.
const OCR_LANG = {
  pl: 'pol', en: 'eng', gb: 'eng', us: 'eng',
  pt: 'por', it: 'ita', de: 'deu', es: 'spa', fr: 'fra',
};
function ocrLang() {
  return OCR_LANG[installLocale() || 'pl'] || 'pol';
}

// Rezolucja lokalnego silnika OCR (Tesseract). Zwraca {cmd, tessdata?} albo null.
// stdout-mode: silnik pisze rozpoznany tekst na stdout (patrz ocrRunner.ts).
function resolveOcr() {
  // 1) Override Operatora - process.env jest rozlewane PRZED backendLocalEnv()
  //    w startBackend, wiec zwracamy null by nie nadpisac swiadomej konfiguracji.
  if (process.env.PATRON_OCR_CMD && process.env.PATRON_OCR_CMD.trim()) return null;

  const exe = process.platform === 'win32' ? 'tesseract.exe' : 'tesseract';
  const lang = ocrLang();

  // 2) Bundlowany w instalatorze (ADR-0075). Staging w prepare-resources.cjs.
  const bundledExe = path.join(RES(), 'backend', 'ocr', 'tesseract', exe);
  const bundledTessdata = path.join(RES(), 'backend', 'ocr', 'tessdata');
  if (fs.existsSync(bundledExe)) {
    // Brak pakietu jezykowego edycji = OCR WYLACZONY, nie OCR w zlym jezyku.
    // Rozpoznanie niemieckiej umowy polskim modelem daje tekst, ktory wyglada
    // na wynik i nim nie jest - gorzej niz jawny brak OCR.
    if (!fs.existsSync(path.join(bundledTessdata, `${lang}.traineddata`))) {
      console.error(
        `[PATRON] Brak ${lang}.traineddata w paczce OCR - OCR wylaczony dla tej edycji. ` +
          'Skany nie beda rozpoznawane (zamiast rozpoznania w zlym jezyku).',
      );
      return null;
    }
    return {
      cmd: `"${bundledExe}" {input} stdout -l ${lang} --psm 1`,
      tessdata: bundledTessdata,
    };
  }

  // 3) Recznie zainstalowany Tesseract (maszyna deweloperska). tessdata pol moze
  //    byc obok exe (instalator UB-Mannheim) - wskazujemy gdy zawiera pol.
  const knownDirs = process.platform === 'win32'
    ? [
        'C:\\Program Files\\Tesseract-OCR',
        'C:\\Program Files (x86)\\Tesseract-OCR',
        path.join(process.env.LOCALAPPDATA || '', 'Programs', 'Tesseract-OCR'),
      ]
    : ['/usr/bin', '/usr/local/bin', '/opt/homebrew/bin'];
  for (const dir of knownDirs) {
    if (!dir) continue;
    const p = path.join(dir, exe);
    if (fs.existsSync(p)) {
      const td = path.join(dir, 'tessdata');
      // Ta sama zasada co wyzej: bez pakietu jezykowego edycji nie zgadujemy.
      if (!fs.existsSync(path.join(td, `${lang}.traineddata`))) continue;
      return {
        cmd: `"${p}" {input} stdout -l ${lang} --psm 1`,
        tessdata: td,
      };
    }
  }
  return null;
}

let win = null;
let backendProc = null;
let frontendProc = null;

// ── Czeka aż port odpowie ──────────────────────────────────────────────────
function waitForPort(port, timeout = 60000) {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    function check() {
      const req = http.get(`http://localhost:${port}`, res => {
        res.destroy();
        resolve();
      });
      req.on('error', () => {
        if (Date.now() - start > timeout) {
          reject(new Error(`Port ${port} nie odpowiada po ${timeout}ms`));
        } else {
          setTimeout(check, 800);
        }
      });
      req.end();
    }
    check();
  });
}

// ── Czeka az odpowie NASZ backend (nie ktokolwiek) ─────────────────────────
// Trojstan, jak przy groundingu cytatu: zgodny / obcy / niepotwierdzony.
// "Niepotwierdzony" NIE awansuje na zgodny w paczce - w trybie dev tylko
// ostrzegamy, bo tam backend bywa uruchamiany recznie.
function waitForOurBackend(port, expectedId, timeout = 90000) {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    function check() {
      const req = http.get(`http://localhost:${port}/health`, res => {
        let body = '';
        res.on('data', chunk => { body += chunk; });
        res.on('end', () => {
          let id;
          try { id = JSON.parse(body).instance_id; } catch { id = undefined; }

          if (id === expectedId) return resolve();

          if (typeof id === 'string' && id.length > 0) {
            // Odpowiada backend, ale NIE nasz. Nie adoptujemy go - okno
            // pokazaloby akta z cudzej bazy.
            return reject(new Error(
              `Na porcie ${port} odpowiada obcy backend PATRONa. ` +
              `Zamknij poprzednia instancje i uruchom aplikacje ponownie.`,
            ));
          }

          // Brak identyfikatora: starszy albo recznie uruchomiony backend.
          if (isDev) {
            console.warn(
              `[PATRON] Backend na ${port} nie podaje instance_id - tozsamosci ` +
              'NIE potwierdzono (tryb dev, przepuszczam).',
            );
            return resolve();
          }
          if (Date.now() - start > timeout) {
            return reject(new Error(
              `Backend na porcie ${port} nie potwierdzil tozsamosci.`,
            ));
          }
          setTimeout(check, 800);
        });
      });
      req.on('error', () => {
        if (Date.now() - start > timeout) {
          reject(new Error(`Port ${port} nie odpowiada po ${timeout}ms`));
        } else {
          setTimeout(check, 800);
        }
      });
      req.end();
    }
    check();
  });
}

// ── Odpala backend ─────────────────────────────────────────────────────────
function startBackend() {
  console.log('[PATRON] Startuję backend…');
  const backendDir = path.join(RES(), 'backend');
  const entry = path.join(backendDir, 'dist', 'index.js');

  const env = {
    ...process.env,
    ...backendLocalEnv(),
    NODE_ENV: 'production',
    PORT: String(BACKEND_PORT),
    // Bind loopback - API kancelarii nie wychodzi na LAN (parytet z backendem,
    // ktory i tak wymusza 127.0.0.1 dla sqlite, ale ustawiamy jawnie).
    PATRON_HOST: '127.0.0.1',
  };

  if (app.isPackaged) {
    // Node wbudowany w Electron - zero zaleznosci od node/npm u klienta.
    // ELECTRON_RUN_AS_NODE: proces dziedziczy V8/Node Electrona (stad
    // better-sqlite3 musi byc zrebuildowany pod ABI Electrona - patrz
    // desktop/scripts/prepare-resources.cjs i ADR-0091).
    backendProc = spawn(ELECTRON_NODE, [entry], {
      cwd: backendDir,
      env: { ...env, ELECTRON_RUN_AS_NODE: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } else {
    // Dev/repo: zewnetrzny node (deweloper ma toolchain, dist zbudowany lokalnie).
    backendProc = spawn('node', ['dist/index.js'], {
      cwd: backendDir,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      shell: true,
    });
  }

  backendProc.stdout.on('data', d => process.stdout.write(`[backend] ${d}`));
  backendProc.stderr.on('data', d => process.stderr.write(`[backend] ${d}`));
  backendProc.on('exit', code => console.log(`[backend] exit ${code}`));
}

// ── Odpala frontend ────────────────────────────────────────────────────────
// W produkcji frontend jest serwowany PRODUKCYJNIE z buildu standalone Next.js
// (frontend/server.js + .next/static + public), NIE przez serwer deweloperski.
// Standalone bundluje wlasne minimalne node_modules, wiec nie wymaga pelnych
// zaleznosci frontu na maszynie klienta. UWAGA: zmienne NEXT_PUBLIC_* sa
// wstrzykiwane w czasie BUILDU (next build), nie runtime - ustawiamy je w
// desktop/scripts/prepare-resources.cjs, nie tutaj.
function startFrontend() {
  console.log('[PATRON] Startuję frontend…');

  if (app.isPackaged) {
    const standaloneDir = path.join(RES(), 'frontend');
    const server = path.join(standaloneDir, 'server.js');
    frontendProc = spawn(ELECTRON_NODE, [server], {
      cwd: standaloneDir,
      env: {
        ...process.env,
        ELECTRON_RUN_AS_NODE: '1',
        NODE_ENV: 'production',
        PORT: String(FRONTEND_PORT),
        // Serwer standalone Next.js: loopback only.
        HOSTNAME: '127.0.0.1',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } else {
    // Dev/repo: serwer deweloperski (NEXT_PUBLIC_* inline'owane runtime przez next dev).
    const frontendDir = path.join(RES(), 'frontend');
    frontendProc = spawn('npm', ['run', 'dev'], {
      cwd: frontendDir,
      env: {
        ...process.env,
        PORT: String(FRONTEND_PORT),
        NEXT_PUBLIC_PATRON_LOCAL_MODE: 'true',
        NEXT_PUBLIC_API_BASE_URL: `http://localhost:${BACKEND_PORT}`,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
      shell: true,
    });
  }

  frontendProc.stdout.on('data', d => process.stdout.write(`[frontend] ${d}`));
  frontendProc.stderr.on('data', d => process.stderr.write(`[frontend] ${d}`));
  frontendProc.on('exit', code => console.log(`[frontend] exit ${code}`));
}

// ── Pamiec okna ────────────────────────────────────────────────────────────
// Program desktopowy pamieta, jak zostal zostawiony. Web-app w okienku
// otwiera sie zawsze tak samo i to jest pierwsza rzecz, po ktorej widac, ze
// "to nie jest prawdziwa aplikacja". Zapisujemy rozmiar, pozycje, maksymalizacje
// i poziom powiekszenia.
//
// Wazne zabezpieczenie: zapisana pozycja moze wskazywac ekran, ktorego juz nie
// ma (mecenas odlaczyl monitor w kancelarii i pracuje na laptopie). Okno
// otworzyloby sie wtedy poza widocznym obszarem - czyli "aplikacja nie startuje".
// Dlatego pozycje przyjmujemy tylko wtedy, gdy miesci sie w ktoryms z AKTUALNIE
// podlaczonych ekranow.
const PLIK_STANU_OKNA = () => path.join(app.getPath('userData'), 'window-state.json');

function wczytajStanOkna() {
  try {
    const raw = JSON.parse(fs.readFileSync(PLIK_STANU_OKNA(), 'utf8'));
    if (!raw || typeof raw !== 'object') return null;
    return raw;
  } catch {
    return null;
  }
}

function pozycjaWidoczna(x, y, width, height) {
  if (![x, y, width, height].every((n) => Number.isFinite(n))) return false;
  return screen.getAllDisplays().some((d) => {
    const a = d.workArea;
    // Wystarczy, ze widoczny jest pasek tytulu - inaczej okno da sie zlapac myszka.
    return x + width > a.x + 60 && x < a.x + a.width - 60
      && y >= a.y - 8 && y < a.y + a.height - 40;
  });
}

function zapiszStanOkna() {
  if (!win || win.isDestroyed()) return;
  try {
    const b = win.isMaximized() || win.isFullScreen() ? win.getNormalBounds() : win.getBounds();
    const stan = {
      x: b.x, y: b.y, width: b.width, height: b.height,
      maximized: win.isMaximized(),
      zoom: win.webContents.getZoomLevel(),
    };
    fs.writeFileSync(PLIK_STANU_OKNA(), JSON.stringify(stan), { mode: 0o600 });
  } catch {
    /* brak zapisu stanu nie moze wywrocic zamykania aplikacji */
  }
}

// ── Okno główne ────────────────────────────────────────────────────────────
function createWindow() {
  const stan = wczytajStanOkna();
  const przywroc = stan && pozycjaWidoczna(stan.x, stan.y, stan.width, stan.height);

  win = new BrowserWindow({
    width: stan?.width ?? 1440,
    height: stan?.height ?? 900,
    ...(przywroc ? { x: stan.x, y: stan.y } : {}),
    minWidth: 900,
    minHeight: 600,
    title: 'PATRON',
    // Cloud Dancer (ADR-0149) - tlo malowane zanim frontend wstanie; motyw
    // domyslny jest jasny, wiec ciemna plama przed pierwszym renderem bylaby
    // migotaniem w zla strone.
    backgroundColor: '#f1eee5',
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      // Most do natywnego pickera folderu (FIX pilot Rumpole: "nie wiem jak skopiowac
      // sciezke - chce jak zalacznik"). Wystawia tylko bezpieczne, jawne API
      // (window.patron.selectFolder) - bez nodeIntegration, bez require w rendererze.
      preload: path.join(__dirname, 'preload.js'),
    },
    show: false,
  });

  // Otwieraj linki zewnętrzne w przeglądarce systemowej.
  // ADR-0071: walidacja schematu PRZED openExternal. Bez niej model (przez
  // prompt injection w tresci dokumentu/odpowiedzi) moze wstawic link
  // file:// / javascript: / inny, ktorego klik otworzylby dowolny handler OS
  // (lancuch E2E z audytu). Dozwolone tylko bezpieczne schematy nawigacji.
  const SAFE_EXTERNAL_SCHEMES = new Set(['https:', 'http:', 'mailto:']);
  win.webContents.setWindowOpenHandler(({ url }) => {
    try {
      const scheme = new URL(url).protocol;
      if (SAFE_EXTERNAL_SCHEMES.has(scheme)) {
        shell.openExternal(url);
      } else {
        console.warn('[security] zablokowano openExternal dla schematu:', scheme);
      }
    } catch {
      console.warn('[security] zablokowano openExternal dla niepoprawnego URL');
    }
    return { action: 'deny' };
  });

  // Defense-in-depth: blokuj nawigacje glownego okna poza lokalny origin
  // aplikacji (renderer nie moze zostac przekierowany na zewnetrzny URL).
  win.webContents.on('will-navigate', (event, navUrl) => {
    try {
      const host = new URL(navUrl).hostname;
      if (host !== 'localhost' && host !== '127.0.0.1') {
        event.preventDefault();
        console.warn('[security] zablokowano nawigacje okna do:', navUrl);
      }
    } catch {
      event.preventDefault();
    }
  });

  // Defense-in-depth dla wycieku przez obraz (klasa EchoLeak): obraz, dzwiek
  // i ping pobierane przez OKNO z hosta innego niz lokalny to zadanie, ktore
  // wysyla dane w URL bez klikniecia. Pierwsza warstwa jest w rendererze
  // (SafeMarkdown nie tworzy <img>); ta lapie kazda inna droge. Zakres celowo
  // waski: tylko zadania z tego okna i tylko te typy zasobow - auto-update
  // i backend (proces glowny) tego filtra nie dotykaja.
  const ZDALNE_TYPY_ZABRONIONE = new Set(['image', 'media', 'ping']);
  win.webContents.session.webRequest.onBeforeRequest(
    { urls: ['http://*/*', 'https://*/*'] },
    (details, callback) => {
      if (details.webContentsId !== win.webContents.id
          || !ZDALNE_TYPY_ZABRONIONE.has(details.resourceType)) {
        return callback({});
      }
      let host = '';
      try { host = new URL(details.url).hostname; } catch { /* zablokuj */ }
      if (host === 'localhost' || host === '127.0.0.1') return callback({});
      console.warn('[security] zablokowano zdalny zasob okna:', details.resourceType, host);
      return callback({ cancel: true });
    },
  );

  win.once('ready-to-show', () => {
    if (stan?.maximized) win.maximize();
    win.show();
  });
  // Powiekszenie przywracamy PO zaladowaniu strony - wczesniej webContents
  // nadpisalby je wlasnym domyslnym poziomem.
  win.webContents.once('did-finish-load', () => {
    if (Number.isFinite(stan?.zoom)) win.webContents.setZoomLevel(stan.zoom);
  });
  // Zapis PRZED zamknieciem: w 'closed' okno juz nie ma wymiarow.
  win.on('close', zapiszStanOkna);
  win.on('closed', () => { win = null; });

  // D1: przy pierwszym starcie okno potrafilo pokazac PUSTY prostokat - UI
  // rysowalo sie dopiero po recznym przeladowaniu (Ctrl+R), mimo ze backend i
  // frontend odpowiadaly poprawnie (zmierzone 2026-08-21). `show:false` +
  // `ready-to-show` pokazuje okno takze wtedy, gdy renderer nic nie narysowal,
  // a handlera `did-fail-load` nie bylo wcale - awaria ladowania nie dawala
  // ZADNEGO sygnalu. Ponizej: jedno automatyczne przeladowanie + glosny log.
  let stronaZaladowana = false;
  let przeladowanoRaz = false;
  const przeladujRaz = (powod) => {
    if (przeladowanoRaz || !win || win.isDestroyed()) return;
    przeladowanoRaz = true;
    console.warn(`[PATRON] okno bez tresci (${powod}) - przeladowuje raz`);
    win.webContents.reload();
  };
  win.webContents.on('did-finish-load', () => {
    stronaZaladowana = true;
  });
  win.webContents.on('did-fail-load', (_e, kod, opis, url, glownaRamka) => {
    if (!glownaRamka) return;
    console.error(`[PATRON] blad ladowania okna: ${kod} ${opis} (${url})`);
    przeladujRaz(`did-fail-load ${kod}`);
  });
  // Wartownik na wypadek, gdy strona nie zglosi ANI konca ladowania, ANI bledu -
  // czyli dokladnie ten przypadek, ktory widzielismy.
  const wartownik = setTimeout(() => {
    if (!stronaZaladowana) przeladujRaz('brak did-finish-load w 15 s');
  }, 15000);
  win.on('closed', () => clearTimeout(wartownik));

  // Jeden kanal z menu do renderera. Zamiast mnozyc zdarzenia per pozycja
  // (i ryzykowac kolejne martwe klikniecie) menu prosi o NAWIGACJE pod adres,
  // a renderer wie, co z nim zrobic.
  const nawiguj = (sciezka) => win?.webContents.send('menu:navigate', sciezka);

  // O programie: pierwsze pytanie przy kazdym zgloszeniu to "jaka masz wersje"
  // i "gdzie leza dane". Bez tego okna odpowiedz wymaga grzebania w rejestrze.
  const oProgramie = () => {
    dialog.showMessageBox(win, {
      type: 'info',
      title: 'O programie',
      message: `PATRON ${app.getVersion()}`,
      detail: [
        `Wydanie: ${installLocale() ?? 'pl'}`,
        `Electron ${process.versions.electron} · Chromium ${process.versions.chrome}`,
        '',
        'Twoje dane (sprawy, dokumenty, klucze):',
        app.getPath('userData'),
        '',
        'MateMatic Solutions · kontakt@matematic.co',
      ].join(String.fromCharCode(10)),
      buttons: ['Zamknij', 'Otwórz folder danych'],
      defaultId: 0,
      cancelId: 0,
      noLink: true,
    }).then(({ response }) => {
      if (response === 1) shell.openPath(app.getPath('userData'));
    }).catch(() => {});
  };

  // Minimalne menu — bez domyślnych pozycji Electron
  const menu = Menu.buildFromTemplate([
    {
      label: 'PATRON',
      submenu: [
        { label: 'O programie…', click: oProgramie },
        { type: 'separator' },
        { label: 'Ustawienia konta', accelerator: 'CmdOrCtrl+,', click: () => nawiguj('/account') },
        { label: 'Modele i klucze', click: () => nawiguj('/account/models') },
        { type: 'separator' },
        { label: 'Pełny ekran', accelerator: 'F11', role: 'togglefullscreen' },
        { type: 'separator' },
        { label: 'Zamknij', accelerator: 'Alt+F4', role: 'quit' },
      ],
    },
    {
      // Submenu Edytuj - bez niego skroty schowka (Ctrl+C/V/X/Z/A) sa martwe,
      // bo w Electronie akcje edycyjne sa podpiete przez role menu, a minimalne
      // menu ich nie mialo. Blokowalo wklejanie klucza API w Konto -> Modele
      // (zgloszenie Pilot-01-Rumpole). Jawne pozycje z polskimi labelami;
      // akceleratory pochodza z domyslnych roli edycyjnych Electrona.
      label: 'Edytuj',
      submenu: [
        { label: 'Cofnij', role: 'undo' },
        { label: 'Ponów', role: 'redo' },
        { type: 'separator' },
        { label: 'Wytnij', role: 'cut' },
        { label: 'Kopiuj', role: 'copy' },
        { label: 'Wklej', role: 'paste' },
        { type: 'separator' },
        { label: 'Zaznacz wszystko', role: 'selectAll' },
      ],
    },
    {
      // Widok: powiekszenie tekstu to nie gadzet, tylko wymog zawodu - mecenas
      // czyta gesty dokument godzinami, czesto na laptopie 13". Poziom zoomu
      // jest zapamietywany razem z rozmiarem okna (window-state.json).
      label: 'Widok',
      submenu: [
        { label: 'Powiększ', accelerator: 'CmdOrCtrl+Plus', role: 'zoomIn' },
        // Na klawiaturze PC "plus" lezy pod Shift+=, wiec realnie ludzie
        // naciskaja Ctrl+= albo plusa z klawiatury numerycznej. Jawny
        // akcelerator wiaze TYLKO siebie, wiec bez tych dwoch ukrytych pozycji
        // powiekszanie dzialaloby wylacznie z menu - funkcja w polowie.
        { label: 'Powiększ', accelerator: 'CmdOrCtrl+=', role: 'zoomIn', visible: false },
        { label: 'Powiększ', accelerator: 'CmdOrCtrl+numadd', role: 'zoomIn', visible: false },
        { label: 'Pomniejsz', accelerator: 'CmdOrCtrl+-', role: 'zoomOut' },
        { label: 'Pomniejsz', accelerator: 'CmdOrCtrl+numsub', role: 'zoomOut', visible: false },
        { label: 'Rozmiar domyślny', accelerator: 'CmdOrCtrl+0', role: 'resetZoom' },
        { label: 'Rozmiar domyślny', accelerator: 'CmdOrCtrl+num0', role: 'resetZoom', visible: false },
        { type: 'separator' },
        { label: 'Odśwież', accelerator: 'CmdOrCtrl+R', role: 'reload' },
      ],
    },
    {
      label: 'Sprawa',
      submenu: [
        // Do 2026-08-22 ta pozycja wysylala zdarzenie 'new-case', ktorego NIKT
        // nie odbieral - klik i skrot nie robily nic, po cichu. Teraz menu
        // korzysta z jednego, jawnego kanalu nawigacji (menu:navigate), ktory
        // renderer obsluguje przez DesktopMenuBridge.
        { label: 'Nowa sprawa…', accelerator: 'CmdOrCtrl+N', click: () => nawiguj('/projects?new=1') },
        { label: 'Wszystkie sprawy', accelerator: 'CmdOrCtrl+Shift+S', click: () => nawiguj('/projects') },
        { type: 'separator' },
        // Akta i dowody z poziomu menu systemowego: lancuch skrotow, pieczec
        // Merkle i eksport teczki dowodowej to jedyne funkcje, ktorych nie ma
        // konkurencja - maja byc osiagalne takze stamtad, nie tylko z paska.
        { label: 'Akta i dowody', accelerator: 'CmdOrCtrl+Shift+A', click: () => nawiguj('/admin/audit') },
      ],
    },
    ...(isDev ? [{
      label: 'Dev',
      submenu: [
        { label: 'DevTools', accelerator: 'F12', role: 'toggleDevTools' },
        { label: 'Reload hard', accelerator: 'CmdOrCtrl+Shift+R', role: 'forceReload' },
      ],
    }] : []),
  ]);
  Menu.setApplicationMenu(menu);

  // Menu kontekstowe (prawy-klik) dla pol edytowalnych - czesc uzytkownikow
  // (mecenasi) wkleja mysza, nie skrotem. Bez tego brak pozycji "Wklej" pod
  // prawym klawiszem. Pokazujemy tylko akcje dozwolone przez editFlags.
  win.webContents.on('context-menu', (_event, params) => {
    const { isEditable, editFlags, selectionText } = params;
    let template = [];
    if (isEditable) {
      template = [
        { label: 'Cofnij', role: 'undo', enabled: editFlags.canUndo },
        { label: 'Ponów', role: 'redo', enabled: editFlags.canRedo },
        { type: 'separator' },
        { label: 'Wytnij', role: 'cut', enabled: editFlags.canCut },
        { label: 'Kopiuj', role: 'copy', enabled: editFlags.canCopy },
        { label: 'Wklej', role: 'paste', enabled: editFlags.canPaste },
        { type: 'separator' },
        { label: 'Zaznacz wszystko', role: 'selectAll', enabled: editFlags.canSelectAll },
      ];
    } else if (selectionText && selectionText.trim().length > 0) {
      template = [{ label: 'Kopiuj', role: 'copy', enabled: editFlags.canCopy }];
    }
    if (template.length > 0) {
      Menu.buildFromTemplate(template).popup({ window: win });
    }
  });

  win.loadURL(`http://localhost:${FRONTEND_PORT}`);
}

// ── Splash / loading screen ────────────────────────────────────────────────
function showSplash() {
  const splash = new BrowserWindow({
    width: 420,
    height: 260,
    frame: false,
    transparent: false,
    resizable: false,
    alwaysOnTop: true,
    // Awers (ADR-0149): splash w papierze Cloud Dancer, inkaust Cocoa Powder,
    // zloto tylko na znaku autorytetu (litera R i pasek postepu). Granat z
    // forka zszedl 2026-08-21.
    backgroundColor: '#f1eee5',
    webPreferences: { nodeIntegration: false },
  });

  splash.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(`
<!DOCTYPE html>
<html>
<head>
<meta charset="UTF-8">
<style>
  * { margin:0; padding:0; box-sizing:border-box; }
  body {
    background: #f1eee5;
    display: flex; flex-direction: column;
    align-items: center; justify-content: center;
    height: 100vh;
    font-family: Georgia, 'Times New Roman', serif;
    color: #2b2219;
    user-select: none;
  }
  .logo { font-size: 36px; letter-spacing: 0.18em; font-weight: 400; margin-bottom: 8px; }
  .logo span { color: #7a5f2b; }
  .sub { font-family: 'Segoe UI', sans-serif; font-size: 11px; color: #6e6459; letter-spacing: 0.12em; text-transform: uppercase; margin-bottom: 36px; }
  .bar-track { width: 240px; height: 2px; background: #dcd5c6; border-radius: 1px; overflow: hidden; }
  .bar-fill { height: 100%; background: #b08d4c; border-radius: 1px; animation: load 8s ease-out forwards; }
  @keyframes load { from{width:0%} to{width:90%} }
  .status { font-family: 'Segoe UI', sans-serif; font-size: 10px; color: #6e6459; margin-top: 12px; letter-spacing: 0.06em; }
</style>
</head>
<body>
  <div class="logo">PAT<span>R</span>ON</div>
  <div class="sub">Warsztat pracy prawnika</div>
  <div class="bar-track"><div class="bar-fill"></div></div>
  <div class="status">Uruchamianie…</div>
</body>
</html>
  `)}`);

  return splash;
}

// ── Boot sequence ──────────────────────────────────────────────────────────
// IPC: natywny picker folderu sprawy (FIX pilot Rumpole). Renderer wola
// window.patron.selectFolder() (patrz preload.js); zwraca wybrana sciezke albo
// null gdy Operator anulowal. Read-only wybor katalogu - nie dotyka FS sam.
ipcMain.handle('patron:selectFolder', async () => {
  const res = await dialog.showOpenDialog(win ?? undefined, {
    title: 'Wybierz folder sprawy',
    properties: ['openDirectory'],
  });
  if (res.canceled || res.filePaths.length === 0) return null;
  return res.filePaths[0];
});

app.whenReady().then(async () => {
  const splash = showSplash();

  startBackend();
  startFrontend();

  try {
    // Czekaj na oba serwisy równolegle
    await Promise.all([
      waitForOurBackend(BACKEND_PORT, INSTANCE_ID, 90000),
      waitForPort(FRONTEND_PORT, 90000),
    ]);

    createWindow();
    splash.close();
    setupAutoUpdate();
  } catch (err) {
    console.error('[PATRON] Boot error:', err.message);

    // KOLEJNOSC MA ZNACZENIE. Okno bledu powstaje PRZED zamknieciem splashu.
    // Odwrotnie (splash.close() -> new BrowserWindow) miedzy jednym a drugim nie
    // ma ZADNEGO okna, wiec Electron odpala 'window-all-closed' i konczy proces,
    // zanim komunikat zdazy sie pokazac. Zmierzone 2026-08-21 na spakowanej
    // paczce: przy obcym backendzie na 3001 aplikacja znikala bez slowa.
    // W produkcie, ktorego teza brzmi "nie milcz", cicha smierc przy starcie
    // jest najgorszym mozliwym zachowaniem.
    const errWin = new BrowserWindow({ width: 560, height: 320, backgroundColor: '#f1eee5' });
    errWin.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(`
      <body style="background:#f1eee5;color:#2b2219;font-family:monospace;padding:32px">
        <h2 style="color:#7a5f2b;margin-bottom:16px">PATRON - błąd uruchomienia</h2>
        <pre style="font-size:12px;color:#8e2b2b">${err.message}</pre>
        <p style="margin-top:24px;font-size:12px;opacity:0.75">Zamknij PATRONa i uruchom go ponownie.<br>
        Jeżeli błąd wróci, sprawdź, czy aplikacja nie jest już otwarta w innym oknie,<br>
        a następnie prześlij powyższy komunikat na <b>kontakt@matematic.co</b>.</p>
        <p style="margin-top:12px;font-size:10px;opacity:0.35">Instrukcja &bdquo;npm run build&rdquo; zostala stad usunieta - u odbiorcy nie jest wykonalna.</p>
      </body>
    `)}`);
    splash.close();
  }
});

// ── Cleanup ────────────────────────────────────────────────────────────────
app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

app.on('will-quit', () => {
  backendProc?.kill();
  frontendProc?.kill();
});

app.on('activate', () => {
  if (BrowserWindow.getAllWindows().length === 0) createWindow();
});
