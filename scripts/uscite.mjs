/**
 * Playrain — uscite.json: le uscite di rilievo attorno a oggi, in piccolo.
 *
 * Serve al kit per creator (creator.html) e al widget da incorporare
 * (widget.html). data.json pesa vari MB: un widget su un sito altrui non deve
 * scaricarlo a ogni visita. Qui ci sono solo i giochi con un minimo di attesa,
 * da 40 giorni fa a 75 giorni avanti, e solo i campi che servono.
 */
const addGiorni = (s, n) => new Date(Date.parse(s + "T00:00:00Z") + n * 86400000).toISOString().slice(0, 10);

export function usciteLeggere(giochi, oggi, { prima = 40, dopo = 75, attesaMin = 10 } = {}) {
  const da = addGiorni(oggi, -prima), a = addGiorni(oggi, dopo);
  const lista = giochi
    .filter((g) => g.date && g.date >= da && g.date <= a && (g.hype || 0) >= attesaMin)
    .map((g) => {
      const o = { igdb: g.igdb, t: g.t, date: g.date, plat: g.plat, hype: g.hype || 0 };
      if (g.cov) o.cov = g.cov;
      return o;
    })
    .sort((x, y) => x.date.localeCompare(y.date) || y.hype - x.hype);
  return { generated: oggi, da, a, games: lista };
}
