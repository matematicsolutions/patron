# Patron 1.5.0 - co się zmienia

Wydanie z grudnia 2026 r. Treść dla kancelarii przed aktualizacją.

## Jak przejść na 1.5.0

Patron od wersji 1.1 sam pobierze aktualizację i zapyta, czy zainstalować ją od razu, czy przy zamknięciu programu. W trakcie pracy nad sprawą nie uruchomi się ponownie bez Twojej zgody. Jeśli masz wersję 1.0, pobierz instalator 1.5.0 ze strony https://github.com/matematicsolutions/patron/releases/latest i zainstaluj go na obecną wersję. Ręcznie robisz to tylko ten jeden raz.

Sprawy, dokumenty, czaty, pamięć asystenta i zapisane klucze API zostają na miejscu. Przy pierwszym uruchomieniu Patron dopisze w bazie jedną kolumnę do historii czatów; istniejących danych nie zmienia. Dziennik audytu zostaje bez zmian.

## Co się zmieni w Twojej pracy

**1. Patron czyta skany PDF.**
Pismo zeskanowane z papieru (PDF bez warstwy tekstu) Patron rozpoznaje teraz strona po stronie i zachowuje numery stron, więc asystent może wskazać, na której stronie skanu coś jest. Do tej pory taki plik trafiał do sprawy bez tekstu: nie dało się go przeszukać, a asystent go nie widział. Rozpoznawanie działa na Twoim komputerze, skan nigdzie nie wychodzi.

Rozpoznawanie odbywa się przy wgrywaniu i zajmuje czas. Patron rozpoznaje kilka stron naraz. Na naszym laptopie testowym (Intel Core i7-1365U, 12 wątków) gęsto zapisana strona A4 zajmowała około 6 sekund. W tym tempie skan liczący 50 stron wgrywa się około 5 minut. Na słabszym komputerze potrwa to dłużej. W tym czasie Patron nie pokazuje postępu. Nie przerywaj wgrywania, nawet jeśli trwa długo. Gdyby rozpoznawanie jakiejś strony utknęło, Patron po 3 minutach ją pominie, oznaczy „sprawdź oryginał” i dokończy resztę.

**2. Asystent w czacie widzi treść skanu.**
Gdy prosisz asystenta o przeczytanie zeskanowanego pisma, dostaje tekst rozpoznany przy wgrywaniu, z informacją, że to odczyt maszynowy. Jeśli jakiejś strony nie udało się rozpoznać, asystent dostaje wprost, której strony brakuje, zamiast udawać, że dokument jest pusty.

**3. Akta mieszane nie gubią stron.**
Pismo z doklejoną kserówką (część stron z tekstem, część zeskanowana) jest teraz czytane strona po stronie: strony z tekstem zostają takie, jakie są, a skany są rozpoznawane. Wcześniej Patron uznawał cały plik za tekstowy i strony-skany przepadały bez żadnego komunikatu. Strona, której nie udało się rozpoznać, dostaje oznaczenie „sprawdź oryginał”.

**4. Długie PDF asystent czyta po spisie treści.**
Przy długim dokumencie z zakładkami (np. tekst jednolity ustawy) asystent może najpierw pobrać spis treści z numerami stron, a potem przeczytać tylko strony potrzebnego rozdziału, zamiast przeglądać dokument po kawałku od początku. Cytaty z tak przeczytanego fragmentu zachowują numery stron. Zakładki bywają jednak płaskie (każdy nagłówek osobno, bez podziału na rozdziały), więc spis treści jest mapą stron, nie zawsze drzewem rozdziałów.

## Co zostało naprawione (wybór)

- W wersji 1.4.0 asystent w czacie nie potrafił odczytać żadnego dokumentu PDF: na prośbę o przeczytanie pliku odpowiadał, że dokumentu nie da się odczytać. Wgrane dokumenty i ich indeks były w porządku, zawodziło samo czytanie pliku przez asystenta. Teraz odczyt działa.
- Weryfikacja cytatów nie odrzuca już prawdziwego cytatu tylko dlatego, że w źródle wyraz przeniesiono do następnej linii z łącznikiem („biało-/czerwona”, nazwisko dwuczłonowe) albo że źródło zawiera niewidoczne znaki typowe dla justowanych PDF-ów. Taki cytat dostaje teraz zieloną ocenę zamiast ostrzeżenia.
- Asystent w jednej odpowiedzi często wykonuje kilka czynności, na przykład czyta dwa dokumenty i przeszukuje trzeci. Gdy źle zapisze polecenie dla jednej z nich, ta jedna kończy się komunikatem błędu, zamiast wykonać się po cichu bez wskazanych przez niego ustawień. Pozostałe czynności wykonują się normalnie.
- Historia czatu pamięta, który workflow wybrano przy pytaniu. Do tej pory ta informacja znikała po ponownym otwarciu wątku.
- Gdy dostawca modelu zwróci błąd (na przykład zły klucz albo wyczerpany limit), czat pokazuje krótki powód. Nie pokazuje już fragmentów surowej odpowiedzi dostawcy, w których mógł się znaleźć zamaskowany fragment klucza API.
- Pakiet dowodowy dokumentu podaje teraz także wersję Patrona, którą dokument powstał. Odpowiedź na pytanie „jaką wersją programu to zrobiono” jest w samym pakiecie, a nie w ustawieniach Windows, które potrafią pokazywać wersję sprzed aktualizacji.
- Dotyczy kancelarii, w których Patron działa na serwerze i sprawy są udostępniane współpracownikom: osoba, której udostępniono sprawę, nie może już usunąć w niej folderu ani zmienić ustawień przeglądu tabelarycznego założonego przez kogoś innego (tytułu, kolumn, listy dokumentów). Pracuje na sprawie tak jak dotąd.
- Zaktualizowaliśmy Next.js, składnik, na którym działa okno Patrona. W poprzedniej wersji tego składnika ujawniono dwie krytyczne podatności: przy określonych ustawieniach pozwalały komuś z zewnątrz uruchomić własny kod bez logowania. Patron z tych ustawień nie korzysta, a w wersji na komputer okno jest dostępne tylko z tego samego komputera, więc z sieci kancelarii nie da się do niego dotrzeć. Aktualizujemy mimo to, bo wersja ze znanymi podatnościami nie powinna trafiać do kancelarii.

## Czego Patron nadal nie gwarantuje

Rozpoznawanie skanu to odczyt maszynowy. Przy słabej jakości kopii, piśmie odręcznym, pieczęciach i tabelach tekst może zawierać błędy, a Patron nie wychwyci każdego z nich. Przed zacytowaniem fragmentu skanu w piśmie sprawdź go z oryginałem.

Maskowanie danych przed modelem chmurowym ogranicza ryzyko, ale go nie usuwa. Detektor nie rozpoznaje każdej osoby i każdej firmy. W tej wersji nadal nie maskuje numerów rachunków bankowych ani numerów telefonu zapisanych bez +48, a PESEL z błędem w zapisie (na przykład po odczycie skanu) może przejść niezamaskowany. Dlatego w sprawach objętych tajemnicą zalecamy model lokalny.
