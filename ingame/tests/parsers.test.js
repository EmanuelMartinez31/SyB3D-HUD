'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  parseGoldCell,
  parseTeamGold,
  parseAnnouncement,
  parseKda
} = require('../vision/parsers');
const { scaledLayout } = require('../vision/calibration');

test('oro actual(total): acepta las diez celdas reales y conserva enteros', () => {
  assert.deepEqual(parseGoldCell('352(2002)').current, 352);
  assert.deepEqual(parseGoldCell('875 ( 3180 )').total, 3180);
  assert.deepEqual(parseGoldCell('90(2540)'), {
    current: 90, total: 2540, raw: '90(2540)', normalized: '90(2540)', confidence: 1
  });
  assert.equal(parseGoldCell('2000(90)'), null);
  assert.equal(parseGoldCell('14.3k'), null);
  assert.equal(parseGoldCell('sin lectura'), null);
});

test('oro superior redondeado sirve como control, no como total exacto', () => {
  assert.deepEqual(parseTeamGold('14.3k'), { displayed: 14300, exact: null, tolerance: 100, raw: '14.3k' });
  assert.equal(parseTeamGold('13,7K').displayed, 13700);
  assert.equal(parseTeamGold('14315').exact, 14315);
});

test('anuncios españoles reales: dragón, Vacularvas, Heraldo y Barón', () => {
  assert.deepEqual(parseAnnouncement('¡El equipo azul mató al Dragón Infernal!'), {
    team: 1,
    rawText: '¡El equipo azul mató al Dragón Infernal!',
    source: 'announcement',
    kind: 'dragon',
    dragonType: 'Infernal'
  });
  assert.equal(parseAnnouncement('¡El equipo rojo mató a las Vacuolarvas!').kind, 'grubs');
  assert.equal(parseAnnouncement('¡El equipo rojo derrotó al Heraldo de la Grieta!').kind, 'riftHerald');
  const baron = parseAnnouncement('¡El equipo rojo mató al Barón Nashor!');
  assert.equal(baron.kind, 'baron');
  assert.equal(baron.team, 2);
  assert.equal(parseAnnouncement('Las Vacularvas desaparecieron'), null);
  assert.equal(parseAnnouncement(''), null);
});

test('KDA y layout nativo conservan las filas calibradas', () => {
  assert.deepEqual(parseKda('6/0/1'), { kills: 6, deaths: 0, assists: 1 });
  const layout = scaledLayout(1919, 1079);
  assert.deepEqual(layout.gold[1][0], { left: 640, top: 861, width: 145, height: 30 });
  assert.deepEqual(layout.gold[2][4], { left: 1145, top: 1037, width: 145, height: 30 });
  assert.deepEqual(layout.cs[1][0], { left: 875, top: 861, width: 45, height: 30 });
  assert.deepEqual(layout.cs[2][4], { left: 1015, top: 1037, width: 45, height: 30 });
  assert.equal(layout.gold[1].length, 5);
  assert.equal(layout.cs[1].length, 5);
});
