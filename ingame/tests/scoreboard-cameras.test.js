'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const css = fs.readFileSync(path.join(__dirname, '../overlay/src/styles.css'), 'utf8');

function declarations(selector) {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = css.match(new RegExp(`${escaped}\\s*\\{([^}]*)\\}`));
  assert.ok(match, `Falta la regla ${selector}`);
  const body = match[1].replace(/\/\*[\s\S]*?\*\//g, '');
  return Object.fromEntries([...body.matchAll(/([\w-]+)\s*:\s*([^;]+)/g)]
    .map(entry => [entry[1], entry[2].trim()]));
}

function pixels(rule, property) {
  const value = declarations(rule)[property];
  assert.ok(value === '0' || value?.endsWith('px'), `${rule}: ${property} debe estar en px`);
  return Number.parseFloat(value);
}

test('la tabla 5v5 reserva 216 px de cada cámara sin solapamientos', () => {
  const table = '.scoreboard';
  assert.equal(pixels(table, 'left'), 523);
  assert.equal(pixels(table, 'width'), 874);
  assert.equal(pixels(table, 'height'), 262);
  assert.equal(pixels(table, 'bottom'), 0);
  assert.equal(pixels('.camara', 'width'), 216);
  assert.equal(pixels('.camara', 'height'), 262);
  assert.equal(pixels('.camara-izq', 'left') + pixels('.camara', 'width'), pixels(table, 'left'));
  assert.equal(pixels('.camara-der', 'left'), pixels(table, 'left') + pixels(table, 'width'));
  assert.equal(pixels('.camara-der', 'left') + pixels('.camara', 'width'), 1613);
  assert.equal(pixels('.teams-grid', 'height'), 260);
  assert.equal(pixels('.player-row', 'height'), 52);
  assert.doesNotMatch(css, /body\[data-modo="5v5"\]\s+\.scoreboard\s*\{/,
    'un override 5v5 no puede volver a invadir las cámaras');
});

test('la corrección de la tabla no altera la barra superior ni 1v1/2v2', () => {
  assert.equal(pixels('body[data-modo="5v5"] .topbar', 'left'), 340);
  assert.equal(pixels('body[data-modo="5v5"] .topbar', 'width'), 1240);
  assert.equal(pixels('body[data-modo="5v5"] .topbar', 'height'), 108);
  for (const mode of ['1v1', '2v2']) {
    assert.equal(pixels(`body[data-modo="${mode}"] .scoreboard`, 'left'), 420);
    assert.equal(pixels(`body[data-modo="${mode}"] .scoreboard`, 'width'), 1080);
  }
  assert.equal(pixels('body[data-modo="1v1"] .scoreboard', 'height'), 128);
  assert.equal(pixels('body[data-modo="2v2"] .scoreboard', 'height'), 212);
});
