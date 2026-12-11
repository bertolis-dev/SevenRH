/**
 * Revue du 09/12/2026, demande 30 : colonnes de la préparation de paie et de l'export réglables (cochées + ordre).
 * Sans réglage, l'ordre historique de chaque écran est conservé (l'export ne change pas pour un logiciel de paie déjà branché).
 */
const assert = require('assert');
const { loadAppJs } = require('./load-app-js');

try {
  const api = loadAppJs();
  const sb = api.sandbox;
  sb.window.SupabaseSync = new Proxy({}, { get: () => async () => ({ success: true }) });
  api.DB.init();
  const liste = (x) => Array.from(x);

  assert.deepStrictEqual(liste(sb.paieOrdreBlocs(null, 'export')), ['conges', 'teletravail', 'tickets', 'frais', 'variables', 'heuresSup', 'reposComp'], 'export : ordre historique');
  assert.deepStrictEqual(liste(sb.paieOrdreBlocs(null, 'ecran')), ['conges', 'teletravail', 'frais', 'variables', 'heuresSup', 'reposComp', 'tickets', 'anomalies'], 'écran : ordre historique');
  const reglage = { ordre: ['variables', 'conges'], masquees: ['heuresSup'] };
  const ordreEcran = liste(sb.paieOrdreBlocs(reglage, 'ecran'));
  assert.deepStrictEqual(ordreEcran.slice(0, 2), ['variables', 'conges'], 'l\'ordre demandé passe en premier');
  assert.strictEqual(ordreEcran.length, 8, 'les blocs absents du réglage sont ajoutés à la fin, rien ne disparaît');
  assert.ok(!liste(sb.paieOrdreBlocs(reglage, 'export')).includes('anomalies'), 'les anomalies ne vont jamais dans le fichier');
  assert.deepStrictEqual(liste(sb.paieOrdreBlocs({ ordre: ['inconnu', 'tickets'] }, 'ecran')).slice(0, 1), ['tickets'], 'une clé inconnue est ignorée');

  // Réglage enregistré : « Heures sup » et « Repos comp. » masqués (cas Seven Sept) -> absents de l'écran et du fichier.
  const settings = api.DB.getSettings();
  settings.paieColonnes = { ordre: [], masquees: ['heuresSup', 'reposComp'] };
  api.DB.saveSettings(settings);
  ['ecran', 'export'].forEach(surface => {
    const affiches = liste(sb.paieBlocsAffiches(surface));
    assert.ok(!affiches.includes('heuresSup') && !affiches.includes('reposComp'), surface + ' : colonnes masquées absentes');
    assert.ok(affiches.includes('variables'), surface + ' : les autres colonnes restent');
  });
  console.log('OK — paie-colonnes-reglables-09-12.test.js (ordre historique conservé, ordre et masquage réglables)');
} catch (err) {
  console.error('ÉCHEC — paie-colonnes-reglables-09-12.test.js');
  console.error(err.stack || err.message);
  process.exit(1);
}
