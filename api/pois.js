// Fonction serverless Vercel : GET /api/pois?city=paris&type=marche[&jour=…][&arrondissement=…][&produit=…]
//                              GET /api/pois/:id?type=marche
//
// Sert les POI dynamiques « marchés découverts de Paris » depuis le snapshot
// du jour (data/marches.json, NON versionné — il est régénéré à chaque
// déploiement par un appel à l'API Opendata, voir src/marches.js). Si aucun
// snapshot du jour n'est présent (ex. premier run Vercel), on tente un appel
// API direct (1×/jour côté client grâce au cache navigateur no-store + SW).
import { readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  creerFetcherMarches,
  filtresMarche,
  CATEGORIE_MARCHE,
  VILLE_MARCHES,
} from '../src/marches.js';

// Résout le dossier data/ quel que soit le cwd du runtime serverless.
function resolveDataDir() {
  const candidates = [
    join(process.cwd(), 'data'),
    fileURLToPath(new URL('../data', import.meta.url)),
  ];
  for (const dir of candidates) {
    if (existsSync(dir)) return dir;
  }
  return null;
}

// Instance unique par invocation « chaude » (réutilisée entre requêtes).
const dataDir = resolveDataDir();
const fetcher = creerFetcherMarches({
  dossierData: dataDir ?? join(process.cwd(), 'data'),
  logger: (niveau, message) => console[niveau === 'error' ? 'error' : 'log'](message),
});

function appliquerFiltres(pois, query) {
  let resultat = pois;
  for (const [nom, filtre] of Object.entries(filtresMarche)) {
    const valeur = query.get(nom);
    if (valeur !== null) resultat = resultat.filter((p) => filtre(p, valeur));
  }
  return resultat;
}

function json(res, status, body) {
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store'); // les données du jour ne sont jamais cachées
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.status(status).end(JSON.stringify(body));
}

export default async function handler(req, res) {
  try {
    const url = new URL(req.url, 'http://localhost');
    const query = url.searchParams;
    const type = query.get('type') ?? CATEGORIE_MARCHE;
    if (type !== CATEGORIE_MARCHE) {
      return json(res, 404, { error: `Type de POI inconnu : "${type}".` });
    }
    const city = query.get('city') ?? VILLE_MARCHES;
    const segments = url.pathname.split('/').filter(Boolean); // ['api','pois',':id'?]
    const id = segments.length >= 3 ? decodeURIComponent(segments[2]) : null;

    const { pois, source, date } = await fetcher.rafraichir();

    if (id) {
      const poi = pois.find((p) => p.id === id) ?? null;
      if (!poi) return json(res, 404, { error: `POI introuvable : "${id}".` });
      return json(res, 200, { type, city, date, source, poi });
    }
    if (city !== VILLE_MARCHES) {
      return json(res, 200, { type, city, date, source, total: 0, pois: [] });
    }
    const filtres = appliquerFiltres(pois, query);
    return json(res, 200, { type, city, date, source, total: filtres.length, pois: filtres });
  } catch (e) {
    return json(res, 500, { error: 'pois error' });
  }
}
