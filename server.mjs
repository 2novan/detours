import { createServer } from 'node:http';
import { networkInterfaces } from 'node:os';
import { readFile, readdir, stat } from 'node:fs/promises';
import { extname, join, resolve, relative, sep, isAbsolute } from 'node:path';

import { creerFetcherMarches, filtresMarche, CATEGORIE_MARCHE, VILLE_MARCHES } from './src/marches.js';

// ---------------------------------------------------------------------------
// POI dynamiques « marchés découverts de Paris » : fetcher 1 appel API/jour
// (cache mémoire + snapshot disque data/marches.json daté du jour Europe/Paris,
// réutilisé au démarrage SANS nouvel appel ; pas d'historique des jours passés).
// ---------------------------------------------------------------------------
const fetcherMarches = creerFetcherMarches({
  dossierData: new URL('./data/', import.meta.url).pathname,
  logger: (niveau, message) => console[niveau === 'error' ? 'error' : 'log'](message),
});

// Au démarrage : charge le snapshot du jour s'il existe, sinon tente l'API.
// Aucun await bloquant : le serveur répond immédiatement, les POI arrivent en fond.
let pretMarches = fetcherMarches.rafraichir().catch((err) => {
  console.error('[marches] rafraîchissement initial échoué :', err.message);
  return { pois: [], source: 'vide', date: null };
});

/**
 * Renvoie les POI marchés du jour courant.
 * Si le cache est vide (premier démarrage lent), on attend le rafraîchissement
 * initial ; ensuite on sert toujours le cache courant (mis à jour par le
 * scheduler en cas de changement de jour).
 */
async function poisDuJour() {
  const cache = fetcherMarches.obtenirCache();
  if (cache.pois.length > 0 || cache.date !== null) return cache;
  await pretMarches; // premier chargement : on bloque jusqu'au résultat initial
  return fetcherMarches.obtenirCache();
}

// Scheduler interne : toutes les minutes, on détecte un changement de jour
// (Europe/Paris) et on rafraîchit alors les marchés (1 appel API max/jour).
setInterval(() => {
  if (fetcherMarches.estPerime()) {
    fetcherMarches.rafraichir().catch((err) => {
      console.error('[marches] rafraîchissement planifié échoué :', err.message);
    });
  }
}, 60_000);

/** Applique les filtres déclarés du type « marche » à une liste de POI. */
function appliquerFiltresMarches(pois, query) {
  let resultat = pois;
  for (const [nom, filtre] of Object.entries(filtresMarche)) {
    if (query.get(nom) !== null) {
      resultat = resultat.filter((p) => filtre(p, query.get(nom)));
    }
  }
  return resultat;
}

const ROOT = new URL('./public/', import.meta.url).pathname;
const DATA = new URL('./data/', import.meta.url).pathname;
const SRC = new URL('./src/', import.meta.url).pathname;
const PORT = process.env.PORT || 8080;
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8'
};

// ---------------------------------------------------------------------------
// Cache en mémoire de la liste /api/cities : on mémorise le résultat avec le
// mtime du dossier data/cities — si le dossier change (ajout/retrait/rename de
// fichier), le cache est invalidé et la liste est recalculée. Si readdir échoue,
// on invalide le cache et on retente une dernière fois (l'erreur remonte sinon).
// ---------------------------------------------------------------------------
const citiesCache = new Map(); // citiesDir -> { mtimeMs, cities }

async function readCitiesUncached(citiesDir) {
  const files = (await readdir(citiesDir)).filter((f) => f.endsWith('.json'));
  return Promise.all(files.map(async (f) => {
    const data = JSON.parse(await readFile(join(citiesDir, f), 'utf8'));
    return { id: data.id, name: data.name, poiCount: data.pois?.length ?? 0 };
  }));
}

async function listCities() {
  const citiesDir = join(DATA, 'cities');
  try {
    const dirStat = await stat(citiesDir);
    const cached = citiesCache.get(citiesDir);
    if (cached && cached.mtimeMs === dirStat.mtimeMs) return cached.cities;
    const cities = await readCitiesUncached(citiesDir);
    citiesCache.set(citiesDir, { mtimeMs: dirStat.mtimeMs, cities });
    return cities;
  } catch {
    // stat ou readdir a échoué : on invalide le cache et on recalcule
    citiesCache.delete(citiesDir);
    return readCitiesUncached(citiesDir);
  }
}

// ---------------------------------------------------------------------------
// Anti-traversée renforcé : on résout le chemin demandé contre la racine
// autorisée (public/, data/ ou src/ selon le préfixe), puis on vérifie que le
// chemin relatif résultant ne s'échappe pas : il ne doit ni commencer par '..'
// ni être absolu. /data/ et /src/ restent exposés comme avant.
// ---------------------------------------------------------------------------
function safeJoin(base, urlPath) {
  const target = resolve(base, '.' + urlPath);
  const rel = relative(base, target);
  if (rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel)) return null;
  return target;
}

const ALLOWED_PREFIXES = [
  { prefix: '/data/', base: DATA },
  { prefix: '/src/', base: SRC }
];

function resolveAllowed(url) {
  for (const { prefix, base } of ALLOWED_PREFIXES) {
    if (url.startsWith(prefix)) return safeJoin(base, url.slice(prefix.length - 1));
  }
  return safeJoin(ROOT, url === '/' ? '/index.html' : url);
}

const server = createServer(async (req, res) => {
  // Une seule décode, protégée par try/catch : un GET /% ne doit plus tuer le
  // processus (decodeURIComponent lève URIError sur un '%' isolé).
  let pathname;
  try {
    pathname = decodeURIComponent(new URL(req.url, 'http://localhost').pathname);
  } catch {
    res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
    return res.end('Bad request');
  }

  // Seules GET et HEAD sont servies.
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { 'Content-Type': 'text/plain; charset=utf-8', Allow: 'GET, HEAD' });
    return res.end('Method Not Allowed');
  }

  if (pathname === '/api/cities') {
    try {
      const cities = await listCities();
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-cache' });
      return res.end(JSON.stringify(cities));
    } catch {
      res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('cities error');
    }
  }

  // -------------------------------------------------------------------------
  // API des POI dynamiques (marchés découverts de Paris).
  // Toujours servie depuis le cache du jour, avec Cache-Control: no-store.
  //   GET /api/pois?city=paris&type=marche[&jour=2][&arrondissement=11][&produit=bio]
  //   GET /api/pois/marche-16?type=marche
  // -------------------------------------------------------------------------
  const API_HEADERS = {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  };
  const query = new URL(req.url, 'http://localhost').searchParams;

  if (pathname === '/api/pois') {
    const type = query.get('type') ?? CATEGORIE_MARCHE;
    const city = query.get('city') ?? VILLE_MARCHES;
    if (type !== CATEGORIE_MARCHE) {
      res.writeHead(404, API_HEADERS);
      return res.end(JSON.stringify({ error: `Type de POI inconnu : "${type}".` }));
    }
    if (city !== VILLE_MARCHES) {
      res.writeHead(200, API_HEADERS);
      return res.end(JSON.stringify({ type, city, date: null, source: 'vide', total: 0, pois: [] }));
    }
    const { pois, source, date } = await poisDuJour();
    const filtres = appliquerFiltresMarches(pois, query);
    res.writeHead(200, API_HEADERS);
    return res.end(JSON.stringify({ type, city, date, source, total: filtres.length, pois: filtres }));
  }

  const matchPoiId = pathname.match(/^\/api\/pois\/([^/]+)$/);
  if (matchPoiId) {
    const type = query.get('type') ?? CATEGORIE_MARCHE;
    if (type !== CATEGORIE_MARCHE) {
      res.writeHead(404, API_HEADERS);
      return res.end(JSON.stringify({ error: `Type de POI inconnu : "${type}".` }));
    }
    const id = matchPoiId[1];
    const { pois, source, date } = await poisDuJour();
    const poi = pois.find((p) => p.id === id) ?? null;
    if (!poi) {
      res.writeHead(404, API_HEADERS);
      return res.end(JSON.stringify({ error: `POI introuvable : "${id}".` }));
    }
    res.writeHead(200, API_HEADERS);
    return res.end(JSON.stringify({ type, city: VILLE_MARCHES, date, source, poi }));
  }

  try {
    const file = resolveAllowed(pathname);
    if (!file) {
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('Forbidden');
    }
    let finalFile = file;
    try {
      if ((await stat(finalFile)).isDirectory()) finalFile = join(finalFile, 'index.html');
    } catch {}
    const data = await readFile(finalFile);
    res.writeHead(200, {
      'Content-Type': MIME[extname(finalFile).toLowerCase()] || 'application/octet-stream',
      'Cache-Control': 'no-cache'
    });
    // HEAD : mêmes en-têtes, aucun corps.
    if (req.method === 'HEAD') return res.end();
    return res.end(data);
  } catch {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    return res.end('Not found');
  }
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`Détours local  : http://127.0.0.1:${PORT}`);
  const lanIps = Object.values(networkInterfaces())
    .flat()
    .filter((i) => i && i.family === 'IPv4' && !i.internal)
    .map((i) => i.address);
  if (lanIps.length === 0) {
    console.log('Réseau local : aucune interface détectée');
  } else {
    lanIps.forEach((ip) => console.log(`Réseau local : http://${ip}:${PORT}  ← à ouvrir sur votre téléphone`));
  }
});
