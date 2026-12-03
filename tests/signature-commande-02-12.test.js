/**
 * 02/12/2026 — la somme de contrôle de la commande Swile calculée par le site et celle recalculée par la fonction serveur doivent être identiques,
 * sinon une commande validée serait refusée (ou, pire, une commande modifiée acceptée).
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { loadAppJs } = require('./load-app-js');

const source = fs.readFileSync(path.join(__dirname, '..', 'supabase', 'functions', 'connecteur-tickets', 'index.ts'), 'utf8');
const debut = source.indexOf('function signatureCommande');
const fin = source.indexOf('/** Audit du 02/12/2026');
assert.ok(debut > 0 && fin > debut, 'fonction serveur repérée');
const signatureServeur = new Function('atob', source.slice(debut, fin) + '\nreturn signatureCommande;')((s) => Buffer.from(s, 'base64').toString('binary'));

const api = loadAppJs();
api.sandbox.window.SupabaseSync = new Proxy({}, { get: () => async () => ({ success: true }) });
api.DB.init();
const sb = api.sandbox;
const lignes = [
  { civilite: 'MME', prenom: 'ÉLODIE', nom: 'DUPONT', email: 'e@x.fr', naissance: '09/02/1985', jours: 18, matricule: 'DUPONT', problemes: [] },
  { civilite: 'MR', prenom: 'PAUL', nom: 'MARTIN', email: 'p@x.fr', naissance: '01/01/1990', jours: 21, matricule: 'MARTIN', problemes: [] }
];
const fichier = sb.construireFichierCommandeSwile(lignes);
const clientSig = sb.signatureCommandeTickets(fichier);
const base64 = Buffer.from(fichier.octets).toString('base64');
assert.strictEqual(signatureServeur(base64, fichier.nombreSalaries, fichier.nombreJours), clientSig, 'même signature côté site et côté serveur');
const modifie = sb.construireFichierCommandeSwile([{ ...lignes[0], jours: 19 }, lignes[1]]);
assert.notStrictEqual(sb.signatureCommandeTickets(modifie), clientSig, 'une commande modifiée change de signature');
console.log('OK — signature-commande-02-12.test.js');
