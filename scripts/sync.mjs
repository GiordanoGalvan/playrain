#!/usr/bin/env node
/**
 * Playrain — sincronizzazione notturna da IGDB.
 *
 * Scrive due file nella radice del progetto:
 *   data.json     uscite correnti e classifica di sempre (riscritto ogni volta)
 *   history.json  serie storica della popolarità (solo accodata, mai riscritta da zero)
 *
 * history.json è l'unica cosa che non si recupera: se un giorno il cron salta,
 * quel punto manca per sempre. Per questo il file esistente viene letto e unito,
 * e in caso di errore lo script esce senza toccarlo.
 *
 * Credenziali, da variabili d'ambiente:
 *   TWITCH_CLIENT_ID, TWITCH_CLIENT_SECRET
 */

import { readFile, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import { calcolaSegnalati } from "./segnalati.mjs";
import { calendarioIcs } from "./ics.mjs";
import { usciteLeggere } from "./uscite.mjs";

const ROOT = path.resolve(import.meta.dirname, "..");
const DATA = path.join(ROOT, "data.json");
const HIST = path.join(ROOT, "history.json");
const SEGN = path.join(ROOT, "segnalati.json");
const CAMBI = path.join(ROOT, "cambi.json");
const ICS = path.join(ROOT, "calendario.ics");

const CLIENT_ID = process.env.TWITCH_CLIENT_ID;
const CLIENT_SECRET = process.env.TWITCH_CLIENT_SECRET;
if (!CLIENT_ID || !CLIENT_SECRET) {
  console.error("Mancano TWITCH_CLIENT_ID / TWITCH_CLIENT_SECRET.");
  process.exit(1);
}

/* Finestra coperta: 400 giorni indietro servono alla classifica annuale,
   540 avanti al calendario. */
const GIORNI_INDIETRO = 400;
const GIORNI_AVANTI = 540;
/* Lo storico tiene 120 giorni: più che sufficiente per finestre da 7 e 14 giorni,
   e tiene il file sotto il megabyte. */
const STORICO_GIORNI = 120;

const PIATTAFORME = {
  pc: ["PC (Microsoft Windows)"],
  switch2: ["Nintendo Switch 2"],
  ps5: ["PlayStation 5"],
  xbox: ["Xbox Series X|S", "Xbox Series X/S", "Xbox Series"],
};
/* Ordine di presentazione, usato per non mostrare le piattaforme a caso. */
const ORDINE_PIATT = ["pc", "switch2", "ps5", "xbox"];

/* I titoli con tema "Erotic" su IGDB restano fuori dal sito. Non e' una scelta
   morale ma di vetrina: raccolgono visite per curiosita', e "Segnalati" — che
   misura proprio i movimenti di attenzione — li metteva in cima. Il 10 novembre
   due dei primi tre posti erano titoli di questo tipo. Per riammetterli basta
   mettere false: la pagina non ha bisogno di modifiche. */
const ESCLUDI_EROTICI = true;
/* Per quanti giorni resta visibile uno slittamento dopo essere stato scoperto. */
const SLITTAMENTO_GIORNI = 60;

const oggi = new Date();
const iso = (d) => d.toISOString().slice(0, 10);
const OGGI = iso(oggi);
const addDays = (d, n) => { const x = new Date(d); x.setUTCDate(x.getUTCDate() + n); return x; };
const ts = (d) => Math.floor(d.getTime() / 1000);

/* ---------------------------------------------------------------- IGDB */

async function token() {
  const u = new URL("https://id.twitch.tv/oauth2/token");
  u.searchParams.set("client_id", CLIENT_ID);
  u.searchParams.set("client_secret", CLIENT_SECRET);
  u.searchParams.set("grant_type", "client_credentials");
  const r = await fetch(u, { method: "POST" });
  if (!r.ok) throw new Error(`OAuth Twitch fallito: ${r.status} ${await r.text()}`);
  return (await r.json()).access_token;
}

/* IGDB consente 4 richieste al secondo. Teniamo un margine. */
let ultima = 0;
async function igdb(tok, endpoint, query, tentativo = 0) {
  const attesa = 280 - (Date.now() - ultima);
  if (attesa > 0) await new Promise((r) => setTimeout(r, attesa));
  ultima = Date.now();
  const r = await fetch(`https://api.igdb.com/v4/${endpoint}`, {
    method: "POST",
    headers: { "Client-ID": CLIENT_ID, Authorization: `Bearer ${tok}`, Accept: "application/json" },
    body: query,
  });
  if (r.status === 429 || r.status >= 500) {
    if (tentativo >= 4) throw new Error(`${endpoint}: ${r.status} dopo 5 tentativi`);
    await new Promise((res) => setTimeout(res, 1000 * 2 ** tentativo));
    return igdb(tok, endpoint, query, tentativo + 1);
  }
  if (!r.ok) throw new Error(`${endpoint}: ${r.status} ${await r.text()}\nquery: ${query}`);
  return r.json();
}

async function paginato(tok, endpoint, campi, dove, max = 200000) {
  const out = [];
  let troncato = true;
  for (let offset = 0; offset < max; offset += 500) {
    const q = `fields ${campi}; where ${dove}; sort id asc; limit 500; offset ${offset};`;
    const page = await igdb(tok, endpoint, q);
    out.push(...page);
    if (page.length < 500) { troncato = false; break; }
  }
  /* Il tetto esiste solo per non girare a vuoto se una query impazzisce. Toccarlo
     vuol dire che i dati sono incompleti, e un elenco incompleto spacciato per
     intero e' peggio di un errore: va detto. */
  if (troncato) console.warn(`ATTENZIONE: ${endpoint} ha raggiunto il tetto di ${max} righe, i dati sono troncati.`);
  return out;
}

/* Gli ID piattaforma vengono risolti per nome: se IGDB ne cambia uno,
   lo script continua a funzionare invece di scaricare il vuoto. */
async function idPiattaforme(tok) {
  const nomi = Object.values(PIATTAFORME).flat().map((n) => `"${n}"`).join(",");
  const righe = await igdb(tok, "platforms", `fields id,name; where name = (${nomi}); limit 50;`);
  const map = {};
  for (const [chiave, varianti] of Object.entries(PIATTAFORME)) {
    const t = righe.find((r) => varianti.includes(r.name));
    if (!t) throw new Error(`Piattaforma non trovata su IGDB, nessuno di: ${varianti.join(" / ")}`);
    map[chiave] = t.id;
  }
  return map;
}

/* Come piattaforme e tipi di sito, anche il tema si risolve per nome. */
async function idTemiEsclusi(tok) {
  if (!ESCLUDI_EROTICI) return new Set();
  const righe = await igdb(tok, "themes", `fields id,name; where name = ("Erotic"); limit 10;`);
  if (!righe.length) console.warn("ATTENZIONE: tema \"Erotic\" non trovato su IGDB, nessun titolo escluso.");
  return new Set(righe.map((r) => r.id));
}
/* Il tema "Erotic" non basta: su IGDB e' la comunita' a metterlo, e certi titoli
   espliciti non ce l'hanno. Per quelli c'e' una lista fissa di id IGDB, piu' un
   controllo sul titolo per le parole che non lasciano dubbi. Per aggiungerne uno:
   l'id e' il numero "igdb" in data.json. Quando il sito avra' la registrazione,
   la scelta passera' all'utente maggiorenne; per ora restano fuori per tutti. */
const ESCLUSI_A_MANO = new Set([
  404219, // Imouto Paradise! 3
  407358, // Imouto Paradise! 2
  418997, // Imouto Choukyou Nikki
]);
const TITOLO_ESPLICITO = /\b(hentai|nsfw|ecchi|porn\w*|r-?18|18\+)(?=\W|$)/i;
const escluso = (gioco, temi) => {
  if (!ESCLUDI_EROTICI || !gioco) return false;
  if (ESCLUSI_A_MANO.has(gioco.id) || TITOLO_ESPLICITO.test(gioco.name || "")) return true;
  return temi.size > 0 && (gioco.themes || []).some((t) => temi.has(typeof t === "object" ? t.id : t));
};

/* ------------------------------------------------------- trasformazione */

/* date_format di release_dates = precisione della data annunciata.
   0 giorno esatto · 1 mese · 2 anno · 3-6 trimestre · 7 da definire
   Era `category`: IGDB l'ha dismesso e oggi non lo restituisce affatto. Letto con
   `?? 0` diventava "giorno esatto" per tutti, cosi' le date a precisione anno
   finivano tutte sul 31 dicembre: 1705 giochi ammucchiati su un giorno solo. */
const FINESTRA = { 1: "m", 2: "a", 3: "Q1", 4: "Q2", 5: "Q3", 6: "Q4", 7: "TBA" };
const MESI = ["gen", "feb", "mar", "apr", "mag", "giu", "lug", "ago", "set", "ott", "nov", "dic"];

function etichettaVaga(cat, d) {
  const f = FINESTRA[cat];
  if (!f || !d) return "TBA";
  const anno = d.getUTCFullYear();
  if (f === "m") return `${MESI[d.getUTCMonth()]} ${anno}`;
  if (f === "a") return String(anno);
  if (f === "TBA") return "TBA";
  return `${f} ${anno}`;
}

/* Gli id dei tipi di sito si risolvono per nome, come quelli delle piattaforme:
   se IGDB ne rinumera uno lo script continua a funzionare. Prima erano costanti
   confrontate con `websites.category`, campo dismesso che IGDB non restituisce
   piu': nessuna corrispondenza scattava mai, nessun errore veniva alzato, e tutti
   i 28.715 titoli finivano con i soli link di ricerca costruiti dal titolo. Zero
   pagine store vere, zero siti ufficiali. */
async function idSiti(tok) {
  const righe = await igdb(tok, "website_types", "fields id,type; limit 100;");
  const m = {};
  for (const r of righe) m[r.type] = r.id;
  console.log(`tipi di sito noti a IGDB: ${righe.map((r) => r.type).sort().join(", ")}`);
  return m;
}

/* Un link di ricerca e' un ripiego: porta su una lista di risultati, non sul gioco.
   Quando IGDB ha la pagina vera si usa quella, e l'etichetta lo dice, cosi' si
   distingue a colpo d'occhio cosa si sta per aprire. */
function linkDi(gioco, piattaforme, tipo) {
  const out = [];
  const siti = gioco.websites || [];
  const di = (...nomi) => {
    for (const n of nomi) {
      const t = tipo[n];
      const s = t ? siti.find((x) => x.type === t) : null;
      if (s) return s;
    }
    return null;
  };
  const q = encodeURIComponent(gioco.name);

  const steam = di("Steam");
  if (steam) out.push({ k: "steam", u: steam.url, n: "Pagina Steam" });
  else if (piattaforme.includes("pc"))
    out.push({ k: "steam", u: `https://store.steampowered.com/search/?term=${q}`, n: "Cerca su Steam" });

  if (piattaforme.includes("ps5")) {
    const ps = di("Playstation", "PlayStation");
    if (ps) out.push({ k: "bag", u: ps.url, n: "Pagina PlayStation Store" });
    else out.push({ k: "bag", u: `https://store.playstation.com/it-it/search/${q}`, n: "Cerca su PlayStation Store" });
  }
  if (piattaforme.includes("switch2")) {
    const nin = di("Nintendo", "Nintendo eShop");
    if (nin) out.push({ k: "bag", u: nin.url, n: "Pagina Nintendo" });
    else out.push({ k: "bag", u: `https://www.nintendo.com/search/?q=${q}`, n: "Cerca su Nintendo" });
  }
  if (piattaforme.includes("xbox")) {
    const xb = di("Xbox");
    if (xb) out.push({ k: "bag", u: xb.url, n: "Pagina Xbox" });
    else out.push({ k: "bag", u: `https://www.xbox.com/it-IT/search/results/games?q=${q}`, n: "Cerca su Xbox" });
  }

  const uff = di("Official Website");
  if (uff) out.push({ k: "globe", u: uff.url, n: "Sito ufficiale" });
  else {
    const alt = di("Epic", "GOG", "Itch");
    if (alt) out.push({ k: "globe", u: alt.url, n: "Altro store" });
  }
  return out;
}

/* I generi IGDB sono in inglese e alcuni sono prolissi: si accorciano e si traducono. */
const GENERE_IT = {
  "Point-and-click": "Punta e clicca", "Fighting": "Picchiaduro", "Shooter": "Sparatutto",
  "Music": "Musicale", "Platform": "Platform", "Puzzle": "Puzzle", "Racing": "Corse",
  "Real Time Strategy (RTS)": "Strategia", "Role-playing (RPG)": "GDR", "Simulator": "Simulazione",
  "Sport": "Sport", "Strategy": "Strategia", "Turn-based strategy (TBS)": "Strategia a turni",
  "Tactical": "Tattico", "Hack and slash/Beat 'em up": "Azione", "Quiz/Trivia": "Quiz",
  "Pinball": "Flipper", "Adventure": "Avventura", "Indie": "Indie", "Arcade": "Arcade",
  "Visual Novel": "Visual novel", "Card & Board Game": "Carte e tavolo", "MOBA": "MOBA",
};

/* ---------------------------------------------------------------- voti
   Un solo metodo per tutte le classifiche (rivisto il 30/11/2026).

   IGDB ha due voti: quello della stampa (aggregated_rating, media delle testate)
   e quello dei giocatori (rating). La stampa e' piu' affidabile per singolo voto
   ma IGDB ne raccoglie poche, soprattutto per i giochi recenti; i giocatori
   votano molto di piu' e i voti continuano ad arrivare. Si usano tutti e due:
   ogni recensione della stampa vale K_STAMPA voti di giocatori, e il voto
   mostrato e' la media pesata.

   Per ordinare, il voto viene poi tirato verso la media con un peso fisso
   (media bayesiana): un 98 con tre voti non scavalca un 95 con migliaia di voti,
   ma un gioco con molte conferme sale presto. Niente esclusioni per data: un
   gioco appena uscito entra se i voti lo meritano (era il caso di GTA VI, tenuto
   fuori dalla vecchia regola dei 4 mesi). */
const K_STAMPA = 40;
/* Classifiche dei giochi usciti (settimana/mese/anno): contano solo le novita'.
   Un port (Elden Ring su Switch 2), una Complete Edition o un bundle portano con
   se' i voti del gioco originale e finirebbero primi come se fossero nuovi.
   Restano nel calendario col loro voto, ma con rp = 1 la classifica li salta.
   game_type IGDB: 1 DLC, 3 bundle, 5 mod, 10 edizione ampliata, 11 port,
   12 fork, 13 pacchetto, 14 aggiornamento. */
const TIPI_RIEDIZIONE = new Set([1, 3, 5, 10, 11, 12, 13, 14]);
function riedizione(g) {
  const gi = g._gioco || {};
  if (TIPI_RIEDIZIONE.has(typeof gi.game_type === "object" ? gi.game_type?.id : gi.game_type)) return true;
  /* Stesso gioco uscito prima altrove: la data qui e' quella di una nuova console. */
  if (gi.first_release_date && g.date) {
    const primo = new Date(gi.first_release_date * 1000).toISOString().slice(0, 10);
    if (iso(addDays(primo, 60)) < g.date) return true;
  }
  return false;
}
const VOTI_MINIMI = 20;          // peso minimo: 1 recensione oppure 20 giocatori
const PRIOR_RECENTI = 80;        // prudenza per settimana/mese/anno: pari a 2 recensioni
const MEDIA_RECENTI = 75;        // media di riferimento per quelle classifiche

function pesiVoto(g) {
  const nc = g && g.aggregated_rating ? g.aggregated_rating_count || 0 : 0;
  const nu = g && g.rating ? g.rating_count || 0 : 0;
  const peso = K_STAMPA * nc + nu;
  const media = peso ? (K_STAMPA * nc * (g.aggregated_rating || 0) + nu * (g.rating || 0)) / peso : 0;
  return { nc, nu, peso, media };
}
const ordineBayes = (v, prior, mediaRif) => (v.peso * v.media + prior * mediaRif) / (v.peso + prior);

function votoDi(gioco) {
  const v = pesiVoto(gioco);
  if (v.peso < VOTI_MINIMI) return {};
  return {
    score: Math.round(v.media), scoreN: v.nc, scoreU: v.nu,
    scoreKind: v.nc && v.nu ? "misto" : v.nc ? "stampa" : "utenti",
    rk: Math.round(ordineBayes(v, PRIOR_RECENTI, MEDIA_RECENTI) * 100) / 100,
  };
}

/* Quanta attesa c'e' attorno a un gioco. IGDB ha dismesso `follows`: oggi quel
   campo arriva vuoto su tutto il catalogo, e un percentile calcolato su una colonna
   di zeri ordina a caso - era il motivo per cui GTA VI finiva sotto a titoli ignoti.
   Restano due fonti vive, con scale e coperture diverse:
     popularity_primitives   "Want to Play" e "Visits": precise, ma solo sui titoli noti
     games.hypes             quanti utenti IGDB hanno segnato il gioco fra gli attesi
   Si fondono per rango, non per valore: ogni segnale diventa un percentile fra i
   giochi che quel segnale copre, e si tiene il piu' alto. Cosi' scale incompatibili
   non si sommano a vanvera, e un titolo coperto da una sola fonte non viene punito. */
const POP_TIPI = { 2: "Want to Play", 1: "Visits", 3: "Playing", 5: "24hr Peak Players" };

/* La popolarita' si chiede per i titoli che servono, non si scarica a classifica
   globale. Scaricarla a classifica voleva dire fissare un tetto e sperare che i
   propri titoli ci stessero dentro: a 10.000 tutti e quattro i tipi lo toccavano
   esatto, alzato a 60.000 tre su quattro lo toccavano ancora. Era il tetto a
   decidere la copertura, e fuori restavano i titoli sconosciuti — cioe' proprio
   quelli che "Segnalati" esiste per scovare. Chiesti per id, i quattro tipi
   arrivano in una sola passata e la copertura e' esatta per costruzione.
   Cento id per richiesta: quattro tipi fanno al massimo 400 righe, sotto il
   limite di 500 per pagina, quindi nessuna risposta puo' restare tagliata. */
const POP_LOTTO = 100;

async function popolarita(tok, ids) {
  const tipi = Object.keys(POP_TIPI).join(",");
  const out = new Map();
  const conta = {};
  for (let i = 0; i < ids.length; i += POP_LOTTO) {
    const lotto = ids.slice(i, i + POP_LOTTO);
    const page = await igdb(tok, "popularity_primitives",
      `fields game_id,value,popularity_type;
       where popularity_type = (${tipi}) & game_id = (${lotto.join(",")});
       limit 500;`);
    if (page.length >= 500)
      console.warn(`ATTENZIONE: lotto di popolarita' pieno a 500 righe, qualcosa e' stato tagliato.`);
    for (const r of page) {
      if (!out.has(r.game_id)) out.set(r.game_id, {});
      out.get(r.game_id)[r.popularity_type] = r.value;
      conta[r.popularity_type] = (conta[r.popularity_type] || 0) + 1;
    }
  }
  for (const [t, n] of Object.entries(conta))
    console.log(`popolarita "${POP_TIPI[t]}": ${n} titoli su ${ids.length} richiesti`);
  return out;
}

/* Dal rango alla grandezza.

   L'attesa era il percentile del titolo dentro il gruppo. Un percentile dice la
   posizione in fila, non di quanto si e' indietro, e su una distribuzione a coda
   lunga come questa le due cose divergono brutalmente: il catalogo e' fatto di
   pochi giganti e di migliaia di titoli ignoti, quindi "piu' atteso del 91% delle
   uscite" si ottiene con un Want to Play 36 volte piu' basso di quello di GTA VI.
   Era il caso di "Haunted by Femboy" a 91 e di "Your Boyfriend" a 95: numeri non
   sbagliati come rango, ma che a chi legge dicono una cosa falsa.

   Si misura invece la grandezza, su scala logaritmica perche' i valori coprono
   quattro ordini di grandezza e su scala lineare tutto cio' che non e' GTA
   finirebbe schiacciato a zero. La coda bassa si taglia al 5o percentile: un
   singolo valore minuscolo allungherebbe la scala e spingerebbe in basso tutti
   gli altri. Resta una scala relativa al gruppo, quindi continua ad auto-regolarsi
   fra un novembre pieno di uscite e un febbraio deserto. */
function scalaLog(gruppo, leggi) {
  const v = gruppo.map(leggi).filter((x) => x > 0).sort((a, b) => a - b);
  if (v.length < 2) return null;
  const min = Math.log(v[Math.floor(v.length * 0.05)]);
  const max = Math.log(v[v.length - 1]);
  if (!(max > min)) return null;
  return (x) => (x > 0
    ? Math.max(0, Math.min(100, Math.round(((Math.log(x) - min) / (max - min)) * 100)))
    : 0);
}

function punteggia(gruppo) {
  /* Solo segnali di desiderio di giocare. Non ci entrano:
       "Playing"  misura quanto un gioco e' vivo adesso, non quanto e' atteso;
       "Visits"   conta chi apre la scheda, cioe' curiosita'.
     Visits era dentro, ed e' stato un errore grosso: un titolo con un nome
     assurdo raccoglie visite proprio perche' fa ridere. "Fart Together" aveva un
     Want to Play 240 volte piu' basso di GTA VI ma visite solo 2,4 volte piu'
     basse, e arrivava a 100 come GTA VI. Chi guarda una scheda per curiosita'
     non sta aspettando il gioco. */
  const segnali = [(g) => g._pop?.[2] || 0, (g) => g.hypes || 0];
  for (const leggi of segnali) {
    const scala = scalaLog(gruppo, leggi);
    if (!scala) continue;
    /* Fra due segnali che misurano la stessa cosa si tiene il piu' generoso:
       un titolo coperto da una sola fonte non va punito per cio' che manca. */
    for (const g of gruppo) {
      const p = scala(leggi(g));
      if (p > g.hype) g.hype = p;
    }
  }
}

/* Quale numero si segue nel tempo per un dato gioco, nei "Segnalati". Per un
   titolo non ancora uscito l'unica cosa misurabile e' l'attesa; per uno uscito
   conta quanta gente ci sta giocando davvero. Sono grandezze diverse, quindi il
   punto storico porta con se' l'id della metrica: senza quello, il giorno
   dell'uscita il confronto passerebbe da "quanti lo vogliono" a "quanti ci
   giocano" e produrrebbe un'impennata inventata. Chi confronta usa solo punti
   con la stessa metrica.
     Qui "Visits" resta ammesso: in questa sezione si misura il movimento di
   attenzione, non il livello di attesa, e per un titolo appena uscito e' spesso
   l'unico segnale che si muove. */
function metrica(g, uscito) {
  const p = g._pop || {};
  const scelte = uscito ? [3, 5, 1] : [2, 1];
  for (const m of scelte) if (p[m]) return { m, v: p[m] };
  return { m: 0, v: g.hypes || 0 };
}

/* Il punteggio si calcola separatamente fra non-usciti e usciti: una scala
   costruita su tutto il catalogo mescolerebbe l'attesa per cio' che deve arrivare
   con il residuo di cio' che e' gia' uscito. */
function assegnaAttesa(giochi) {
  for (const g of giochi) g.hype = 0;
  punteggia(giochi.filter((g) => !g.date || g.date >= OGGI));
  punteggia(giochi.filter((g) => g.date && g.date < OGGI));
}

/* ------------------------------------------------------------------ main */

async function main() {
  const tok = await token();
  const tipoSito = await idSiti(tok);
  const temiEsclusi = await idTemiEsclusi(tok);
  const plat = await idPiattaforme(tok);
  const idToKey = Object.fromEntries(Object.entries(plat).map(([k, v]) => [v, k]));
  const ids = Object.values(plat).join(",");
  console.log("Piattaforme:", plat);

  const da = ts(addDays(oggi, -GIORNI_INDIETRO));
  const a = ts(addDays(oggi, GIORNI_AVANTI));

  const campi = [
    "date", "date_format", "platform",
    "game.id", "game.name", "game.hypes", "game.cover.image_id",
    "game.websites.url", "game.websites.type",
    "game.genres.name", "game.themes",
    /* aggregated_rating = media della stampa raccolta da IGDB, su 100.
       rating = voto degli utenti IGDB: usato solo come ripiego, e dichiarato come tale. */
    "game.aggregated_rating", "game.aggregated_rating_count",
    "game.rating", "game.rating_count",
    /* Per riconoscere le riedizioni nelle classifiche dei giochi usciti. */
    "game.game_type", "game.first_release_date",
  ].join(",");

  const righe = await paginato(tok, "release_dates", campi,
    `platform = (${ids}) & date >= ${da} & date <= ${a}`);
  console.log(`release_dates scaricate: ${righe.length}`);

  /* Titoli senza alcuna data annunciata: non compaiono fra le release_dates,
     ma sono proprio quelli della sezione "date da definire". */
  const senzaData = await paginato(tok, "games",
    "id,name,hypes,cover.image_id,websites.url,websites.type,platforms,themes",
    `platforms = (${ids}) & first_release_date = null & hypes > 10`, 3000);
  console.log(`titoli senza data: ${senzaData.length}`);

  /* Un gioco ha una riga per piattaforma e a volte per regione: si accorpa,
     tenendo la data più precisa e, a parità, la più vicina. */
  const perGioco = new Map();
  let esclusi = 0;
  for (const r of righe) {
    if (!r.game || !r.game.name) continue;
    if (escluso(r.game, temiEsclusi)) { esclusi++; continue; }
    const key = r.game.id;
    const piatt = idToKey[r.platform];
    if (!piatt) continue;
    const d = r.date ? new Date(r.date * 1000) : null;
    let g = perGioco.get(key);
    if (!g) {
      g = { igdb: key, t: r.game.name, hypes: r.game.hypes || 0, plat: [],
            cov: r.game.cover?.image_id || null,
            _cat: 99, _d: null, _siti: r.game.websites || [], _gioco: r.game };
      perGioco.set(key, g);
    }
    if (!g.plat.includes(piatt)) g.plat.push(piatt);
    /* Nessun date_format: la data e' inutilizzabile come giorno esatto, si
       degrada a "da definire" invece di inventare una precisione che non c'e'. */
    const cat = r.date_format ?? 7;
    if (cat < g._cat || (cat === g._cat && d && (!g._d || d < g._d))) { g._cat = cat; g._d = d; }
  }
  for (const s of senzaData) {
    if (perGioco.has(s.id)) continue;
    if (escluso(s, temiEsclusi)) { esclusi++; continue; }
    const piatt = (s.platforms || []).map((p) => idToKey[p]).filter(Boolean);
    if (!piatt.length) continue;
    perGioco.set(s.id, { igdb: s.id, t: s.name, hypes: s.hypes || 0, plat: piatt,
                         cov: s.cover?.image_id || null,
                         _cat: 7, _d: null, _siti: s.websites || [], _gioco: s });
  }

  const giochi = [...perGioco.values()];
  if (temiEsclusi.size) console.log(`righe escluse per tema: ${esclusi}`);
  const pop = await popolarita(tok, giochi.map((g) => g.igdb));
  for (const g of giochi) {
    g.plat.sort((a, b) => ORDINE_PIATT.indexOf(a) - ORDINE_PIATT.indexOf(b));
    if (g._cat === 0 && g._d) g.date = iso(g._d);
    else g.vague = etichettaVaga(g._cat, g._d);
    g.links = linkDi({ name: g.t, websites: g._siti }, g.plat, tipoSito);
    g.genres = (g._gioco?.genres || []).map((x) => GENERE_IT[x.name] || x.name).filter(Boolean);
    Object.assign(g, votoDi(g._gioco));
    if (g.score && riedizione(g)) g.rp = 1;
    g._pop = pop.get(g.igdb);
  }
  assegnaAttesa(giochi);

  /* La taratura dell'attesa si giudica guardando chi finisce in cima: una scala
     plausibile in astratto puo' mettere primo un titolo ridicolo. */
  {
    const fut = giochi.filter((g) => !g.date || g.date >= OGGI);
    const cima = [...fut].sort((a, b) => b.hype - a.hype).slice(0, 12);
    console.log(`attesa: ${fut.filter((g) => g.hype === 0).length} futuri a zero su ${fut.length}`);
    console.log("attesa, i primi 12: " + cima.map((g) => `${g.hype} ${g.t}`).join(" | "));
  }

  /* ---------- i 50 di sempre, su qualsiasi console ----------
     Nessun filtro di piattaforma: restringerla alle quattro del sito taglierebbe
     meta' dei classici. game_type = 0 tiene fuori DLC, espansioni, port e
     riedizioni, che altrimenti occupano la classifica con doppioni.

     Voto: stampa + giocatori col metodo descritto sopra (pesiVoto). Candidati:
     gia' usciti e con almeno 100 voti dei giocatori: taglia le schede con voti
     della stampa attribuiti per errore (un "The Witness" del 1983) e i titoli di
     nicchia con pochi voti entusiasti. Ordine a media bayesiana con peso PRIOR_SEMPRE
     verso la media dei candidati. Taratura provata su IGDB il 30/11/2026. */
  const PRIOR_SEMPRE = 50;
  const adesso = Math.floor(Date.now() / 1000);
  const candidati = [];
  for (let offset = 0; offset < 8000; offset += 500) {
    const page = await igdb(tok, "games",
      `fields name,rating,rating_count,aggregated_rating,aggregated_rating_count,first_release_date,genres.name,platforms.name,cover.image_id,themes;
       where game_type = 0 & version_parent = null & first_release_date != null & first_release_date < ${adesso}
         & rating_count >= 100;
       sort id asc; limit 500; offset ${offset};`);
    candidati.push(...page.filter((g) => !escluso(g, temiEsclusi)));
    if (page.length < 500) break;
  }
  const pesati = candidati.map((g) => ({ g, v: pesiVoto(g) })).filter((x) => x.v.peso > 0);
  const pesoTot = pesati.reduce((a, x) => a + x.v.peso, 0);
  const mediaGen = pesati.reduce((a, x) => a + x.v.media * x.v.peso, 0) / (pesoTot || 1);
  for (const x of pesati) x.o = ordineBayes(x.v, PRIOR_SEMPRE, mediaGen);
  const diSempre = pesati.sort((a, b) => b.o - a.o).slice(0, 50);
  const allTime = diSempre.map(({ g, v }) => ({
    t: g.name,
    cov: g.cover?.image_id || null,
    score: Math.round(v.media),
    scoreN: v.nc,
    scoreU: v.nu,
    /* IGDB scrive "PC (Microsoft Windows)", "Super Nintendo Entertainment System
       (SNES)" e simili: la parte fra parentesi e' una precisazione che in una riga
       di classifica occupa spazio senza aggiungere niente. */
    platName: (g.platforms || []).slice(0, 2)
      .map((p) => p.name.replace(/\s*\([^)]*\)\s*$/, "")).join(" \u00b7 ") || "\u2014",
    year: g.first_release_date ? new Date(g.first_release_date * 1000).getUTCFullYear() : null,
    genres: (g.genres || []).map((x) => GENERE_IT[x.name] || x.name),
  }));
  console.log(`di sempre: ${allTime.length} titoli su ${candidati.length} candidati, ` +
              `da ${allTime[0]?.score} a ${allTime.at(-1)?.score}, media generale ${mediaGen.toFixed(1)}`);

  /* Il data.json del giro precedente serve a riconoscere gli slittamenti. */
  let prec = null;
  if (existsSync(DATA)) {
    try { prec = JSON.parse(await readFile(DATA, "utf8")); } catch { prec = null; }
  }

  /* ------- storico: si legge, si accoda, non si riscrive mai da capo ------- */
  let storico = {};
  if (existsSync(HIST)) {
    try { storico = JSON.parse(await readFile(HIST, "utf8")); }
    catch (e) { throw new Error(`history.json illeggibile, mi fermo per non perderlo: ${e.message}`); }
  }
  const limite = iso(addDays(oggi, -STORICO_GIORNI));
  /* Un titolo resta seguito per questi giorni dopo l'uscita: e' la finestra in cui
     un gioco sconosciuto puo' impennarsi e la sezione "Segnalati" ha senso. Oltre,
     non e' piu' una novita' e la serie viene potata. */
  const DOPO_USCITA = 120;
  const sogliaUscita = iso(addDays(oggi, -DOPO_USCITA));
  const seguito = (g) => !g.date || g.date >= sogliaUscita;
  let nuovi = 0;
  for (const g of giochi) {
    if (!seguito(g)) continue;
    const uscito = !!(g.date && g.date < OGGI);
    const { m, v } = metrica(g, uscito);
    const k = String(g.igdb);
    const serie = storico[k] || (storico[k] = []);
    const ultimo = serie[serie.length - 1];
    if (ultimo && ultimo.d === OGGI) { ultimo.f = v; ultimo.m = m; }
    else { serie.push({ d: OGGI, f: v, m }); nuovi++; }
    while (serie.length && serie[0].d < limite) serie.shift();
  }
  /* Potatura: via le serie dei titoli spariti dal listino o usciti da troppo. */
  const vivi = new Set(giochi.filter(seguito).map((g) => String(g.igdb)));
  for (const k of Object.keys(storico)) if (!vivi.has(k)) delete storico[k];

  /* --------- data.json: solo i campi che servono alla pagina --------- */
  const uscita = {
    generated: OGGI,
    source: "IGDB",
    allTime,
    allTimeSource: "IGDB, stampa (1 recensione = 40 voti) + giocatori, ordine a media bayesiana",
    games: giochi.map((g) => {
      const o = { igdb: g.igdb, t: g.t, plat: g.plat, hype: g.hype, links: g.links };
      if (g.cov) o.cov = g.cov;
      if (g.date) o.date = g.date; else o.vague = g.vague;
      if (g.genres?.length) o.genres = g.genres;
      if (g.score) { o.score = g.score; o.scoreN = g.scoreN; o.scoreU = g.scoreU; o.scoreKind = g.scoreKind; o.rk = g.rk; if (g.rp) o.rp = 1; }
      return o;
    }),
  };

  /* Lo slittamento si ricava confrontando con la data del giro precedente:
     l'unico punto in cui questo dato esiste.

     Prima veniva scritto solo il giorno della scoperta: il giro dopo la data
     vecchia e quella nuova coincidevano, il confronto non trovava niente e il
     segno spariva. Ogni giorno restavano visibili soltanto gli slittamenti delle
     ultime 24 ore — il 10 novembre erano 14, mentre in tredici giorni ne erano
     stati scoperti molti di piu'. Ora lo slittamento si eredita da un giro
     all'altro, con la data della scoperta, e resta per SLITTAMENTO_GIORNI. */
  /* cambi.json: cosa e' cambiato in questo giro, per gli avvisi via mail.
     "sposta" = la data c'era ed e' diversa; "fissa" = prima era vaga o da
     definire e ora c'e' un giorno preciso. */
  const cambi = { generated: OGGI, uscite: uscita.games.filter((g) => g.date === OGGI).map((g) => g.igdb), date: [] };
  if (prec) {
    const vecchi = new Map((prec.games || []).map((g) => [g.igdb, g]));
    for (const g of uscita.games) {
      const v = vecchi.get(g.igdb);
      if (!v || !g.date) continue;
      if (v.date && v.date !== g.date) cambi.date.push({ igdb: g.igdb, tipo: "sposta", da: v.date, a: g.date });
      else if (!v.date) cambi.date.push({ igdb: g.igdb, tipo: "fissa", da: v.vague || null, a: g.date });
    }
    const scade = iso(addDays(oggi, -SLITTAMENTO_GIORNI));
    let scoperti = 0, ereditati = 0;
    for (const g of uscita.games) {
      const v = vecchi.get(g.igdb);
      if (!v || !g.date) continue;
      if (v.date && v.date !== g.date) {
        g.was = v.date; g.wasOn = OGGI; scoperti++;
      } else if (v.was && v.was !== g.date) {
        const quando = v.wasOn || prec.generated || OGGI;
        if (quando >= scade) { g.was = v.was; g.wasOn = quando; ereditati++; }
      }
    }
    console.log(`slittamenti: ${scoperti} nuovi, ${ereditati} ancora visibili dai giri precedenti`);
  }

  await writeFile(DATA, JSON.stringify(uscita));
  await writeFile(HIST, JSON.stringify(storico));
  await writeFile(SEGN, JSON.stringify(calcolaSegnalati(uscita.games, storico, OGGI)));
  await writeFile(CAMBI, JSON.stringify(cambi));
  await writeFile(ICS, calendarioIcs(uscita.games, OGGI));
  await writeFile(path.join(ROOT, "uscite.json"), JSON.stringify(usciteLeggere(uscita.games, OGGI)));
  console.log(`cambi: ${cambi.uscite.length} uscite oggi, ${cambi.date.length} date cambiate o fissate`);
  console.log(`data.json: ${uscita.games.length} titoli`);
  console.log(`history.json: ${Object.keys(storico).length} serie, ${nuovi} punti nuovi`);
}

main().catch((e) => { console.error(e); process.exit(1); });
