'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { images } = require('./vision-fixtures');
const fs = require('node:fs');
const path = require('node:path');
const { detectSpellCooldowns, loadSpellTemplates, inspectSpellIcon } = require('../vision/spells');
const { recognizeVision } = require('../vision/recognize');
const { LiveStateBuilder } = require('../live/state');
const { allGameData } = require('./helpers');

function roster() {
  const value = { blue: Array.from({ length: 5 }, () => ({})), red: Array.from({ length: 5 }, () => ({})) };
  Object.assign(value.blue[1], { d: 'SummonerFlash', f: 'SummonerSmiteAvatarOffensive' });
  Object.assign(value.blue[2], { f: 'SummonerFlash' });
  Object.assign(value.blue[4], { d: 'SummonerFlash', f: 'SummonerDot' });
  Object.assign(value.red[0], { d: 'SummonerFlash', f: 'SummonerTeleport_New' });
  Object.assign(value.red[1], { f: 'SummonerFlash' });
  Object.assign(value.red[2], { d: 'SummonerTeleport_New', f: 'SummonerFlash' });
  Object.assign(value.red[3], { f: 'SummonerFlash' });
  return value;
}

test('el fotograma real distingue los seis hechizos gastados señalados y cinco listos', () => {
  const spells = detectSpellCooldowns(images.get('8'), roster());
  for (const [side, row, slot] of [
    ['blue', 1, 'd'], // Bel'Veth: Destello
    ['blue', 1, 'f'], // Bel'Veth: Castigo
    ['blue', 4, 'd'], // Fiddlesticks: Destello
    ['blue', 4, 'f'], // Fiddlesticks: Ignición
    ['red', 0, 'f'],  // Illaoi: Teletransportación
    ['red', 2, 'd']   // Syndra: Teletransportación
  ]) assert.equal(spells[side][row][slot]?.onCooldown, true, `${side} ${row} ${slot}`);

  for (const [side, row, slot] of [
    ['blue', 2, 'f'],
    ['red', 0, 'd'],
    ['red', 1, 'f'],
    ['red', 2, 'f'],
    ['red', 3, 'f']
  ]) assert.equal(spells[side][row][slot]?.onCooldown, false, `${side} ${row} ${slot}`);
});

test('recognizeVision conserva métricas y no crea segundos de cooldown', () => {
  const vision = recognizeVision(images.get('8'), { spellRoster: roster() });
  const spent = vision.spells.blue[1].d;
  assert.equal(spent.onCooldown, true);
  assert.equal(spent.source, 'native-side-panel');
  assert.equal(spent.remaining, undefined);
  assert.equal(spent.readyAt, undefined);
  assert.ok(vision.capture.spellCells >= 11);
});

test('el estado asigna por rol, conserva el último estado y nunca inventa remaining', () => {
  const builder = new LiveStateBuilder();
  const spells = { blue: Array.from({ length: 5 }, () => ({})), red: Array.from({ length: 5 }, () => ({})) };
  spells.blue[1] = {
    d: { name: 'SummonerFlash', onCooldown: true },
    f: { name: 'SummonerSmite', onCooldown: true }
  };
  spells.red[0] = { d: { name: 'SummonerFlash', onCooldown: false } };
  let state = builder.build({ allGameData: allGameData(250), vision: { spells } });
  const jungle = value => value.players.find(player => player.team === 1 && player.role === 'jungle');
  assert.equal(jungle(state).spells.d.onCooldown, true);
  assert.equal(jungle(state).spells.d.remaining, null);
  assert.equal(jungle(state).spells.d.cooldownKnown, false);
  assert.equal(jungle(state).spells.d.visualStale, false);
  assert.equal(state.players.find(player => player.team === 2 && player.role === 'top').spells.d.onCooldown, false);

  state = builder.build({ allGameData: allGameData(251) });
  assert.equal(jungle(state).spells.d.onCooldown, true);
  assert.equal(jungle(state).spells.d.visualStale, true);
  assert.equal(jungle(state).spells.d.remaining, null);

  builder.reset('nueva observacion');
  state = builder.build({ allGameData: allGameData(252) });
  assert.equal(jungle(state).spells.d.onCooldown, false);
  assert.equal(jungle(state).spells.d.source, undefined);
});

test('Teleport desatado y los tres Castigos primigenios tienen identidad visual propia', () => {
  const templates = loadSpellTemplates();
  const cases = [
    ['summoner_teleport_new.png', 'SummonerTeleport', 'SummonerTeleport_New', 'teleport'],
    ['unleashed_teleport_new.png', 'SummonerTeleport', 'SummonerUnleashedTeleport', 'unleashed-teleport'],
    ['1101_smite.png', 'SummonerSmite', 'SummonerPrimalSmite', 'primal-red'],
    ['1102_smite.png', 'SummonerSmite', 'SummonerPrimalSmite', 'primal-blue'],
    ['1103_smite.png', 'SummonerSmite', 'SummonerPrimalSmite', 'primal-green']
  ];
  for (const [file, baseName, expectedName, expectedVariant] of cases) {
    const bmp = { width: 1919, height: 1079, data: Buffer.alloc(1919 * 1079 * 3) };
    const source = Buffer.from(templates.templates[file]);
    for (let y = 0; y < 20; y += 1) source.copy(bmp.data, ((157 + y) * 1919 + 6) * 3, y * 60, (y + 1) * 60);
    const result = inspectSpellIcon(bmp, [6, 157, 20, 20], baseName);
    assert.equal(result.identityKnown, true, file);
    assert.equal(result.baseName, baseName);
    assert.equal(result.name, expectedName);
    assert.equal(result.visualVariant, expectedVariant);
    assert.equal(result.onCooldown, false);
  }
});

test('una lectura gris cambia gastado/listo sin borrar Unleashed Teleport confirmado', () => {
  const builder = new LiveStateBuilder();
  const spells = { blue: Array.from({ length: 5 }, () => ({})), red: Array.from({ length: 5 }, () => ({})) };
  spells.blue[0].d = {
    baseName: 'SummonerTeleport', name: 'SummonerUnleashedTeleport', identityKnown: true,
    displayName: 'Teletransportación desatada', icon: 'unleashed_teleport_new.png',
    visualVariant: 'unleashed-teleport', onCooldown: false
  };
  const data = allGameData(650);
  data.allPlayers[0].summonerSpells.summonerSpellOne = { displayName: 'Teletransportación' };
  let state = builder.build({ allGameData: data, vision: { spells } });
  const top = value => value.players.find(player => player.team === 1 && player.role === 'top');
  assert.equal(top(state).spells.d.name, 'SummonerUnleashedTeleport');
  assert.equal(top(state).spells.d.onCooldown, false);
  const weak = { blue: Array.from({ length: 5 }, () => ({})), red: Array.from({ length: 5 }, () => ({})) };
  weak.blue[0].d = { baseName: 'SummonerTeleport', name: 'SummonerTeleport', identityKnown: false, onCooldown: true };
  state = builder.build({ allGameData: { ...data, gameData: { gameTime: 651 } }, vision: { spells: weak } });
  assert.equal(top(state).spells.d.name, 'SummonerUnleashedTeleport');
  assert.equal(top(state).spells.d.visualVariant, 'unleashed-teleport');
  assert.equal(top(state).spells.d.onCooldown, true);
  state = builder.build({ allGameData: { ...data, gameData: { gameTime: 652 } } });
  assert.equal(top(state).spells.d.name, 'SummonerUnleashedTeleport');
  assert.equal(top(state).spells.d.visualIdentityKnown, true);
});

test('el overlay incluye Unleashed Teleport y no asigna rojo a una mascota desconocida', () => {
  const root = path.resolve(__dirname, '..');
  const catalog = fs.readFileSync(path.join(root, 'overlay/src/data-dragon.js'), 'utf8');
  const render = fs.readFileSync(path.join(root, 'overlay/src/render.js'), 'utf8');
  assert.match(catalog, /'unleashed_teleport_new\.png'/);
  assert.match(render, /SMITE_PRIMAL_BY_VARIANT/);
  assert.match(render, /return SMITE_PRIMAL_BY_PET\[petId\] \|\| null/);
  assert.doesNotMatch(render, /SMITE_PRIMAL_BY_PET\[petId\] \|\| SMITE_PRIMAL_BY_PET\[1101\]/);
  assert.match(render, /spell\?\.displayName \|\|/);
});

test('una lectura con nombre distinto no se hereda ni cambia de hechizo', () => {
  const builder = new LiveStateBuilder();
  const spells = { blue: Array.from({ length: 5 }, () => ({})), red: Array.from({ length: 5 }, () => ({})) };
  spells.blue[0] = { d: { name: 'SummonerTeleport', onCooldown: true } };
  const state = builder.build({ allGameData: allGameData(250), vision: { spells } });
  const top = state.players.find(player => player.team === 1 && player.role === 'top');
  assert.equal(top.spells.d.name, 'SummonerFlash');
  assert.equal(top.spells.d.onCooldown, false);
});
