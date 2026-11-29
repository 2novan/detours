// ---------------------------------------------------------------------------
// sync-public.mjs : copie les modules ES du moteur (src/) et les données des
// villes (data/cities/) dans public/, pour que le navigateur puisse les
// charger en production.
//
// Pourquoi : public/app.js importe le moteur du routage relatively
// ('./src/engine.js' -> /src/engine.js). En local, server.mjs sert public/ à
// la racine ET expose /src/ + /data/ via des préfixes spéciaux, donc tout
// marche. Sur Vercel (déploiement statique), SEUL public/ est publié à la
// racine du site : sans cette copie, /src/geo.js (importé par engine.js)
// renvoie 404, le module app.js ne s'exécute jamais -> écran blanc.
//
// La copie est rejouée à chaque build (`npm run build`, exécuté par Vercel
// avant le déploiement statique) et les fichiers copiés sont aussi versionnés
// dans public/ : le déploiement reste correct même si le build ne tourne pas.
// Aucun paquet externe : node:fs suffit.
// ---------------------------------------------------------------------------
import { cp, mkdir, readdir, rm } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

const ROOT = fileURLToPath(new URL('..', import.meta.url));

// Dossiers copiés tels quels dans public/ (mêmes chemins relatifs côté client).
const COPIES = [
  { src: join(ROOT, 'src'), dest: join(ROOT, 'public', 'src'), filtre: (f) => f.endsWith('.js') },
  { src: join(ROOT, 'data', 'cities'), dest: join(ROOT, 'public', 'data', 'cities'), filtre: (f) => f.endsWith('.json') },
];

for (const { src, dest, filtre } of COPIES) {
  const entrees = (await readdir(src)).filter(filtre);
  // On repart à zéro : aucun fichier fantôme (ex. module renommé dans src/).
  await rm(dest, { recursive: true, force: true });
  await mkdir(dest, { recursive: true });
  for (const f of entrees) {
    await cp(join(src, f), join(dest, f));
  }
  console.log(`sync-public: ${entrees.length} fichier(s) copié(s) ${src} -> ${dest}`);
}
