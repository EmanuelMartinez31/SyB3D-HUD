'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

async function loadCatalogModule() {
  const source = fs.readFileSync(path.join(__dirname, '..', 'overlay', 'src', 'data-dragon.js'), 'utf8');
  const url = `data:text/javascript;base64,${Buffer.from(source).toString('base64')}`;
  return import(url);
}

test('las variantes de hechizo conservan su clave pero resuelven el icono base', async () => {
  const { canonicalSpellName } = await loadCatalogModule();
  assert.equal(canonicalSpellName('SummonerFlash'), 'SummonerFlash');
  assert.equal(canonicalSpellName('SummonerSmiteAvatarOffensive'), 'SummonerSmite');
  assert.equal(canonicalSpellName('SummonerFlashPerksHextechFlashtraptionV2'), 'SummonerFlash');
  assert.equal(canonicalSpellName('SummonerTeleport_New'), 'SummonerTeleport');
  assert.equal(canonicalSpellName('SummonerDot'), 'SummonerDot');
});

test('los retratos usan el id exacto de Data Dragon para nombres internos de Live Client', async () => {
  const originalFetch = global.fetch;
  global.fetch = async url => {
    const value = String(url);
    const payload = value.includes('/api/versions.json') ? ['16.23.1']
      : value.includes('/champion.json') ? { data: {
        Fiddlesticks: { id: 'Fiddlesticks', name: 'Fiddlesticks', key: '9' },
        Chogath: { id: 'Chogath', name: "Cho'Gath", key: '31' },
        Velkoz: { id: 'Velkoz', name: "Vel'Koz", key: '161' }
      } }
      : value.includes('/runesReforged.json') || value.includes('/v1/items.json') ? []
      : { data: {} };
    return { ok: true, json: async () => payload };
  };
  try {
    const { loadGameCatalog } = await loadCatalogModule();
    const catalog = await loadGameCatalog();
    assert.equal(catalog.championUrl('FiddleSticks'), 'https://ddragon.leagueoflegends.com/cdn/16.23.1/img/champion/Fiddlesticks.png');
    assert.equal(catalog.championUrl('ChoGath'), 'https://ddragon.leagueoflegends.com/cdn/16.23.1/img/champion/Chogath.png');
    assert.equal(catalog.championUrl('VelKoz'), 'https://ddragon.leagueoflegends.com/cdn/16.23.1/img/champion/Velkoz.png');
  } finally {
    global.fetch = originalFetch;
  }
});

test('el catalogo acepta keystone + arboles de Live Client y runas completas del sensor', async () => {
  const { secondaryStyleForIds, runeEntryForId } = await loadCatalogModule();
  const styles = new Map([
    [8000, { id: 8000, name: 'Precisión', icon: 'precision.png' }],
    [8400, { id: 8400, name: 'Valor', icon: 'resolve.png' }]
  ]);
  const runes = new Map([
    [8008, { id: 8008, styleId: 8000, name: 'Cadencia letal' }],
    [8410, { id: 8410, styleId: 8400, name: 'Runa secundaria' }]
  ]);
  assert.equal(secondaryStyleForIds([8008, 8000, 8400], runes, styles), styles.get(8400));
  assert.equal(secondaryStyleForIds([8008, 8410], runes, styles), styles.get(8400));
  assert.equal(runeEntryForId(8400, runes, styles), styles.get(8400));
  assert.equal(secondaryStyleForIds([8008, 8000], runes, styles), null);
});
