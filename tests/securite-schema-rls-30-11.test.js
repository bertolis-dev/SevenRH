/**
 * 30/11/2026 — audit, lot B (« 0 table sans test de règles d'accès ») : contrôle automatique des migrations.
 * Ne remplace pas une recette sur un vrai projet Supabase (qui seule prouve ce que le serveur refuse), mais empêche déjà qu'une nouvelle table ou fonction
 * parte sans protection : toute table doit activer le RLS, toute table sans politique doit être déclarée « serveur seul », aucune politique ouverte à tous,
 * toute fonction « security definer » fixe son search_path, et seules les fonctions publiques connues sont ouvertes au rôle anonyme.
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const dossier = path.join(__dirname, '..', 'supabase', 'migrations');
const fichiers = fs.readdirSync(dossier).filter(f => f.endsWith('.sql')).sort();
const sql = fichiers.map(f => ({ f, t: fs.readFileSync(path.join(dossier, f), 'utf8').replace(/--[^\n]*/g, '') }));

const tables = new Map(); const rls = new Set(); const politiques = new Map(); const supprimees = new Set();
for (const { f, t } of sql) {
  for (const m of t.matchAll(/create\s+table\s+(?:if\s+not\s+exists\s+)?(?:public\.)?"?([a-z_0-9]+)"?/gi)) if (!tables.has(m[1])) tables.set(m[1], f);
  for (const m of t.matchAll(/alter\s+table\s+(?:if\s+exists\s+)?(?:only\s+)?(?:public\.)?"?([a-z_0-9]+)"?\s+enable\s+row\s+level\s+security/gi)) rls.add(m[1]);
  for (const m of t.matchAll(/create\s+policy\s+"?([a-z_0-9]+)"?\s+on\s+(?:public\.)?"?([a-z_0-9]+)"?/gi)) { if (!politiques.has(m[2])) politiques.set(m[2], new Set()); politiques.get(m[2]).add(m[1]); }
  for (const m of t.matchAll(/drop\s+table\s+(?:if\s+exists\s+)?(?:public\.)?"?([a-z_0-9]+)"?/gi)) supprimees.add(m[1]);
}
const vivantes = [...tables.keys()].filter(t => !supprimees.has(t));
assert.ok(vivantes.length >= 30, 'les migrations sont bien lues (' + vivantes.length + ' tables)');

// 1. Le RLS est activé partout
assert.deepStrictEqual(vivantes.filter(t => !rls.has(t)), [], 'table sans row level security');

// 2. Une table sans aucune politique n'est lisible que par la clé de service : elle doit être déclarée ici, avec sa raison
const SERVEUR_SEUL = {
  processed_stripe_events: 'journal des événements Stripe, écrit par le webhook',
  candidature_submit_log: 'limitation de débit des candidatures, écrit par la fonction serveur',
  ical_tokens: 'jetons de calendrier, lus et écrits par des fonctions serveur',
  notify_request_email_log: 'journal anti-doublon des e-mails de notification',
  matricule_counters: 'compteur de matricules, incrémenté par une fonction atomique',
  schema_migrations: 'suivi des migrations appliquées',
  pointage_secrets: 'secrets de la pointeuse, jamais lisibles par le navigateur',
  connecteurs_tickets_secrets: 'clé secrète du prestataire de titres-restaurant, jamais lisible par le navigateur'
};
const sansPolitique = vivantes.filter(t => !politiques.has(t)).sort();
assert.deepStrictEqual(sansPolitique, Object.keys(SERVEUR_SEUL).sort(),
  'une table sans politique doit être listée dans SERVEUR_SEUL avec sa raison (et une table listée doit encore être sans politique)');

// 3. Aucune politique ouverte à tous, aucun RLS désactivé
for (const { f, t } of sql) {
  assert.ok(!/using\s*\(\s*true\s*\)/i.test(t), f + ' : politique « using (true) »');
  assert.ok(!/with\s+check\s*\(\s*true\s*\)/i.test(t), f + ' : politique « with check (true) »');
  assert.ok(!/disable\s+row\s+level\s+security/i.test(t), f + ' : RLS désactivé');
}

// 4. Toute fonction « security definer » fixe son search_path
let nbDefiner = 0;
for (const { f, t } of sql) {
  for (const m of t.matchAll(/create\s+(?:or\s+replace\s+)?function\s+(?:public\.)?([a-z_0-9]+)\s*\(([\s\S]*?)\)\s*returns[\s\S]*?\bas\s+\$[a-z_]*\$/gi)) {
    if (/security\s+definer/i.test(m[0])) {
      nbDefiner++;
      assert.ok(/set\s+search_path/i.test(m[0]), f + ' : la fonction ' + m[1] + ' (security definer) doit fixer son search_path');
    }
  }
}
assert.ok(nbDefiner >= 20, 'les fonctions security definer sont bien repérées (' + nbDefiner + ')');

// 5. Seules les fonctions publiques connues sont ouvertes au rôle anonyme
const PUBLIQUES = ['email_domain_has_existing_company', 'get_company_public_info'];
const ouvertes = new Set();
for (const { t } of sql) {
  for (const m of t.matchAll(/grant\s+execute\s+on\s+function\s+(?:public\.)?([a-z_0-9]+)\s*\([^)]*\)\s+to\s+([^;]+);/gi)) {
    if (/\banon\b/i.test(m[2])) ouvertes.add(m[1]);
  }
  for (const m of t.matchAll(/grant\s+(?:select|insert|update|delete|all)[^;]*\s+on\s+(?:table\s+)?(?:public\.)?"?([a-z_0-9]+)"?\s+to\s+([^;]+);/gi)) {
    assert.ok(!/\banon\b/i.test(m[2]), 'la table ' + m[1] + ' ne doit pas être ouverte au rôle anonyme');
  }
}
assert.deepStrictEqual([...ouvertes].sort(), PUBLIQUES.sort(), 'fonctions ouvertes au rôle anonyme : liste à jour dans PUBLIQUES, chacune doit être volontairement publique');

console.log('OK — securite-schema-rls-30-11.test.js (' + vivantes.length + ' tables, ' + nbDefiner + ' fonctions security definer)');
