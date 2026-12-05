'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { recognizeVision, recognizeRegion, loadTemplates } = require('../vision/recognize');
const { scaledLayout } = require('../vision/calibration');
const { expected, images, buildTemplates } = require('./vision-fixtures');

function readTop(number, templates) {
  const bmp = images.get(String(number));
  const layout = scaledLayout(bmp.width, bmp.height);
  const values = [];
  for (const team of [1, 2]) {
    const style = team === 1 ? 'top-blue' : 'top-red';
    const order = team === 1
      ? ['dragon', 'pit', 'grubs', 'towers', 'gold']
      : ['towers', 'grubs', 'pit', 'dragon', 'gold'];
    for (const kind of order) {
      const type = kind === 'gold' ? 'teamGold' : 'counter';
      values.push(recognizeRegion(bmp, layout.topbar[team][kind], style, type, templates)?.text ?? null);
    }
  }
  return values;
}

test('siete capturas reales: 70 lecturas superiores, 70 CS y diez oros coinciden', () => {
  const templates = loadTemplates();
  let csRead = 0;
  let goldRead = 0;
  for (const number of Object.keys(expected)) {
    const bmp = images.get(number);
    const layout = scaledLayout(bmp.width, bmp.height);
    const actual = recognizeVision(bmp, { templates });
    assert.deepEqual(readTop(number, templates), expected[number].top, `barra superior ${number}`);
    for (const [teamIndex, side] of ['blue', 'red'].entries()) {
      assert.deepEqual(actual.scoreboard[side].map(row => row.cs), expected[number].cs[teamIndex], `CS ${number}:${side}`);
      csRead += 5;
      if (!expected[number].gold) continue;
      for (let row = 0; row < 5; row += 1) {
        const value = recognizeRegion(bmp, layout.gold[teamIndex + 1][row], 'score', 'gold', templates)?.text ?? null;
        assert.equal(value, expected[number].gold[teamIndex][row], `oro ${number}:${side}:${row}`);
        goldRead += 1;
      }
    }
  }
  assert.equal(csRead, 70);
  assert.equal(goldRead, 10);
});

test('leave-one-image-out no acepta ninguna cifra distinta de la etiqueta', () => {
  const errors = [];
  const omissions = [];
  let csAccepted = 0;
  for (const excluded of Object.keys(expected)) {
    const templates = buildTemplates(excluded);
    readTop(excluded, templates).forEach((actual, index) => {
      const wanted = expected[excluded].top[index];
      if (actual === null) omissions.push(`${excluded}:top:${index}`);
      else if (actual !== wanted) errors.push(`${excluded}:top:${index}:${actual}!=${wanted}`);
    });
    const bmp = images.get(excluded);
    const layout = scaledLayout(bmp.width, bmp.height);
    for (const [teamIndex, team] of [1, 2].entries()) {
      for (let row = 0; row < 5; row += 1) {
        const actual = recognizeRegion(bmp, layout.cs[team][row], 'score', 'cs', templates)?.text ?? null;
        const wanted = String(expected[excluded].cs[teamIndex][row]);
        if (actual === null) omissions.push(`${excluded}:cs:${team}:${row}`);
        else {
          csAccepted += 1;
          if (actual !== wanted) errors.push(`${excluded}:cs:${team}:${row}:${actual}!=${wanted}`);
        }
      }
    }
    if (expected[excluded].gold) {
      for (const [teamIndex, team] of [1, 2].entries()) {
        for (let row = 0; row < 5; row += 1) {
          const actual = recognizeRegion(bmp, layout.gold[team][row], 'score', 'gold', templates)?.text ?? null;
          const wanted = expected[excluded].gold[teamIndex][row];
          if (actual === null) omissions.push(`${excluded}:gold:${team}:${row}`);
          else if (actual !== wanted) errors.push(`${excluded}:gold:${team}:${row}:${actual}!=${wanted}`);
        }
      }
    }
  }
  assert.deepEqual(errors, []);
  assert.equal(csAccepted, 70);
  assert.deepEqual(omissions, [
    '5:top:4', '6:top:4', '8:top:4',
    ...[1, 2].flatMap(team => [0, 1, 2, 3, 4].map(row => `8:gold:${team}:${row}`)),
    '9:top:9'
  ], 'cuatro oros superiores y las diez celdas sin otra captura de oro quedan omitidos');
});

test('holdout de filas de oro: entrenar unas filas no impide leer las restantes', () => {
  for (const [train, testRows] of [[row => row < 3, row => row >= 3], [row => row >= 3, row => row < 3]]) {
    const templates = buildTemplates(null, sample => sample.kind !== 'gold' || train(sample.row));
    const bmp = images.get('8');
    const layout = scaledLayout(bmp.width, bmp.height);
    for (const [teamIndex, team] of [1, 2].entries()) {
      for (let row = 0; row < 5; row += 1) {
        if (!testRows(row)) continue;
        const actual = recognizeRegion(bmp, layout.gold[team][row], 'score', 'gold', templates)?.text ?? null;
        assert.equal(actual, expected[8].gold[teamIndex][row]);
      }
    }
  }
});
