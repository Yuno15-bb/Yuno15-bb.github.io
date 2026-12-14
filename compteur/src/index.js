// Compteur de visites du portfolio.
// Dylan, 14/12 : « on ne peut pas le construire nous meme ? ce n'est pas un prog compliqué a
// faire ». Plausible et Umami ne mesurent pas le temps passé sur chaque page sans serveur
// payant ; Counterscale (gratuit, sur Cloudflare) ne le mesure pas du tout.
//
// Deux portes :
//   POST /m  les pages du site envoient chaque passage (script en tête de Base.astro) ;
//   GET  /   le tableau privé, protégé par mot de passe.
//
// Conditions CNIL pour se passer du bandeau cookies (mesure d'audience exemptée) : aucune
// adresse IP gardée, aucun cookie, un numéro de visite qui meurt avec l'onglet, rien de
// partagé avec un tiers, et tout passage effacé au bout de 25 mois (`scheduled`).

const ROBOTS = /bot|crawl|spider|slurp|headless|lighthouse|pagespeed|preview|facebookexternalhit|embedly|whatsapp|telegram|discord|skype|curl|wget|python|node-fetch|axios|go-http|java\//i;
const ID = /^[a-z0-9]{8,32}$/;
const DUREE_MAX = 2 * 3600e3; // au-delà, c'est un onglet oublié, pas une lecture
const MAJ_MAX = 6 * 3600e3; // une page vue ne se met plus à jour six heures après l'arrivée
const GARDE = 25 * 30.44 * 864e5; // 25 mois, la limite CNIL

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (url.pathname === '/m') return req.method === 'POST' ? recevoir(req, env) : new Response(null, { status: 405 });
    if (url.pathname === '/') return tableau(req, env, url);
    return new Response('Introuvable', { status: 404 });
  },
  async scheduled(_evenement, env) {
    await env.DB.prepare('DELETE FROM vues WHERE debut < ?').bind(Date.now() - GARDE).run();
  },
};

// ─── Réception d'un passage ───────────────────────────────────────────────────────────
// Le même message sert à l'arrivée (ms = 0) puis à chaque mise à jour du temps passé :
// la ligne est créée une fois, puis seule sa durée grandit. Réponse toujours vide : le
// navigateur n'en fait rien, et un refus ne doit rien apprendre à celui qui essaie.
async function recevoir(req, env) {
  const vide = new Response(null, { status: 204 });
  if (!env.ORIGINES.split(',').includes(req.headers.get('Origin') || '')) return vide;
  if (ROBOTS.test(req.headers.get('User-Agent') || '')) return vide;
  let d;
  try { d = JSON.parse(await req.text()); } catch { return vide; }
  if (!d || !ID.test(d.id) || !ID.test(d.s)) return vide;
  const page = String(d.p || '').split(/[?#]/)[0].slice(0, 200);
  if (!page.startsWith('/')) return vide;
  const provenance = String(d.r || '').toLowerCase().replace(/^www\./, '').slice(0, 100);
  if (provenance && !/^[a-z0-9.-]+$/.test(provenance)) return vide;
  const ms = Math.min(Math.max(0, Math.round(Number(d.ms) || 0)), DUREE_MAX);
  const largeur = Number(d.w) || 0;
  const appareil = !largeur ? '' : largeur < 768 ? 'téléphone' : largeur < 1100 ? 'tablette' : 'ordinateur';
  const pays = (req.cf && req.cf.country) || '';
  const maintenant = Date.now();
  await env.DB.prepare(
    `INSERT INTO vues (id, visite, page, provenance, appareil, pays, debut, duree)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
     ON CONFLICT (id) DO UPDATE SET duree = MAX(duree, excluded.duree)
     WHERE vues.debut > ?9 AND vues.visite = excluded.visite`,
  ).bind(d.id, d.s, page, provenance, appareil, pays, maintenant, ms, maintenant - MAJ_MAX).run();
  return vide;
}

// ─── Tableau privé ────────────────────────────────────────────────────────────────────
function autorise(req, env) {
  const entete = req.headers.get('Authorization') || '';
  if (!entete.startsWith('Basic ') || !env.MOT_DE_PASSE) return false;
  let mdp;
  try { mdp = atob(entete.slice(6)).split(':').slice(1).join(':'); } catch { return false; }
  const a = new TextEncoder().encode(mdp);
  const b = new TextEncoder().encode(env.MOT_DE_PASSE);
  return a.length === b.length && crypto.subtle.timingSafeEqual(a, b);
}

const PERIODES = [[7, '7 jours'], [30, '30 jours'], [90, '3 mois'], [365, '12 mois']];
// La clé de regroupement du graphe : un jour, la semaine (son lundi) ou le mois, heure de Paris.
const CLE = {
  jour: `date(debut / 1000, 'unixepoch', ?1)`,
  semaine: `date(debut / 1000, 'unixepoch', ?1, 'weekday 0', '-6 days')`,
  mois: `strftime('%Y-%m', debut / 1000, 'unixepoch', ?1)`,
};

async function tableau(req, env, url) {
  if (!autorise(req, env)) {
    return new Response('Mot de passe demandé.', {
      status: 401,
      headers: { 'WWW-Authenticate': 'Basic realm="Compteur du portfolio", charset="UTF-8"', 'Cache-Control': 'no-store' },
    });
  }
  const jours = PERIODES.some(([j]) => j === Number(url.searchParams.get('j'))) ? Number(url.searchParams.get('j')) : 30;
  const pas = jours <= 30 ? 'jour' : jours <= 90 ? 'semaine' : 'mois';
  const heures = decalageParis();
  const decalage = `${heures >= 0 ? '+' : ''}${heures} hours`;
  const aujourdhui = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Paris' }).format(new Date());
  // « 7 jours » = aujourd'hui et les six jours d'avant, comptés depuis minuit à Paris.
  const depuis = Date.parse(`${aujourdhui}T00:00:00Z`) - heures * 3600e3 - (jours - 1) * 864e5;

  const q = (sql, ...valeurs) => env.DB.prepare(sql).bind(...valeurs);
  const [totaux, pages, parCase, provenances, avecProvenance, pays, appareils] = (await env.DB.batch([
    q(`SELECT COUNT(*) AS vues, COUNT(DISTINCT visite) AS visites, COALESCE(SUM(duree), 0) AS temps FROM vues WHERE debut >= ?1`, depuis),
    q(`SELECT page, COUNT(*) AS vues, AVG(duree) AS moyen FROM vues WHERE debut >= ?1 GROUP BY page ORDER BY moyen DESC LIMIT 30`, depuis),
    q(`SELECT ${CLE[pas]} AS cle, COUNT(DISTINCT visite) AS visites FROM vues WHERE debut >= ?2 GROUP BY cle`, decalage, depuis),
    q(`SELECT provenance AS nom, COUNT(DISTINCT visite) AS n FROM vues WHERE debut >= ?1 AND provenance <> '' GROUP BY provenance ORDER BY n DESC LIMIT 8`, depuis),
    q(`SELECT COUNT(DISTINCT visite) AS n FROM vues WHERE debut >= ?1 AND provenance <> ''`, depuis),
    q(`SELECT pays AS nom, COUNT(DISTINCT visite) AS n FROM vues WHERE debut >= ?1 GROUP BY pays ORDER BY n DESC LIMIT 8`, depuis),
    q(`SELECT appareil AS nom, COUNT(DISTINCT visite) AS n FROM vues WHERE debut >= ?1 GROUP BY appareil ORDER BY n DESC`, depuis),
  ])).map((r) => r.results);

  const t = totaux[0];
  const valeurs = new Map(parCase.map((r) => [r.cle, r.visites]));
  const graphe = cases(pas, jours, aujourdhui).map((cle) => ({ cle, n: valeurs.get(cle) || 0 }));
  const directes = t.visites - (avecProvenance[0]?.n || 0);
  const nomsPays = nommeurDePays();

  const html = gabarit({
    jours,
    tuiles: [
      ['Visites', nombre(t.visites)],
      ['Pages vues', nombre(t.vues)],
      ['Temps moyen par visite', t.visites ? duree(t.temps / t.visites) : '—'],
      ['Pages par visite', t.visites ? (t.vues / t.visites).toLocaleString('fr-FR', { maximumFractionDigits: 1 }) : '—'],
    ],
    graphe: { pas, barres: graphe },
    pages,
    listes: [
      ["D'où ils arrivent", [...(directes > 0 ? [{ nom: 'Accès direct ou lien privé', n: directes }] : []), ...provenances].sort((a, b) => b.n - a.n)],
      ['Pays', pays.map((p) => ({ nom: nomsPays(p.nom), n: p.n }))],
      ['Appareil', appareils.map((a) => ({ nom: a.nom || 'inconnu', n: a.n }))],
    ],
    vide: !t.visites,
  });
  return new Response(html, {
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Robots-Tag': 'noindex, nofollow',
      'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'",
      'Referrer-Policy': 'no-referrer',
    },
  });
}

// Décalage de Paris sur l'heure universelle, en heures (1 l'hiver, 2 l'été).
function decalageParis() {
  try {
    const nom = new Intl.DateTimeFormat('en-US', { timeZone: 'Europe/Paris', timeZoneName: 'shortOffset' })
      .formatToParts(new Date()).find((p) => p.type === 'timeZoneName').value;
    const h = parseInt(nom.replace('GMT', '') || '0', 10);
    return Number.isFinite(h) ? h : 1;
  } catch { return 1; }
}

// Toutes les cases du graphe, vides comprises : un jour sans visite reste visible.
function cases(pas, jours, aujourdhui) {
  const jour = Date.parse(`${aujourdhui}T00:00:00Z`);
  const iso = (ms) => new Date(ms).toISOString();
  const liste = [];
  if (pas === 'mois') {
    const d = new Date(jour);
    for (let i = 12; i >= 0; i--) liste.push(iso(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - i, 1)).slice(0, 7));
  } else if (pas === 'semaine') {
    const lundi = jour - ((new Date(jour).getUTCDay() + 6) % 7) * 864e5;
    for (let i = 12; i >= 0; i--) liste.push(iso(lundi - i * 7 * 864e5).slice(0, 10));
  } else {
    for (let i = jours - 1; i >= 0; i--) liste.push(iso(jour - i * 864e5).slice(0, 10));
  }
  return liste;
}

function nommeurDePays() {
  let noms;
  try { noms = new Intl.DisplayNames(['fr'], { type: 'region' }); } catch { noms = null; }
  return (code) => {
    if (!code || code === 'XX') return 'inconnu';
    if (code === 'T1') return 'réseau Tor';
    try { return (noms && noms.of(code)) || code; } catch { return code; }
  };
}

const nombre = (n) => Number(n || 0).toLocaleString('fr-FR');
function duree(ms) {
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s} s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} min ${String(s % 60).padStart(2, '0')} s`;
  return `${Math.floor(m / 60)} h ${String(m % 60).padStart(2, '0')} min`;
}
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

// « /fr/projects/greymatter/ » devient « greymatter · fr » ; « /en/ » devient « Accueil · en ».
function nomDePage(chemin) {
  const morceaux = chemin.split('/').filter(Boolean);
  if (morceaux.length === 1) return `Accueil · ${morceaux[0]}`;
  if (morceaux[1] === 'projects' && morceaux[2]) return `${morceaux[2]} · ${morceaux[0]}`;
  return chemin;
}

function etiquette(pas, cle, long = false) {
  const d = new Date(`${pas === 'mois' ? `${cle}-01` : cle}T00:00:00Z`);
  if (pas === 'mois') return d.toLocaleDateString('fr-FR', { month: long ? 'long' : 'short', year: 'numeric', timeZone: 'UTC' });
  const texte = d.toLocaleDateString('fr-FR', { day: 'numeric', month: long ? 'long' : 'short', timeZone: 'UTC' });
  return pas === 'semaine' ? `sem. du ${texte}` : texte;
}

// ─── La page ──────────────────────────────────────────────────────────────────────────
function gabarit({ jours, tuiles, graphe, pages, listes, vide }) {
  const max = Math.max(1, ...graphe.barres.map((b) => b.n));
  const nb = graphe.barres.length;
  const unite = { jour: 'jour', semaine: 'semaine', mois: 'mois' }[graphe.pas];
  const barres = graphe.barres.map((b, i) => {
    const bord = i < nb * 0.2 ? ' g' : i >= nb * 0.8 ? ' d' : '';
    const texte = `${etiquette(graphe.pas, b.cle, true)} · ${b.n} visite${b.n > 1 ? 's' : ''}`;
    return `<div class="col${bord}" data-tip="${esc(texte)}"><i style="height:${((b.n / max) * 100).toFixed(1)}%"></i></div>`;
  }).join('');
  const maxMoyen = Math.max(1, ...pages.map((p) => p.moyen));
  const lignesPages = pages.map((p) => `
        <tr>
          <th scope="row">${esc(nomDePage(p.page))}</th>
          <td class="n">${nombre(p.vues)}</td>
          <td class="temps"><span class="jauge"><i style="width:${((p.moyen / maxMoyen) * 100).toFixed(1)}%"></i></span><span class="n">${duree(p.moyen)}</span></td>
        </tr>`).join('');
  const blocsListes = listes.map(([titre, elements]) => `
      <section class="carte">
        <h2>${esc(titre)}</h2>
        ${elements.length ? `<ol class="liste">${elements.map((e) => `<li><span>${esc(e.nom)}</span><span class="n">${nombre(e.n)}</span></li>`).join('')}</ol>` : '<p class="discret">Rien encore.</p>'}
      </section>`).join('');

  return `<!doctype html>
<html lang="fr">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<title>Compteur du portfolio</title>
<style>
  :root {
    color-scheme: light dark;
    --fond: #f5f5f7; --carte: #ffffff; --encre: #1d1d1f; --encre-2: #6e6e73; --ligne: rgba(0, 0, 0, .08);
    --accent: #0071e3; --piste: rgba(0, 0, 0, .06); --verre: rgba(245, 245, 247, .72);
    /* Échelle d'espacement : 2 · 4 · 8 · 12 · 16 · 20 · 24 · 32 · 40 · 48. */
    --e2: 2px; --e4: 4px; --e8: 8px; --e12: 12px; --e16: 16px; --e20: 20px; --e24: 24px; --e32: 32px; --e40: 40px; --e48: 48px;
    --rythme: var(--e24); /* l'écart entre deux blocs de la page, réglé à un seul endroit */
    --gouttiere: var(--e16);
  }
  @media (prefers-color-scheme: dark) {
    :root:not([data-theme="light"]) {
      --fond: #000000; --carte: #1c1c1e; --encre: #f5f5f7; --encre-2: #98989d; --ligne: rgba(255, 255, 255, .1);
      --accent: #2997ff; --piste: rgba(255, 255, 255, .08); --verre: rgba(0, 0, 0, .6);
    }
  }
  @media (min-width: 720px) { :root { --gouttiere: var(--e24); } }
  * { box-sizing: border-box; }
  body { margin: 0; background: var(--fond); color: var(--encre);
    font: 15px/1.45 -apple-system, BlinkMacSystemFont, "SF Pro Text", "Inter", system-ui, sans-serif; -webkit-font-smoothing: antialiased; }
  .dedans { max-width: 960px; margin: 0 auto; padding-inline: var(--gouttiere); }
  /* Couche de commande : seule la barre du haut est en verre, le contenu reste opaque. */
  .barre { position: sticky; top: 0; z-index: 2; background: var(--verre);
    -webkit-backdrop-filter: saturate(180%) blur(20px); backdrop-filter: saturate(180%) blur(20px); border-bottom: 1px solid var(--ligne); }
  @media (prefers-reduced-transparency: reduce) { .barre { background: var(--fond); -webkit-backdrop-filter: none; backdrop-filter: none; } }
  .barre .dedans { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: var(--e8) var(--e16); padding-block: var(--e12); }
  h1 { margin: 0; font-size: 17px; font-weight: 600; letter-spacing: -.01em; }
  .periodes { display: flex; gap: var(--e2); padding: var(--e2); border-radius: var(--e12); background: var(--piste); }
  .periodes a { padding: var(--e4) var(--e12); border-radius: var(--e8); color: var(--encre); text-decoration: none; font-size: 13px; font-weight: 500; white-space: nowrap; }
  .periodes a[aria-current] { background: var(--carte); box-shadow: 0 1px 3px rgba(0, 0, 0, .12); }
  main { display: grid; gap: var(--rythme); padding-block: var(--rythme) var(--e48); }
  .tuiles { display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: var(--e12); }
  .tuile, .carte { background: var(--carte); border-radius: var(--e20); padding: var(--e16) var(--e20); }
  .tuile p { margin: 0; color: var(--encre-2); font-size: 13px; }
  .tuile strong { display: block; margin-top: var(--e4); font-size: 28px; font-weight: 600; letter-spacing: -.02em; font-variant-numeric: tabular-nums; }
  h2 { margin: 0 0 var(--e16); font-size: 15px; font-weight: 600; }
  .discret { margin: 0; color: var(--encre-2); font-size: 13px; }
  .graphe { position: relative; }
  .echelle { color: var(--encre-2); font-size: 12px; margin-bottom: var(--e8); font-variant-numeric: tabular-nums; }
  .barres { display: flex; align-items: stretch; gap: var(--e2); height: 160px; border-bottom: 1px solid var(--ligne); }
  .col { position: relative; flex: 1; display: flex; align-items: flex-end; min-width: 0; }
  .col i { display: block; width: 100%; background: var(--accent); border-radius: var(--e4) var(--e4) 0 0; }
  .barres:hover .col i { opacity: .45; }
  .barres .col:hover i { opacity: 1; }
  .col:hover::after { content: attr(data-tip); position: absolute; bottom: calc(100% + var(--e8)); left: 50%; transform: translateX(-50%);
    padding: var(--e4) var(--e8); border-radius: var(--e8); background: var(--encre); color: var(--carte); font-size: 12px; white-space: nowrap; pointer-events: none; z-index: 1; }
  .col.g:hover::after { left: 0; transform: none; }
  .col.d:hover::after { left: auto; right: 0; transform: none; }
  .axe { display: flex; justify-content: space-between; margin-top: var(--e8); color: var(--encre-2); font-size: 12px; }
  details { margin-top: var(--e16); font-size: 13px; }
  summary { color: var(--accent); cursor: pointer; }
  table { width: 100%; border-collapse: collapse; font-size: 14px; }
  details table { margin-top: var(--e8); }
  th, td { padding: var(--e8) 0; border-top: 1px solid var(--ligne); text-align: left; font-weight: 400; vertical-align: middle; }
  thead th { border-top: 0; color: var(--encre-2); font-size: 12px; padding-top: 0; }
  tbody th { padding-right: var(--e12); overflow-wrap: anywhere; }
  .n { text-align: right; font-variant-numeric: tabular-nums; white-space: nowrap; }
  th.n, td.n { padding-right: var(--e16); }
  .temps { display: flex; align-items: center; gap: var(--e12); }
  .jauge { flex: 1; min-width: var(--e24); height: var(--e8); border-radius: var(--e4); background: var(--piste); overflow: hidden; }
  .jauge i { display: block; height: 100%; background: var(--accent); border-radius: var(--e4); }
  .trio { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: var(--e12); }
  .liste { list-style: none; margin: 0; padding: 0; font-size: 14px; }
  .liste li { display: flex; justify-content: space-between; gap: var(--e12); padding: var(--e8) 0; border-top: 1px solid var(--ligne); }
  .liste li:first-child { border-top: 0; padding-top: 0; }
  .note { color: var(--encre-2); font-size: 13px; }
  .note p { margin: 0 0 var(--e8); }
  .note a { color: var(--accent); }
</style>
</head>
<body>
<header class="barre">
  <div class="dedans">
    <h1>Compteur du portfolio</h1>
    <nav class="periodes" aria-label="Période">${PERIODES.map(([j, nom]) => `<a href="?j=${j}"${j === jours ? ' aria-current="page"' : ''}>${nom}</a>`).join('')}</nav>
  </div>
</header>
<main class="dedans">
  ${vide ? '<p class="discret">Aucune visite comptée sur cette période pour l\'instant.</p>' : ''}
  <section class="tuiles">${tuiles.map(([nom, valeur]) => `<div class="tuile"><p>${esc(nom)}</p><strong>${esc(valeur)}</strong></div>`).join('')}</section>
  <section class="carte">
    <h2>Visites par ${unite}</h2>
    <div class="graphe" role="img" aria-label="Visites par ${unite}, du ${esc(etiquette(graphe.pas, graphe.barres[0].cle, true))} au ${esc(etiquette(graphe.pas, graphe.barres[nb - 1].cle, true))}">
      <div class="echelle">Le plus haut : ${nombre(max === 1 && !graphe.barres.some((b) => b.n) ? 0 : max)}</div>
      <div class="barres">${barres}</div>
      <div class="axe"><span>${esc(etiquette(graphe.pas, graphe.barres[0].cle))}</span><span>${esc(etiquette(graphe.pas, graphe.barres[nb - 1].cle))}</span></div>
    </div>
    <details>
      <summary>Voir les chiffres en tableau</summary>
      <table><tbody>${graphe.barres.map((b) => `<tr><th scope="row">${esc(etiquette(graphe.pas, b.cle, true))}</th><td class="n">${nombre(b.n)}</td></tr>`).join('')}</tbody></table>
    </details>
  </section>
  <section class="carte">
    <h2>Les pages où l'on reste le plus longtemps</h2>
    ${pages.length ? `<table>
      <thead><tr><th scope="col">Page</th><th scope="col" class="n">Vues</th><th scope="col">Temps moyen</th></tr></thead>
      <tbody>${lignesPages}</tbody>
    </table>` : '<p class="discret">Rien encore.</p>'}
  </section>
  <div class="trio">${blocsListes}</div>
  <section class="note">
    <p><strong>Comment c'est compté.</strong> Le temps ne court que lorsque la page est à l'écran, et il s'arrête après deux minutes sans le moindre geste : un onglet oublié ne gonfle rien. Une visite dure tant que l'onglet reste ouvert. Les robots qui ne font pas tourner la page, et ceux qui se déclarent, ne sont pas comptés.</p>
    <p>Aucun cookie, aucune adresse IP gardée. Chaque passage est effacé au bout de 25 mois.</p>
    <p><a href="https://peellaertech.com/fr/?moi">Ne plus compter mes visites sur cet appareil</a> · <a href="https://peellaertech.com/fr/?moi=0">les compter de nouveau</a></p>
  </section>
</main>
</body>
</html>`;
}
