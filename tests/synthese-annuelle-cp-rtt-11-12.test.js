/**
 * Revue du 09/12/2026, demande 9 : synthèse par salarié et par année des congés payés et RTT (acquis, pris dans l'année, solde).
 */
const assert = require('assert');
const { loadAppJs } = require('./load-app-js');

try {
  const api = loadAppJs();
  const sb = api.sandbox;
  sb.window.SupabaseSync = new Proxy({}, { get: () => async () => ({ success: true }) });
  api.DB.init();
  const base = sb.makeEmptyLeaveType();
  const cp = Object.assign({}, base, { id: 'cp', nom: 'Congés payés', acquisition: 'Annuelle', nombreAnnuel: 25 });
  const rtt = Object.assign({}, base, { id: 'rtt', nom: 'RTT', acquisition: 'Annuelle', nombreAnnuel: 10 });
  const salarie = Object.assign({}, api.DB.getEmployees().find(e => e.role === 'salarie'), { dateEmbauche: '2020-01-01', pourcentageActivite: 100 });
  const demande = (typeId, debut, fin, nb) => ({ id: typeId + debut, employeeId: salarie.id, typeId, dateDebut: debut, dateFin: fin, nbJours: nb, statut: 'Validé' });
  const requests = [demande('cp', '2025-08-04', '2025-08-08', 5), demande('rtt', '2026-03-02', '2026-03-02', 1), demande('cp', '2026-08-03', '2026-08-04', 2)];
  const synthese = sb.construireSyntheseAnnuelle({
    annees: [2025, 2026], employees: [salarie], types: [cp, rtt], requests, leaveTypes: [cp, rtt], settings: api.DB.getSettings(),
    maintenant: new Date(2026, 11, 31)
  });
  assert.strictEqual(synthese.lignes.length, 2, 'une ligne par année pour un salarié');
  const [l2025, l2026] = Array.from(synthese.lignes);
  assert.strictEqual(l2025.annee, 2025);
  assert.strictEqual(l2025.parType[0].pris, 5, 'CP pris en 2025');
  assert.strictEqual(l2025.parType[0].acquis, 25);
  assert.strictEqual(l2025.parType[0].solde, 20);
  assert.strictEqual(l2025.parType[1].pris, 0, 'aucun RTT pris en 2025');
  assert.strictEqual(l2026.parType[0].pris, 2);
  assert.strictEqual(l2026.parType[1].pris, 1);
  assert.strictEqual(l2026.parType[1].solde, 9);
  const avenir = sb.construireSyntheseAnnuelle({ annees: [2030], employees: [salarie], types: [cp], requests, leaveTypes: [cp], settings: api.DB.getSettings(), maintenant: new Date(2026, 11, 31) });
  assert.strictEqual(avenir.lignes[0].parType[0].solde, null, 'année à venir : pas de solde');
  console.log('OK — synthese-annuelle-cp-rtt-11-12.test.js (synthèse CP / RTT par salarié et par année)');
} catch (err) {
  console.error('ÉCHEC — synthese-annuelle-cp-rtt-11-12.test.js');
  console.error(err.stack || err.message);
  process.exit(1);
}
