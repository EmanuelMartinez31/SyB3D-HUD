'use strict';

const fs = require('fs');
const path = require('path');

// Los retratos circulares de los anuncios quedaron retirados: su parecido no
// identificaba de forma segura el elemento. La fuente es el historial persistente
// del HUD nativo, cuyos iconos son los mismos símbolos elementales del minimapa.
const TEMPLATES_PATH = path.join(__dirname, 'native-dragon-templates.json');
const NEXT_TEMPLATES_PATH = path.join(__dirname, 'native-next-dragon-templates.json');
let cached = null;
let cachedNext = null;
const decoded = new Map();

function loadNativeDragonTemplates() {
  if (cached) return cached;
  const data = JSON.parse(fs.readFileSync(TEMPLATES_PATH, 'utf8'));
  if (data?.version !== 1 || !Array.isArray(data.sizes) || !data.templates) {
    throw new Error('Plantillas del historial de dragones incompatibles');
  }
  cached = data;
  return cached;
}

function loadNextDragonTemplates() {
  if (cachedNext) return cachedNext;
  const data = JSON.parse(fs.readFileSync(NEXT_TEMPLATES_PATH, 'utf8'));
  if (data?.version !== 1 || data.cacheKey !== 'next-minimap-v1' || !Array.isArray(data.sizes) || !data.templates) {
    throw new Error('Plantillas del próximo dragón incompatibles');
  }
  cachedNext = data;
  return cachedNext;
}

function templatePixels(type, size, templates = loadNativeDragonTemplates()) {
  const key = `${templates.cacheKey || 'history'}:${type}:${size}`;
  if (decoded.has(key)) return decoded.get(key);
  const encoded = templates.templates[type]?.[String(size)];
  let rgba = encoded ? Buffer.from(encoded, 'base64') : null;
  if (!rgba) {
    const available = templates.sizes.map(Number).filter(value => templates.templates[type]?.[String(value)]);
    const nearest = available.sort((a, b) => Math.abs(a - size) - Math.abs(b - size))[0];
    if (!nearest) return null;
    const source = templatePixels(type, nearest, templates);
    rgba = Buffer.alloc(size * size * 4);
    for (let y = 0; y < size; y += 1) {
      const sy = ((y + 0.5) * nearest / size) - 0.5;
      const y0 = Math.max(0, Math.min(nearest - 1, Math.floor(sy)));
      const y1 = Math.min(nearest - 1, y0 + 1);
      const fy = Math.max(0, Math.min(1, sy - y0));
      for (let x = 0; x < size; x += 1) {
        const sx = ((x + 0.5) * nearest / size) - 0.5;
        const x0 = Math.max(0, Math.min(nearest - 1, Math.floor(sx)));
        const x1 = Math.min(nearest - 1, x0 + 1);
        const fx = Math.max(0, Math.min(1, sx - x0));
        for (let channel = 0; channel < 4; channel += 1) {
          const p00 = source.rgba[(y0 * nearest + x0) * 4 + channel];
          const p01 = source.rgba[(y0 * nearest + x1) * 4 + channel];
          const p10 = source.rgba[(y1 * nearest + x0) * 4 + channel];
          const p11 = source.rgba[(y1 * nearest + x1) * 4 + channel];
          rgba[(y * size + x) * 4 + channel] = Math.round(
            p00 * (1 - fx) * (1 - fy) + p01 * fx * (1 - fy)
            + p10 * (1 - fx) * fy + p11 * fx * fy
          );
        }
      }
    }
  }
  if (rgba.length !== size * size * 4) throw new Error(`Plantilla ${key} incompleta`);
  const indexes = [];
  for (let pixel = 0; pixel < size * size; pixel += 1) {
    const at = pixel * 4;
    if (rgba[at + 3] > 220 && Math.max(rgba[at], rgba[at + 1], rgba[at + 2]) > 80) indexes.push(at);
  }
  decoded.set(key, { rgba, indexes });
  return decoded.get(key);
}

function geometry(width, height) {
  const scale = height / 1079;
  return { scale, offsetX: (width - 1919 * scale) / 2 };
}

function acceptedNativeDragon(score) {
  return Boolean(score && score.distance <= 0.205 && score.margin >= 0.025);
}

function scoreNativeDragonIcon(bmp, referenceX, referenceY, templates = loadNativeDragonTemplates()) {
  const geo = geometry(bmp.width, bmp.height);
  const perType = [];
  for (const type of Object.keys(templates.templates)) {
    let best = null;
    for (const referenceSize of templates.sizes) {
      const size = Math.max(8, Math.round(referenceSize * geo.scale));
      const actual = templatePixels(type, size, templates);
      if (!actual || actual.rgba.length !== size * size * 4) continue;
      for (let dy = -4; dy <= 4; dy += 1) {
        for (let dx = -5; dx <= 5; dx += 1) {
          const left = Math.round(geo.offsetX + (referenceX + dx) * geo.scale - size / 2);
          const top = Math.round((referenceY + dy) * geo.scale - size / 2);
          if (left < 0 || top < 0 || left + size > bmp.width || top + size > bmp.height) continue;
          let sum = 0;
          for (const at of actual.indexes) {
            const pixel = at / 4;
            const x = pixel % size;
            const y = Math.floor(pixel / size);
            const observed = ((top + y) * bmp.width + left + x) * 3;
            for (let channel = 0; channel < 3; channel += 1) {
              const delta = (bmp.data[observed + channel] - actual.rgba[at + channel]) / 255;
              sum += delta * delta;
            }
          }
          const count = actual.indexes.length * 3;
          const distance = count ? Math.sqrt(sum / count) : 1;
          if (!best || distance < best.distance) best = { distance, size: referenceSize, offset: { x: dx, y: dy } };
        }
      }
    }
    if (best) perType.push({ type, ...best });
  }
  perType.sort((a, b) => a.distance - b.distance);
  const best = perType[0];
  const second = perType[1];
  const score = {
    type: best?.type ?? null,
    distance: best?.distance ?? 1,
    margin: second && best ? second.distance - best.distance : 0,
    secondType: second?.type ?? null,
    size: best?.size ?? null,
    offset: best?.offset ?? null
  };
  return { ...score, accepted: acceptedNativeDragon(score) };
}

function validCount(value) {
  return Number.isInteger(value) && value >= 0 && value <= 8;
}

function detectNativeDragonHistory(bmp, counts = {}, templates = loadNativeDragonTemplates()) {
  const output = { blue: [], red: [], invalidCounts: [] };
  for (const [side, team] of [['blue', 1], ['red', 2]]) {
    const count = counts[side] ?? counts[team];
    if (count === null || count === undefined) continue;
    if (!validCount(count)) {
      output.invalidCounts.push({ side, count });
      continue;
    }
    for (let slot = 0; slot < count; slot += 1) {
      const x = team === 1 ? 864 - 22 * (count - 1 - slot) : 1068 + 22 * slot;
      const score = scoreNativeDragonIcon(bmp, x, 73, templates);
      output[side].push({
        slot,
        type: score.accepted ? score.type : null,
        candidateType: score.accepted ? undefined : score.type,
        distance: Number(score.distance.toFixed(5)),
        margin: Number(score.margin.toFixed(5)),
        source: 'native-hud-history'
      });
    }
  }
  return output;
}

function goldenRespawnArc(bmp, referenceX, referenceY) {
  const geo = geometry(bmp.width, bmp.height);
  const cx = Math.round(geo.offsetX + referenceX * geo.scale);
  const cy = Math.round(referenceY * geo.scale);
  const inner = 9 * geo.scale;
  const outer = 16 * geo.scale;
  const radius = Math.ceil(outer);
  const sectors = Array(16).fill(0);
  let pixels = 0;
  for (let y = cy - radius; y <= cy + radius; y += 1) {
    if (y < 0 || y >= bmp.height) continue;
    for (let x = cx - radius; x <= cx + radius; x += 1) {
      if (x < 0 || x >= bmp.width) continue;
      const distance = Math.hypot(x - cx, y - cy);
      if (distance < inner || distance > outer) continue;
      const at = (y * bmp.width + x) * 3;
      const r = bmp.data[at], g = bmp.data[at + 1], b = bmp.data[at + 2];
      if (!(r >= 130 && g >= 75 && r > g * 1.08 && g > b * 1.25)) continue;
      const angle = (Math.atan2(x - cx, -(y - cy)) + Math.PI * 2) % (Math.PI * 2);
      sectors[Math.floor(angle / (Math.PI * 2) * 16) % 16] += 1;
      pixels += 1;
    }
  }
  const covered = sectors.map(value => value > 0);
  let longest = 0;
  for (let start = 0; start < 16; start += 1) {
    if (!covered[start]) continue;
    let length = 0;
    while (length < 16 && covered[(start + length) % 16]) length += 1;
    longest = Math.max(longest, length);
  }
  return { pixels, sectors: covered.filter(Boolean).length, longest };
}

function findDragonRespawnRing(bmp) {
  let best = null;
  for (let y = 986; y <= 1002; y += 2) {
    for (let x = 1811; x <= 1839; x += 2) {
      const arc = goldenRespawnArc(bmp, x, y);
      if (arc.sectors < 4 || arc.longest < 3 || arc.pixels < 9) continue;
      if (!best || arc.sectors > best.sectors || (arc.sectors === best.sectors && arc.pixels > best.pixels)) {
        best = { x, y, ...arc };
      }
    }
  }
  return best;
}

function acceptedNextDragon(score) {
  return Boolean(score && score.distance <= 0.25 && score.margin >= 0.018);
}

function acceptedAliveDragon(score) {
  // El icono vivo de la captura real mide 16 px y está centrado en la fosa.
  // Esas dos restricciones rechazan flechas de campeones y parecidos del
  // terreno que una búsqueda libre por el minimapa sí podía aceptar.
  return acceptedNativeDragon(score) && score.size === 16
    && Math.abs(score.offset?.x ?? 99) <= 2 && Math.abs(score.offset?.y ?? 99) <= 2;
}

function detectAliveDragon(bmp, templates = loadNextDragonTemplates()) {
  // Solo una reaparición elemental YA aceptada bloquea esta vía. El fuego del
  // Infernal puede formar falsos arcos dorados; el anillo por sí solo no basta.
  if (detectNextDragon(bmp, templates)?.accepted) return null;
  const score = scoreNativeDragonIcon(bmp, 1826, 991, { ...templates, sizes: [16] });
  return {
    type: acceptedAliveDragon(score) ? score.type : null,
    candidateType: score.type,
    distance: Number(score.distance.toFixed(5)),
    margin: Number(score.margin.toFixed(5)),
    accepted: acceptedAliveDragon(score),
    source: 'native-minimap-alive'
  };
}

function detectNextDragon(bmp, templates = loadNextDragonTemplates()) {
  const ring = findDragonRespawnRing(bmp);
  if (!ring) return null;
  const score = scoreNativeDragonIcon(bmp, ring.x, ring.y - 4, templates);
  return {
    type: acceptedNextDragon(score) ? score.type : null,
    candidateType: score.type,
    distance: Number(score.distance.toFixed(5)),
    margin: Number(score.margin.toFixed(5)),
    ring,
    accepted: acceptedNextDragon(score),
    source: 'native-minimap-respawn'
  };
}

function detectDragons(bmp, counts = {}, templates = loadNativeDragonTemplates(), nextTemplates = loadNextDragonTemplates()) {
  return {
    history: detectNativeDragonHistory(bmp, counts, templates),
    next: detectNextDragon(bmp, nextTemplates),
    alive: detectAliveDragon(bmp, nextTemplates)
  };
}

module.exports = {
  TEMPLATES_PATH,
  NEXT_TEMPLATES_PATH,
  loadNativeDragonTemplates,
  loadNextDragonTemplates,
  geometry,
  acceptedNativeDragon,
  scoreNativeDragonIcon,
  detectNativeDragonHistory,
  goldenRespawnArc,
  findDragonRespawnRing,
  acceptedNextDragon,
  detectNextDragon,
  acceptedAliveDragon,
  detectAliveDragon,
  detectDragons
};
