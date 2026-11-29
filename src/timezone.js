/**
 * Utilitaires de fuseau horaire.
 *
 * Toute la logique « une fois par jour » des POI dynamiques (marchés) s'appuie
 * sur le fuseau Europe/Paris (et non sur l'heure locale du serveur), afin que
 * le cache quotidien soit cohérent pour les utilisateurs parisiens.
 */

const FORMAT_JOUR = new Intl.DateTimeFormat('fr-FR', {
  timeZone: 'Europe/Paris',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

const FORMAT_HORODATAGE = new Intl.DateTimeFormat('fr-FR', {
  timeZone: 'Europe/Paris',
  dateStyle: 'medium',
  timeStyle: 'medium',
});

/**
 * Retourne la date du jour au format ISO "YYYY-MM-DD" dans le fuseau
 * Europe/Paris. C'est la clé de cache : deux appels le même jour à Paris
 * renvoient la même chaîne, même si le serveur tourne en UTC.
 *
 * @param {Date} [date=new Date()] instant à convertir
 * @returns {string} ex. "2026-11-23"
 */
export function dateJourEuropeParis(date = new Date()) {
  const parties = FORMAT_JOUR.formatToParts(date);
  const recup = (type) => parties.find((p) => p.type === type)?.value ?? '';
  return `${recup('year')}-${recup('month')}-${recup('day')}`;
}

/**
 * Horodatage lisible en français, fuseau Europe/Paris (pour les logs).
 *
 * @param {Date} [date=new Date()]
 * @returns {string} ex. "23 nov. 2026 à 08:30:00"
 */
export function horodatageEuropeParis(date = new Date()) {
  return FORMAT_HORODATAGE.format(date);
}
