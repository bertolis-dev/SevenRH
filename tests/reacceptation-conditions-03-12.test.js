/**
 * 03/12/2026 — réacceptation des conditions à chaque nouvelle version : état, enregistrement (date, version, auteur, circonstance), journal des acceptations, journal d'audit, onglet Contrat et RGPD.
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { loadAppJs } = require('./load-app-js');

const api = loadAppJs();
api.sandbox.window.SupabaseSync = new Proxy({}, { get: () => async () => ({ success: true }) });
api.DB.init();
const { DB } = api;
const sb = api.sandbox;
const app = fs.readFileSync(path.join(__dirname, '..', 'app.js'), 'utf8');
const proprio = DB.getEmployees().find(e => e.role === 'proprietaire');
const rh = DB.getEmployees().find(e => e.role === 'rh');

// État : jamais acceptée, puis à jour, puis périmée par une nouvelle version
assert.strictEqual(sb.etatAcceptationConditions(DB.getSettings()).aJour, false, 'un client déjà inscrit n\'a rien accepté');
DB._currentEmployeeId = proprio.id;
const entree = sb.enregistrerAcceptationConditions(proprio, 'première acceptation');
const reglages = DB.getSettings();
assert.strictEqual(sb.etatAcceptationConditions(reglages).aJour, true);
assert.ok(/^\d{4}-\d{2}-\d{2}$/.test(entree.version) && /T/.test(entree.date), 'version, date et heure');
assert.strictEqual(entree.parId, proprio.id);
assert.strictEqual(reglages.historiqueAcceptationsConditions.length, 1, 'journal des acceptations');
assert.strictEqual(sb.etatAcceptationConditions({ acceptationConditions: { version: '2020-01-01' } }).aJour, false, 'une version plus ancienne doit être réacceptée');
sb.enregistrerAcceptationConditions(proprio, 'réacceptation');
assert.strictEqual(DB.getSettings().historiqueAcceptationsConditions.length, 2, 'chaque acceptation s\'ajoute, rien n\'est écrasé');
assert.ok(DB.getAuditLog().some(l => l.entite === 'Conditions générales et politique de confidentialité' && l.action === 'Acceptation'), 'inscrite au journal d\'audit');

// Seul le propriétaire est invité ; un autre profil n'est jamais bloqué
let ouverte = 0;
sb.openAcceptationConditionsModal = () => { ouverte++; };
DB.saveSettings(Object.assign({}, DB.getSettings(), { acceptationConditions: null }));
DB._currentEmployeeId = rh.id;
(async () => {
  await sb.verifierAcceptationConditions();
  assert.strictEqual(ouverte, 0, 'la RH n\'est pas bloquée');
  DB._currentEmployeeId = proprio.id;
  // Acceptation déjà faite à l'inscription avec la version courante : reprise sans fenêtre
  const avecSession = (meta) => new Proxy({}, { get: (_, nom) => nom === 'getSession' ? async () => ({ user: { user_metadata: meta } }) : async () => ({ success: true }) });
  api.sandbox.window.SupabaseSync = avecSession({ acceptationConditions: { version: /CONDITIONS_VERSION = '([^']+)'/.exec(app)[1] } });
  await sb.verifierAcceptationConditions();
  assert.strictEqual(ouverte, 0, 'acceptation faite à l\'inscription : pas de fenêtre');
  assert.strictEqual(sb.etatAcceptationConditions(DB.getSettings()).aJour, true);
  assert.strictEqual(DB.getSettings().acceptationConditions.origine, 'inscription');
  // Jamais acceptée et rien à l'inscription : la fenêtre s'ouvre
  DB.saveSettings(Object.assign({}, DB.getSettings(), { acceptationConditions: null }));
  api.sandbox.window.SupabaseSync = avecSession({});
  await sb.verifierAcceptationConditions();
  assert.strictEqual(ouverte, 1, 'le propriétaire doit accepter');

  // Onglet Contrat et RGPD
  const tab = api.PARAMETRES_TABS.find(t => t.key === 'contrat-rgpd');
  assert.ok(tab && tab.isVisible(), 'onglet Contrat et RGPD');
  const html = sb.renderParametresContratRgpd();
  assert.ok(html.includes('Journal des acceptations') && html.includes('Sous-traitants et destinataires') && html.includes('Resend') && html.includes('Anthropic'));
  assert.ok(html.includes('À accepter'), 'état affiché');

  // Textes : plus de contrat inexistant « accepté »
  assert.ok(!/y compris le contrat de sous-traitance/.test(app), 'la case d\'inscription ne fait plus accepter un contrat qui n\'existe pas');
  assert.ok(app.includes('verifierAcceptationConditions()'), 'vérification à l\'ouverture de l\'application');
  console.log('OK — reacceptation-conditions-03-12.test.js');
})().catch(e => { console.error('ÉCHEC — reacceptation-conditions-03-12.test.js'); console.error(e); process.exit(1); });
