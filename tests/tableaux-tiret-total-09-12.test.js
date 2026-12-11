/**
 * Revue du 09/12/2026, demandes 26 et 27 : lecture des cellules chiffrées (total, tri) et zéro affiché « - ». Le comportement dans le navigateur
 * (tri, filtre, total recalculé) a été vérifié à la main sur une page d'essai ; ici on fige les règles de lecture, qui sont le point sensible.
 */
const assert = require('assert');
const { loadAppJs } = require('./load-app-js');

try {
  const sb = loadAppJs().sandbox;
  const cel = (texte) => ({ textContent: texte, getAttribute: () => null });
  const n = (t) => sb.nombreCelluleTableau(cel(t));
  assert.strictEqual(n('12'), 12);
  assert.strictEqual(n('12,5 j'), 12.5);
  assert.strictEqual(n('1 234,50 €'), 1234.5);
  assert.strictEqual(n('1 234,50 €'), 1234.5, 'espace insécable');
  assert.strictEqual(n('-3'), -3);
  assert.strictEqual(n('8 h'), 8);
  assert.strictEqual(n(''), null);
  assert.strictEqual(n('Marie'), null);
  assert.strictEqual(n('28/05/2026'), null, 'une date n\'est pas un nombre');
  assert.strictEqual(n('06 12 34 56 78'), null, 'un téléphone n\'est pas un montant');
  assert.strictEqual(n('2 j / 10 j'), null);
  assert.strictEqual(sb.nombreCelluleTableau({ textContent: '-', getAttribute: (k) => (k === 'data-zero' ? '1' : null) }), 0, 'un zéro déjà remplacé par « - » compte pour 0');

  const remplace = (texte) => {
    const td = { children: [], textContent: texte, attrs: {}, setAttribute(k, v) { this.attrs[k] = v; } };
    sb.remplacerZerosParTiret({ querySelectorAll: () => [td] });
    return td.textContent === '-' && td.attrs['data-zero'] === '1';
  };
  ['0', '0,00 €', '0 j', '0,0', '0 jours', '0 tickets'].forEach(x => assert.ok(remplace(x), x + ' devient « - »'));
  ['10', '0,5 j', '100 €', '2026', '0,05 €', 'abc', '-', '1,0'].forEach(x => assert.ok(!remplace(x), x + ' reste tel quel'));
  const avecEnfant = { children: [{}], textContent: '0', setAttribute() { throw new Error('touché'); } };
  sb.remplacerZerosParTiret({ querySelectorAll: () => [avecEnfant] });
  console.log('OK — tableaux-tiret-total-09-12.test.js (lecture des cellules chiffrées, zéro affiché « - »)');
} catch (err) {
  console.error('ÉCHEC — tableaux-tiret-total-09-12.test.js');
  console.error(err.stack || err.message);
  process.exit(1);
}
