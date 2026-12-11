/**
 * Revue du 09/12/2026, demande 33 : import Excel des salaires bruts mensuels. Reconnaissance des colonnes, aperçu (erreurs, inchangés, date future refusée, doublon),
 * écriture par avenant « Rémunération » (historique des salaires alimenté), modèle téléchargeable.
 */
const assert = require('assert');
const { loadAppJs } = require('./load-app-js');

try {
  const api = loadAppJs();
  const sb = api.sandbox;
  sb.window.SupabaseSync = new Proxy({}, { get: () => async () => ({ success: true }) });
  api.DB.init();
  const DB = api.DB;
  const proprietaire = DB.getEmployees().find(e => e.role === 'proprietaire');
  DB._currentEmployeeId = proprietaire.id;
  const salaries = DB.getEmployees().filter(e => e.role === 'salarie' && !e.archive).slice(0, 3);
  assert.ok(salaries.length >= 2, 'jeu de données : au moins deux salariés');
  const [a, b] = salaries;
  DB.updateEmployee(a.id, { matricule: 'M-A', email: 'a@exemple.fr', salaireBrutMensuel: 2000 });
  DB.updateEmployee(b.id, { matricule: 'M-B', email: 'b@exemple.fr', salaireBrutMensuel: 2500 });

  const mapping = sb.guessSalairesColumnMapping(['Matricule', 'Nom', 'Salaire brut mensuel', "Date d'effet"]);
  assert.strictEqual(mapping.identifiant.field, 'matricule');
  assert.strictEqual(mapping.salaire, 2);
  assert.strictEqual(mapping.dateEffet, 3);
  assert.deepStrictEqual(Array.from(mapping.ignorees), ['Nom']);
  assert.strictEqual(sb.guessSalairesColumnMapping(['Email', 'Salaire']).identifiant.field, 'email');

  const hier = new Date(Date.now() - 86400000);
  const hierFR = String(hier.getDate()).padStart(2, '0') + '/' + String(hier.getMonth() + 1).padStart(2, '0') + '/' + hier.getFullYear();
  const demain = new Date(Date.now() + 2 * 86400000);
  const demainFR = String(demain.getDate()).padStart(2, '0') + '/' + String(demain.getMonth() + 1).padStart(2, '0') + '/' + demain.getFullYear();
  const lignes = [
    ['M-A', '', '2 150,50', hierFR],      // modifié, date passée, format français
    ['b@exemple.fr', '', 2500, ''],        // identique : ignoré, identifié par email dans la colonne matricule
    ['M-A', '', 3000, ''],                 // doublon
    ['M-ZZ', '', 2000, ''],                // inconnu
  ];
  const apercu = sb.buildSalairesPreviewRows(lignes, mapping);
  assert.deepStrictEqual(Array.from(apercu.map(r => r.status)), ['ok', 'inchange', 'error', 'error']);
  assert.strictEqual(apercu[0].montant, 2150.5);
  assert.strictEqual(apercu[0].avant, 2000);
  assert.ok(/déjà présent/.test(apercu[2].message) && /introuvable/.test(apercu[3].message))
  const seul = (ligne) => sb.buildSalairesPreviewRows([ligne], mapping)[0];
  assert.ok(/montant valide/.test(seul(['M-B', '', 'abc', '']).message), 'texte non numérique refusé');
  assert.ok(/futur/.test(seul(['M-B', '', 2600, demainFR]).message), 'date d\'effet future refusée');
  assert.ok(/illisible/.test(seul(['M-B', '', 2600, '31/02/2026']).message), 'date impossible refusée');
  assert.ok(/manquant/.test(seul(['M-B', '', '', '']).message), 'salaire vide refusé');
  // Rien n'est écrit avant l'import.
  assert.strictEqual(DB.getEmployeeById(a.id).salaireBrutMensuel, 2000);

  const resultat = sb.importSalairesRows(apercu);
  assert.strictEqual(resultat.employes, 1);
  assert.strictEqual(resultat.inchanges, 1);
  const apres = DB.getEmployeeById(a.id);
  assert.strictEqual(apres.salaireBrutMensuel, 2150.5);
  assert.strictEqual(DB.getEmployeeById(b.id).salaireBrutMensuel, 2500, 'ligne inchangée : fiche intacte');
  const av = apres.avenants[apres.avenants.length - 1];
  assert.strictEqual(av.type, 'Rémunération');
  assert.strictEqual(av.champModifie, 'salaireBrutMensuel');
  const hist = apres.historiqueSalaire[apres.historiqueSalaire.length - 1];
  assert.strictEqual(hist.ancienMontant, 2000);
  assert.strictEqual(hist.nouveauMontant, 2150.5);

  const modele = sb.buildSalairesImportTemplateWorkbook();
  assert.ok(String(modele).includes('Salaire brut mensuel') && String(modele).includes('M-A'), 'le modèle contient les matricules et la colonne salaire');
  console.log('OK — import-salaires-09-12.test.js (import des salaires bruts : aperçu, erreurs, avenant, historique)');
} catch (err) {
  console.error('ÉCHEC — import-salaires-09-12.test.js');
  console.error(err.stack || err.message);
  process.exit(1);
}
