/**
 * 30/11/2026 — audit, section 5 : menu en trois espaces (Mon espace, Équipe, Entreprise) avec Paramètres en bas, planning d'équipe côté Équipe, boîte à idées côté Entreprise.
 */
const assert = require('assert');
const { loadAppJs } = require('./load-app-js');

const api = loadAppJs();
api.sandbox.window.SupabaseSync = new Proxy({}, { get: () => async () => ({ success: true }) });
api.DB.init();
const { DB, state } = api;
const sb = api.sandbox;

function menu(role, vue, params, apercu) {
  DB._currentEmployeeId = DB.getEmployees().find(e => e.role === role).id;
  state.view = vue || 'dashboard';
  Object.assign(state, params || {});
  sb.renderSidebar();
  const nav = sb.document.getElementById('sidebar-nav').innerHTML || '';
  const epingle = sb.document.getElementById('sidebar-nav-pinned').innerHTML || '';
  const barre = sb.document.getElementById('topbar-espaces').innerHTML || '';
  // Les onglets des espaces sont dans la barre du haut (ordinateur) ; le menu de gauche porte le titre de l'espace.
  return { nav: barre + nav, epingle, tout: nav + epingle };
}
const libelles = (html) => [...html.matchAll(/aria-label="([^"]*)"/g)].map(m => m[1].replace(/&#39;/g, "'"));
const onglets = (html) => [...html.matchAll(/data-nav-espace="([a-z]+)"/g)].map(m => m[1]);

// Salarié : un seul espace (pas d'onglets), la boîte à idées reste dans Mon espace faute d'autre entrée Entreprise
let m = menu('salarie', 'dashboard');
assert.deepStrictEqual(onglets(m.nav), [], 'un seul espace : pas d\'onglets');
assert.ok(libelles(m.nav).includes('Boîte à idées') && libelles(m.nav).includes('Accueil'), 'la boîte à idées reste dans Mon espace');
assert.ok(!libelles(m.nav).includes('Plus') && !libelles(m.nav).includes('Moins'), 'plus de repli « Plus / Moins »');
assert.ok(libelles(m.nav).includes('Formation') && libelles(m.nav).includes('Ma retraite'), 'toutes les entrées de Mon espace sont visibles');

// RH sur l'accueil : trois espaces, le menu affiche Mon espace (mémorisé par défaut)
m = menu('rh', 'dashboard');
assert.deepStrictEqual(onglets(m.nav), ['personnel', 'equipe', 'administration']);
assert.ok(libelles(m.nav).includes('Mon planning') && !libelles(m.nav).includes('Salariés'), 'seul l\'espace choisi est listé');
assert.ok(libelles(m.epingle).includes('Paramètres'), 'Paramètres reste en bas, hors des espaces');
assert.ok(libelles(m.epingle).includes('Aide et support'));
assert.ok(!libelles(m.tout).includes('Mes notes de frais de l\'équipe'));

// Le menu suit l'écran : sur une page d'équipe, l'onglet Équipe est actif
m = menu('rh', 'employees');
assert.ok(/nav-espace-tab active" data-nav-espace="equipe"/.test(m.nav), 'l\'espace de l\'écran courant est choisi');
assert.ok(libelles(m.nav).includes('Salariés') && libelles(m.nav).includes('Planning de l\'équipe') && libelles(m.nav).includes('Notes de frais de l\'équipe'));
assert.ok(!libelles(m.nav).includes('Mes notes de frais'));

// Entreprise : préparation de paie, registre du personnel, boîte à idées ; pas de Paramètres dans la liste
m = menu('rh', 'export-paie');
assert.ok(/nav-espace-tab active" data-nav-espace="administration"/.test(m.nav));
['Préparation de paie', 'Registre du personnel', 'Boîte à idées'].forEach(l => assert.ok(libelles(m.nav).includes(l), l + ' dans Entreprise'));
assert.ok(!libelles(m.nav).includes('Paramètres'));

// Manager : Mon espace + Équipe (la boîte à idées reste dans Mon espace) ; propriétaire : les trois
assert.deepStrictEqual(onglets(menu('manager', 'dashboard').nav), ['personnel', 'equipe']);
assert.deepStrictEqual(onglets(menu('proprietaire', 'dashboard').nav), ['personnel', 'equipe', 'administration']);

// Le registre mène bien à l'onglet Paramètres correspondant, et la clé historique « administration » est conservée
const app = require('fs').readFileSync(require('path').join(__dirname, '..', 'app.js'), 'utf8');
assert.ok(app.includes("{ key: 'registre', label: 'Registre du personnel'"), "le registre est un vrai écran de l'espace Entreprise");
assert.ok(!app.includes("{ key: 'registre-personnel', label: 'Registre du personnel', groupe"), 'et plus un onglet des Paramètres');
assert.ok(app.includes("['administration', 'Entreprise']"));
console.log('OK — menu-trois-espaces-30-11.test.js');
