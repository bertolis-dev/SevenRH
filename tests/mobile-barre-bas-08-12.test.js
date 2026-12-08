/**
 * Téléphone (retour du 08/12/2026) : barre de navigation du bas. Quatre raccourcis qui suivent les droits et les modules, plus « Menu » ;
 * rien du tout sur ordinateur ; l'élément existe dans la coquille et la feuille du menu complet est stylée dans la feuille de style.
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');

function charger(mobile) {
  if (mobile) process.env.MOBILE_PREVIEW = '1'; else delete process.env.MOBILE_PREVIEW;
  // Rechargement propre du chargeur : la requête média est évaluée au chargement de app.js.
  delete require.cache[require.resolve('./load-app-js')];
  const { loadAppJs } = require('./load-app-js');
  const api = loadAppJs();
  api.sandbox.window.SupabaseSync = new Proxy({}, { get: () => async () => ({ success: true }) });
  api.DB.init();
  return api;
}

function barrePour(role, mobile) {
  const api = charger(mobile);
  api.DB._currentEmployeeId = api.DB.getEmployees().find(e => e.role === role).id;
  api.state.view = 'dashboard';
  api.sandbox.renderSidebar();
  return api.sandbox.document.getElementById('mobile-tabbar').innerHTML;
}

try {
  for (const role of ['salarie', 'manager', 'rh', 'comptabilite']) {
    const html = barrePour(role, true);
    assert.strictEqual((html.match(/data-mobile-tab="/g) || []).length, 5, `${role} : quatre raccourcis et le bouton Menu`);
    assert.ok(html.includes('data-mobile-tab="menu"') && /Menu/.test(html), `${role} : le bouton Menu est présent`);
    assert.ok(html.includes('>Accueil<'), `${role} : l'accueil est le premier raccourci`);
    assert.ok(/class="mobile-tab active"[^>]*aria-label="[^"]*"[^>]*>\s*<span class="mobile-tab-icone">[^]*?>Accueil</.test(html), `${role} : l'accueil est marqué actif sur l'accueil`);
  }
  assert.ok(barrePour('salarie', true).includes('>Congés<'), 'le salarié a le raccourci Congés');
  assert.strictEqual(barrePour('salarie', false).trim(), '', 'sur ordinateur, la barre du bas reste vide');

  const index = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
  assert.ok(index.includes('id="mobile-tabbar"'), 'la coquille contient la barre du bas');
  const css = fs.readFileSync(path.join(__dirname, '..', 'style.css'), 'utf8');
  assert.ok(/\.mobile-tabbar \{ display: none; \}/.test(css), 'barre du bas masquée par défaut (ordinateur)');
  assert.ok(/#sidebar-nav\.open \{ display: grid; grid-template-columns: 1fr 1fr;/.test(css), 'menu complet en feuille à deux colonnes');
  assert.ok(/\.mobile-nav-toggle \{ display: none; \}/.test(css), 'le ☰ est remplacé par la barre du bas');
  console.log('OK — mobile-barre-bas-08-12.test.js (barre du bas : raccourcis selon les droits, vide sur ordinateur, menu en feuille)');
} catch (err) {
  console.error('ÉCHEC — mobile-barre-bas-08-12.test.js');
  console.error(err.stack || err.message);
  process.exit(1);
} finally {
  delete process.env.MOBILE_PREVIEW;
}
