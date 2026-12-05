'use strict';

const fs = require('fs');
const path = require('path');
const { scaleRect } = require('./calibration');

const TEMPLATES_PATH = path.join(__dirname, 'spell-templates.json');
const ROLE_ORDER = ['top', 'jungle', 'mid', 'bot', 'support'];
let cached = null;

function loadSpellTemplates() {
  if (cached) return cached;
  const data = JSON.parse(fs.readFileSync(TEMPLATES_PATH, 'utf8'));
  if (data?.version !== 1 || data.size !== 20 || !data.templates) throw new Error('Plantillas de hechizos incompatibles');
  cached = data;
  return cached;
}

function spellTemplateFiles(name) {
  const value = String(name || '').toLowerCase();
  if (!value) return [];
  if (value.includes('smite') || value.includes('castigo')) {
    return ['summoner_smite.png', 'unleashed_smite.png', '1101_smite.png', '1102_smite.png', '1103_smite.png'];
  }
  if (value.includes('flash')) return ['summoner_flash.png'];
  if (value.includes('teleport')) return ['summoner_teleport_new.png', 'unleashed_teleport_new.png'];
  if (value.includes('dot') || value.includes('ignite')) return ['summonerignite.png'];
  if (value.includes('boost')) return ['summoner_boost.png'];
  if (value.includes('exhaust')) return ['summoner_exhaust.png'];
  if (value.includes('heal')) return ['summoner_heal.png'];
  if (value.includes('haste')) return ['summoner_haste.png'];
  if (value.includes('barrier')) return ['summonerbarrier.png'];
  if (value.includes('mark')) return ['summoner_mark.png'];
  if (value.includes('mana')) return ['summonermana.png'];
  if (value.includes('backtrack')) return ['summoner_backtrack.png'];
  return [];
}

function sampleRegion(bmp, left, top, width, height, size = 20) {
  const values = new Uint8Array(size * size * 3);
  for (let y = 0; y < size; y += 1) {
    const sy0 = Math.max(0, Math.floor(top + (height * y) / size));
    const sy1 = Math.min(bmp.height, Math.ceil(top + (height * (y + 1)) / size));
    for (let x = 0; x < size; x += 1) {
      const sx0 = Math.max(0, Math.floor(left + (width * x) / size));
      const sx1 = Math.min(bmp.width, Math.ceil(left + (width * (x + 1)) / size));
      let r = 0, g = 0, b = 0, count = 0;
      for (let sy = sy0; sy < sy1; sy += 1) {
        for (let sx = sx0; sx < sx1; sx += 1) {
          const at = (sy * bmp.width + sx) * 3;
          r += bmp.data[at]; g += bmp.data[at + 1]; b += bmp.data[at + 2];
          count += 1;
        }
      }
      const target = (y * size + x) * 3;
      const divisor = Math.max(1, count);
      values[target] = Math.round(r / divisor);
      values[target + 1] = Math.round(g / divisor);
      values[target + 2] = Math.round(b / divisor);
    }
  }
  return values;
}

function metrics(values, size = 20) {
  const vector = [];
  let luminance = 0;
  let saturation = 0;
  let pixels = 0;
  for (let y = 1; y < size - 1; y += 1) {
    for (let x = 1; x < size - 1; x += 1) {
      const at = (y * size + x) * 3;
      const r = values[at], g = values[at + 1], b = values[at + 2];
      vector.push(r, g, b);
      luminance += r * 0.2126 + g * 0.7152 + b * 0.0722;
      saturation += Math.max(r, g, b) - Math.min(r, g, b);
      pixels += 1;
    }
  }
  const mean = vector.reduce((sum, value) => sum + value, 0) / vector.length;
  let variance = 0;
  for (const value of vector) variance += (value - mean) ** 2;
  return { vector, mean, deviation: Math.sqrt(variance), luminance: luminance / pixels, saturation: saturation / pixels };
}

const templateMetrics = new Map();
function metricsForTemplate(file) {
  if (!templateMetrics.has(file)) {
    const values = loadSpellTemplates().templates[file];
    if (!values) return null;
    templateMetrics.set(file, metrics(values));
  }
  return templateMetrics.get(file);
}

function correlation(a, b) {
  if (!a || !b || a.deviation < 1 || b.deviation < 1) return 0;
  let sum = 0;
  for (let index = 0; index < a.vector.length; index += 1) sum += (a.vector[index] - a.mean) * (b.vector[index] - b.mean);
  return sum / (a.deviation * b.deviation);
}

function cooldownMarkerMetrics(values, size = 20) {
  const columns = [];
  let center = 0;
  for (let x = 7; x <= 12; x += 1) {
    let line = 0;
    for (let y = 0; y < 8; y += 1) {
      const at = (y * size + x) * 3;
      const r = values[at], g = values[at + 1], b = values[at + 2];
      const white = Math.min(r, g, b) >= 130 && Math.max(r, g, b) - Math.min(r, g, b) <= 85
        && (r + g + b) / 3 >= 145;
      if (white) line += 1;
      if (y < 5 && x >= 8 && x <= 11 && white) center += 1;
    }
    columns.push(line);
  }
  return { line: Math.max(...columns), center };
}

function detectCooldownMarker(observed, template) {
  const actual = cooldownMarkerMetrics(observed);
  const reference = cooldownMarkerMetrics(template);
  // La línea nace a las 12 y llega al centro del icono. Compararla con la
  // propia plantilla evita confundir los detalles blancos de Teleport, Mark o
  // Unleashed Smite con el barrido. Oscuridad sola ya no prueba una recarga.
  const detected = actual.line >= 6 && actual.line - reference.line >= 3;
  return { detected, line: actual.line, templateLine: reference.line, center: actual.center };
}

function classify(metricsValue, marker) {
  const { correlation: similarity, brightnessRatio, saturationRatio } = metricsValue;
  if (marker?.detected) return true;
  if (similarity >= 0.68 && brightnessRatio >= 0.78 && saturationRatio >= 0.70) return false;
  return null;
}

function nativeIconDataUrl(bmp, left, top, width, height) {
  const rowSize = Math.ceil(width * 3 / 4) * 4;
  const output = Buffer.alloc(54 + rowSize * height);
  output.write('BM', 0, 'ascii');
  output.writeUInt32LE(output.length, 2);
  output.writeUInt32LE(54, 10);
  output.writeUInt32LE(40, 14);
  output.writeInt32LE(width, 18);
  output.writeInt32LE(height, 22);
  output.writeUInt16LE(1, 26);
  output.writeUInt16LE(24, 28);
  for (let y = 0; y < height; y += 1) {
    const targetRow = 54 + (height - 1 - y) * rowSize;
    for (let x = 0; x < width; x += 1) {
      const source = ((top + y) * bmp.width + left + x) * 3;
      const target = targetRow + x * 3;
      output[target] = bmp.data[source + 2];
      output[target + 1] = bmp.data[source + 1];
      output[target + 2] = bmp.data[source];
    }
  }
  return `data:image/bmp;base64,${output.toString('base64')}`;
}

const SPELL_VARIANTS = Object.freeze({
  'summoner_teleport_new.png': { name: 'SummonerTeleport_New', displayName: 'Teletransportación', variant: 'teleport' },
  'unleashed_teleport_new.png': { name: 'SummonerUnleashedTeleport', displayName: 'Teletransportación desatada', variant: 'unleashed-teleport' },
  'summoner_smite.png': { name: 'SummonerSmite', displayName: 'Castigo', variant: 'smite' },
  'unleashed_smite.png': { name: 'SummonerUnleashedSmite', displayName: 'Castigo desatado', variant: 'unleashed-smite' },
  '1101_smite.png': { name: 'SummonerPrimalSmite', displayName: 'Castigo primigenio rojo', variant: 'primal-red' },
  '1102_smite.png': { name: 'SummonerPrimalSmite', displayName: 'Castigo primigenio azul', variant: 'primal-blue' },
  '1103_smite.png': { name: 'SummonerPrimalSmite', displayName: 'Castigo primigenio verde', variant: 'primal-green' }
});

function inspectSpellIcon(bmp, baseRect, spellName) {
  const files = spellTemplateFiles(spellName);
  if (!files.length) return null;
  const rect = scaleRect(baseRect, bmp.width, bmp.height);
  const searchRadius = Math.max(1, Math.round(3 * (bmp.height / 1079)));
  let best = null;
  for (const file of files) {
    const template = metricsForTemplate(file);
    if (!template) continue;
    for (let dy = -searchRadius; dy <= searchRadius; dy += 1) {
      for (let dx = -searchRadius; dx <= searchRadius; dx += 1) {
        const left = rect.left + dx;
        const top = rect.top + dy;
        if (left < 0 || top < 0 || left + rect.width > bmp.width || top + rect.height > bmp.height) continue;
        const observed = metrics(sampleRegion(bmp, left, top, rect.width, rect.height, 20));
        const similarity = correlation(observed, template);
        if (best && similarity <= best.correlation) continue;
        best = {
          correlation: similarity,
          brightnessRatio: observed.luminance / Math.max(1, template.luminance),
          saturationRatio: observed.saturation / Math.max(1, template.saturation),
          template: file,
          offset: { x: dx, y: dy }
        };
      }
    }
  }
  if (!best) return null;
  const left = rect.left + best.offset.x;
  const top = rect.top + best.offset.y;
  const observed = sampleRegion(bmp, left, top, rect.width, rect.height, 20);
  const marker = detectCooldownMarker(observed, loadSpellTemplates().templates[best.template]);
  const variant = SPELL_VARIANTS[best.template] || null;
  const identityKnown = best.correlation >= 0.45;
  return {
    baseName: spellName,
    name: identityKnown && variant ? variant.name : spellName,
    candidateName: variant?.name || spellName,
    displayName: identityKnown ? variant?.displayName || null : null,
    icon: identityKnown ? best.template : null,
    visualVariant: identityKnown ? variant?.variant || null : null,
    identityKnown,
    onCooldown: classify(best, marker),
    cooldownMarker: marker,
    nativeIcon: marker.detected ? nativeIconDataUrl(bmp, left, top, rect.width, rect.height) : null,
    offset: best.offset,
    source: 'native-side-panel',
    correlation: best.correlation,
    brightnessRatio: best.brightnessRatio,
    saturationRatio: best.saturationRatio,
    template: best.template
  };
}

function expectedSpell(roster, side, row, slot) {
  const value = roster?.[side]?.[row]?.[slot];
  return typeof value === 'string' ? value : value?.name || null;
}

function detectSpellCooldowns(bmp, roster) {
  if (!roster || typeof roster !== 'object') return null;
  const result = { blue: [], red: [] };
  for (const [team, side] of [[1, 'blue'], [2, 'red']]) {
    for (let row = 0; row < ROLE_ORDER.length; row += 1) {
      const cells = {};
      for (const [slotIndex, slot] of ['d', 'f'].entries()) {
        const name = expectedSpell(roster, side, row, slot);
        if (!name) { cells[slot] = null; continue; }
        const x = team === 1 ? 6 : 1894;
        const y = 157 + row * 103 + slotIndex * 22;
        cells[slot] = inspectSpellIcon(bmp, [x, y, 20, 20], name);
      }
      result[side][row] = cells;
    }
  }
  return result;
}

function countSpellCells(spells) {
  let known = 0;
  let unknown = 0;
  for (const side of ['blue', 'red']) {
    for (const row of spells?.[side] || []) {
      for (const slot of ['d', 'f']) {
        const value = row?.[slot];
        if (!value) continue;
        if (typeof value.onCooldown === 'boolean') known += 1;
        else unknown += 1;
      }
    }
  }
  return { known, unknown };
}

module.exports = {
  TEMPLATES_PATH,
  ROLE_ORDER,
  SPELL_VARIANTS,
  loadSpellTemplates,
  spellTemplateFiles,
  cooldownMarkerMetrics,
  detectCooldownMarker,
  nativeIconDataUrl,
  inspectSpellIcon,
  detectSpellCooldowns,
  countSpellCells
};
