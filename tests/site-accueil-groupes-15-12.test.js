/** 15/12/2026 — page d'accueil : chaque module est présenté dans un seul thème, avec son index d'origine. */
const assert = require('assert');
const { loadAppJs } = require('./load-app-js');
const api = loadAppJs();
const sb = api.sandbox;
const features = vm_eval('LANDING_FEATURES'), groupes = vm_eval('LANDING_FEATURE_GROUPES');
function vm_eval(nom) { return require('vm').runInContext(nom, sb); }
const titres = features.map(f => f.title);
const listes = groupes.flatMap(g => g.titres);
assert.deepStrictEqual([...listes].sort(), [...titres].sort(), 'chaque module est dans un thème, une seule fois');
console.log('OK — site-accueil-groupes-15-12.test.js');
