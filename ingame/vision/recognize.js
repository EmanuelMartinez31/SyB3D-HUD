'use strict';

const fs = require('fs');
const path = require('path');
const { scaledLayout } = require('./calibration');
const { detectDragons } = require('./dragons');
const { detectSpellCooldowns, countSpellCells } = require('./spells');

const TEMPLATE_PATH = path.join(__dirname, 'templates.json');
let cachedTemplates = null;

function loadTemplates(file = TEMPLATE_PATH) {
  if (file === TEMPLATE_PATH && cachedTemplates) return cachedTemplates;
  const data = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (data?.version !== 1 || !data.styles) throw new Error('Plantillas OCR incompatibles');
  if (file === TEMPLATE_PATH) cachedTemplates = data;
  return data;
}

function decodeBmp(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 54 || buffer.toString('ascii', 0, 2) !== 'BM') {
    throw new Error('El fotograma no es un BMP');
  }
  const offset = buffer.readUInt32LE(10);
  const dib = buffer.readUInt32LE(14);
  if (dib < 40) throw new Error('Cabecera BMP no compatible');
  const width = buffer.readInt32LE(18);
  const signedHeight = buffer.readInt32LE(22);
  const height = Math.abs(signedHeight);
  const bpp = buffer.readUInt16LE(28);
  const compression = buffer.readUInt32LE(30);
  if (width <= 0 || height <= 0 || ![24, 32].includes(bpp) || compression !== 0) {
    throw new Error(`BMP no compatible: ${width}x${signedHeight}, ${bpp} bpp, compresión ${compression}`);
  }
  const bytes = bpp / 8;
  const rowSize = Math.floor((bpp * width + 31) / 32) * 4;
  if (offset + rowSize * height > buffer.length) throw new Error('BMP incompleto');
  const data = Buffer.allocUnsafe(width * height * 3);
  const topDown = signedHeight < 0;
  for (let y = 0; y < height; y += 1) {
    const sourceRow = offset + (topDown ? y : height - 1 - y) * rowSize;
    for (let x = 0; x < width; x += 1) {
      const source = sourceRow + x * bytes;
      const target = (y * width + x) * 3;
      data[target] = buffer[source + 2];
      data[target + 1] = buffer[source + 1];
      data[target + 2] = buffer[source];
    }
  }
  return { width, height, data };
}

function isForeground(r, g, b, style) {
  if (style === 'top-blue') return b >= 90 && g >= 60 && b > r + 18 && g > r + 8;
  if (style === 'top-red') return r >= 90 && r > g + 24 && r > b + 18;
  // Las celdas del marcador contienen únicamente texto blanco o amarillo.
  // Un umbral de luminancia conserva también su antialias.
  const luminance = (r * 3 + g * 6 + b) / 10;
  return luminance >= 82 && Math.max(r, g, b) >= 120;
}

function regionMask(bmp, rect, style) {
  const mask = new Uint8Array(rect.width * rect.height);
  for (let y = 0; y < rect.height; y += 1) {
    for (let x = 0; x < rect.width; x += 1) {
      const source = ((rect.top + y) * bmp.width + rect.left + x) * 3;
      if (isForeground(bmp.data[source], bmp.data[source + 1], bmp.data[source + 2], style)) {
        mask[y * rect.width + x] = 1;
      }
    }
  }
  return mask;
}

function normalizeMask(mask, width, height, templateWidth = 12, templateHeight = 16) {
  const rows = [];
  for (let y = 0; y < templateHeight; y += 1) {
    const sourceY = Math.min(height - 1, Math.floor(((y + 0.5) / templateHeight) * height));
    let row = '';
    for (let x = 0; x < templateWidth; x += 1) {
      const sourceX = Math.min(width - 1, Math.floor(((x + 0.5) / templateWidth) * width));
      row += mask[sourceY * width + sourceX] ? '1' : '0';
    }
    rows.push(row);
  }
  return rows;
}

function componentMask(mask, width, height, component) {
  const output = new Uint8Array(component.w * component.h);
  for (const index of component.pixels) {
    const x = index % width - component.x;
    const y = Math.floor(index / width) - component.y;
    output[y * component.w + x] = 1;
  }
  return output;
}

function findGlyphs(bmp, rect, style) {
  const mask = regionMask(bmp, rect, style);
  const visited = new Uint8Array(mask.length);
  const components = [];
  const maxHeight = Math.max(6, Math.floor(rect.height * 0.88));
  const maxWidth = Math.max(8, Math.floor(rect.height * 0.95));
  const maxArea = Math.floor(mask.length * 0.42);

  for (let start = 0; start < mask.length; start += 1) {
    if (!mask[start] || visited[start]) continue;
    const queue = [start];
    visited[start] = 1;
    const pixels = [];
    let minX = rect.width;
    let minY = rect.height;
    let maxX = -1;
    let maxY = -1;
    for (let head = 0; head < queue.length; head += 1) {
      const index = queue[head];
      pixels.push(index);
      const x = index % rect.width;
      const y = Math.floor(index / rect.width);
      minX = Math.min(minX, x);
      minY = Math.min(minY, y);
      maxX = Math.max(maxX, x);
      maxY = Math.max(maxY, y);
      for (let dy = -1; dy <= 1; dy += 1) {
        for (let dx = -1; dx <= 1; dx += 1) {
          // Cuatro vecinos: el antialias puede unir dos caracteres por una
          // esquina (en la captura real, «3k»). Ocho vecinos los fusionaba.
          if (Math.abs(dx) + Math.abs(dy) !== 1) continue;
          const nx = x + dx;
          const ny = y + dy;
          if (nx < 0 || nx >= rect.width || ny < 0 || ny >= rect.height) continue;
          const next = ny * rect.width + nx;
          if (mask[next] && !visited[next]) {
            visited[next] = 1;
            queue.push(next);
          }
        }
      }
    }
    const w = maxX - minX + 1;
    const h = maxY - minY + 1;
    if (h < 3 || h > maxHeight || w > maxWidth || pixels.length < 3 || pixels.length > maxArea) continue;
    components.push({ x: minX, y: minY, w, h, area: pixels.length, pixels });
  }

  // Todos los caracteres de una cifra comparten línea base. Esto elimina
  // restos de bordes o iconos sin intentar convertirlos en números.
  const tolerance = Math.max(4, rect.height * 0.19);
  let best = [];
  let bestArea = -1;
  for (const component of components) {
    const baseline = component.y + component.h;
    const group = components.filter(other => Math.abs((other.y + other.h) - baseline) <= tolerance);
    const area = group.reduce((sum, item) => sum + item.area, 0);
    if (group.length > best.length || (group.length === best.length && area > bestArea)) {
      best = group;
      bestArea = area;
    }
  }
  return best.sort((a, b) => a.x - b.x).map(component => ({
    ...component,
    normalized: normalizeMask(componentMask(mask, rect.width, rect.height, component), component.w, component.h)
  }));
}

function glyphDistance(glyph, template, rect) {
  let intersection = 0;
  let union = 0;
  let lhsCount = 0;
  let rhsCount = 0;
  for (let y = 0; y < 16; y += 1) {
    for (let x = 0; x < 12; x += 1) {
      const a = glyph.normalized[y][x] === '1';
      const b = template.rows[y][x] === '1';
      if (a && b) intersection += 1;
      if (a || b) union += 1;
      if (a) lhsCount += 1;
      if (b) rhsCount += 1;
    }
  }
  if (!union) return 1;
  const shape = 1 - (2 * intersection) / Math.max(1, lhsCount + rhsCount);
  const aspect = Math.abs(Math.log((glyph.w / glyph.h) / (template.w / template.h)));
  const height = Math.abs((glyph.h / rect.height) - template.hRatio);
  const density = Math.abs((glyph.area / (glyph.w * glyph.h)) - template.density);
  return Math.min(1, shape * 0.76 + (union ? 1 - intersection / union : 1) * 0.10
    + Math.min(0.16, aspect * 0.07) + Math.min(0.12, height * 0.45) + Math.min(0.10, density * 0.18));
}

function enclosedHoles(rows) {
  const height = rows.length;
  const width = rows[0]?.length || 0;
  const visited = new Uint8Array(width * height);
  let holes = 0;
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const start = y * width + x;
      if (rows[y][x] === '1' || visited[start]) continue;
      const queue = [[x, y]];
      visited[start] = 1;
      let outside = false;
      for (let head = 0; head < queue.length; head += 1) {
        const [px, py] = queue[head];
        if (px === 0 || py === 0 || px === width - 1 || py === height - 1) outside = true;
        for (const [nx, ny] of [[px - 1, py], [px + 1, py], [px, py - 1], [px, py + 1]]) {
          if (nx < 0 || ny < 0 || nx >= width || ny >= height || rows[ny][nx] === '1') continue;
          const next = ny * width + nx;
          if (!visited[next]) { visited[next] = 1; queue.push([nx, ny]); }
        }
      }
      if (!outside) holes += 1;
    }
  }
  return holes;
}

function classifyGlyph(glyph, templates, style, rect) {
  const byCharacter = new Map();
  const candidates = [];
  const group = templates.styles[style] || {};
  for (const [character, entries] of Object.entries(group)) {
    for (const template of entries) {
      const candidate = { character, distance: glyphDistance(glyph, template, rect) };
      candidates.push(candidate);
      const previous = byCharacter.get(character);
      if (!previous || candidate.distance < previous.distance) byCharacter.set(character, candidate);
    }
  }
  candidates.sort((a, b) => a.distance - b.distance);
  let best = candidates[0];
  const second = candidates[1];
  const holes = enclosedHoles(glyph.normalized);
  const zero = byCharacter.get('0');
  const eight = byCharacter.get('8');
  // Un 8 con los dos huecos conservados no puede convertirse en 0 aunque la
  // única plantilla superior disponible se parezca más al 0 por antialias.
  if (holes >= 2 && best && ['0', '8'].includes(best.character) && eight?.distance <= 0.36) {
    best = { ...eight, structural: 'two-enclosed-holes' };
  }
  // En validación cruzada, los caracteres correctos quedaron por debajo de
  // 0.23; un 4 nunca visto llegó a 0.35 contra 0. Se rechaza en vez de adivinar.
  const distanceLimit = best?.structural ? 0.36 : 0.29;
  if (!best || best.distance > distanceLimit) return { character: null, confidence: 0, distance: best?.distance ?? 1, holes };
  const runnerUp = best.structural ? zero : second;
  if (!best.structural && runnerUp && best.distance > 0.16 && runnerUp.distance - best.distance < 0.012) {
    return { character: null, confidence: 1 - best.distance, distance: best.distance, ambiguous: true, holes };
  }
  return { character: best.character, confidence: 1 - best.distance, distance: best.distance, holes, structural: best.structural };
}

const VALID = {
  counter: /^\d{1,2}$/,
  cs: /^\d{1,3}$/,
  gold: /^\d{1,6}\(\d{1,6}\)$/,
  teamGold: /^\d{1,3}(?:\.\d)?k$/
};

function recognizeRegion(bmp, rect, style, kind, templates = loadTemplates()) {
  const glyphs = findGlyphs(bmp, rect, style);
  if (!glyphs.length) return null;
  const classified = glyphs.map(glyph => ({ ...classifyGlyph(glyph, templates, style, rect), x: glyph.x, y: glyph.y }));
  if (classified.some(glyph => glyph.character === null)) return null;
  const text = classified.map(glyph => glyph.character).join('');
  if (!VALID[kind]?.test(text)) return null;
  return {
    text,
    confidence: Math.min(...classified.map(glyph => glyph.confidence)),
    glyphs: classified
  };
}

function recognizeVision(buffer, options = {}) {
  const bmp = Buffer.isBuffer(buffer) ? decodeBmp(buffer) : buffer;
  const templates = options.templates || loadTemplates();
  const layout = scaledLayout(bmp.width, bmp.height);
  const topbar = {};
  let topCount = 0;
  for (const team of [1, 2]) {
    const side = team === 1 ? 'blue' : 'red';
    const style = team === 1 ? 'top-blue' : 'top-red';
    const target = {};
    for (const kind of ['dragon', 'pit', 'grubs', 'towers']) {
      const read = recognizeRegion(bmp, layout.topbar[team][kind], style, 'counter', templates);
      if (read) {
        target[kind] = Number(read.text);
        topCount += 1;
      }
    }
    const gold = recognizeRegion(bmp, layout.topbar[team].gold, style, 'teamGold', templates);
    if (gold) {
      target.gold = gold.text;
      topCount += 1;
    }
    topbar[side] = target;
  }

  const scoreboard = { visible: false, mode: null, blue: [], red: [] };
  let goldRows = 0;
  let csRows = 0;
  for (const team of [1, 2]) {
    const side = team === 1 ? 'blue' : 'red';
    for (let row = 0; row < 5; row += 1) {
      const gold = recognizeRegion(bmp, layout.gold[team][row], 'score', 'gold', templates);
      const cs = recognizeRegion(bmp, layout.cs[team][row], 'score', 'cs', templates);
      if (gold) goldRows += 1;
      if (cs) csRows += 1;
      scoreboard[side].push({ gold: gold?.text ?? null, cs: cs ? Number(cs.text) : null });
    }
  }
  if (options.mode === '2v2' && ['blue','red'].every(side => scoreboard[side].slice(0,2).every(cell => Number.isInteger(cell.cs)))) {
    scoreboard.visible = true;
    scoreboard.mode = 'cs';
  } else if (goldRows >= 8 && csRows >= 8) {
    scoreboard.visible = true;
    scoreboard.mode = 'gold';
  } else if (csRows >= 8) {
    scoreboard.visible = true;
    scoreboard.mode = 'cs';
  }

  // En Abismo 2v2 no hay dragones: una dependencia de sus plantillas no
  // debe impedir que se entregue el OCR del marcador de CS.
  const dragons = options.mode === '2v2'
    ? { history: { blue: [], red: [], invalidCounts: [] }, next: null, alive: null }
    : detectDragons(bmp, {
      blue: topbar.blue.dragon,
      red: topbar.red.dragon
    });
  const spells = detectSpellCooldowns(bmp, options.spellRoster);
  const spellCells = countSpellCells(spells);
  return {
    topbar,
    scoreboard,
    spells,
    dragonHistory: dragons.history,
    dragonSpawn: dragons.alive?.accepted ? {
      type: dragons.alive.type,
      source: dragons.alive.source,
      distance: dragons.alive.distance,
      margin: dragons.alive.margin
    } : null,
    dragonNext: dragons.next?.accepted ? {
      type: dragons.next.type,
      source: dragons.next.source,
      distance: dragons.next.distance,
      margin: dragons.next.margin
    } : null,
    announcements: [],
    viewport: { width: bmp.width, height: bmp.height },
    capture: {
      at: options.at || new Date().toISOString(),
      source: 'windows-bmp',
      templates: templates.version,
      topRegions: topCount,
      goldRows,
      csRows,
      spellCells: spellCells.known,
      spellUnknown: spellCells.unknown,
      nextDragon: dragons.next ? {
        type: dragons.next.accepted ? dragons.next.type : null,
        candidateType: dragons.next.candidateType,
        distance: dragons.next.distance,
        margin: dragons.next.margin,
        ring: dragons.next.ring
      } : null,
      dragonHistory: {
        blue: dragons.history.blue.map(({ type, distance, margin }) => ({ type, distance, margin })),
        red: dragons.history.red.map(({ type, distance, margin }) => ({ type, distance, margin })),
        invalidCounts: dragons.history.invalidCounts
      }
    }
  };
}

module.exports = {
  TEMPLATE_PATH,
  loadTemplates,
  decodeBmp,
  isForeground,
  regionMask,
  normalizeMask,
  findGlyphs,
  glyphDistance,
  classifyGlyph,
  recognizeRegion,
  recognizeVision
};
