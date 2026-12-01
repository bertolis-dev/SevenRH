/**
 * 30/11/2026 — tour des bugs : une navigation qui ne précise pas la vue ouvre toujours la vue personnelle (la vue Équipe d'une visite précédente ne reste pas active),
 * les liens destinés aux validateurs précisent la vue de l'équipe, et l'état est conservé au retour des Paramètres.
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { loadAppJs } = require('./load-app-js');

const api = loadAppJs();
api.sandbox.window.SupabaseSync = new Proxy({}, { get: () => async () => ({ success: true }) });
api.DB.init();
const { DB, state, navigateTo } = api;
DB._currentEmployeeId = DB.getEmployees().find(e => e.role === 'rh').id;

const reglages = { absences: 'absencesVue', frais: 'fraisVue', pointeuse: 'pointeuseVue', formation: 'formationVue', 'mes-documents': 'documentsVue', 'mes-tickets': 'ticketsAideVue' };
const collectif = { absencesVue: 'equipe', fraisVue: 'equipe', pointeuseVue: 'equipe', formationVue: 'equipe', documentsVue: 'entreprise', ticketsAideVue: 'entreprise' };
for (const [ecran, cle] of Object.entries(reglages)) {
  navigateTo(ecran, { [cle]: collectif[cle] });
  assert.strictEqual(state[cle], collectif[cle], ecran + ' : la vue demandée est appliquée');
  navigateTo(ecran);
  assert.strictEqual(state[cle], 'personnel', ecran + ' : un lien sans précision ouvre la vue personnelle');
}

// Les liens « à valider » ouvrent la vue de l'équipe
const app = fs.readFileSync(path.join(__dirname, '..', 'app.js'), 'utf8');
assert.ok(/NAVPARAMS_CONGES_A_VALIDER = \{ absencesVue: 'equipe'/.test(app));
assert.ok(/NAVPARAMS_TELETRAVAIL_A_VALIDER = \{ absencesVue: 'equipe'/.test(app));
assert.ok(/NAVPARAMS_FRAIS_A_VALIDER = \{ fraisVue: 'equipe'/.test(app));
// Les aides destinées aux validateurs et gestionnaires aussi
for (const [id, cle] of [['c-valider', 'absencesVue'], ['t-valider', 'absencesVue'], ['f-valider', 'fraisVue'], ['e-decider', 'formationVue'], ['q-pointeuse', 'pointeuseVue'], ['d-diffuser', 'documentsVue']]) {
  const ligne = app.split('\n').find(l => l.includes("{ id: '" + id + "'"));
  assert.ok(ligne && ligne.includes('params: { ' + cle + ':'), id + ' : l\'aide ouvre la vue collective');
}
// Le retour des Paramètres retrouve la vue précédente
navigateTo('frais', { fraisVue: 'equipe' });
navigateTo('parametres', { parametresTab: 'listes' });
assert.strictEqual(JSON.stringify(state.derniereVueHorsParametres.params.fraisVue), '"equipe"', 'la vue est mémorisée pour le retour');
// Après l'enregistrement d'une demande, la liste montre celle de la personne concernée
assert.ok(/createdRequest\.employeeId === \(authRepository\.getCurrentUser\(\) \|\| \{\}\)\.id \? 'personnel' : 'equipe'/.test(app));
assert.ok(/createdExpense\.employeeId === \(authRepository\.getCurrentUser\(\) \|\| \{\}\)\.id \? 'personnel' : 'equipe'/.test(app));
console.log('OK — navigation-vues-30-11.test.js');
