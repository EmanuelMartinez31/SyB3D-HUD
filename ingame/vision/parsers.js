'use strict';

const { normalizeDragonType, teamNumber } = require('../live/normalize');

function cleanText(value) {
  return String(value ?? '')
    .replace(/[\r\n]+/g, ' ')
    .replace(/[|]/g, 'I')
    .replace(/\s+/g, ' ')
    .trim();
}

function normalizedWords(value) {
  return cleanText(value)
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[¡!¿?.,;:_-]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function numericGlyphs(value) {
  return String(value ?? '')
    .trim()
    .replace(/[OoQ]/g, '0')
    .replace(/[Il|]/g, '1')
    .replace(/[Ss]/g, '5')
    .replace(/[Bb]/g, '8')
    .replace(/\s+/g, '');
}

function parseGoldCell(value) {
  const raw = cleanText(value);
  const normalized = numericGlyphs(raw)
    .replace(/[（]/g, '(')
    .replace(/[）]/g, ')')
    .replace(/[€$]/g, '');
  const match = /^(\d{1,6})\((\d{1,6})\)$/.exec(normalized);
  if (!match) return null;
  const current = Number(match[1]);
  const total = Number(match[2]);
  if (!Number.isSafeInteger(current) || !Number.isSafeInteger(total) || total < current) return null;
  if (total > 999999) return null;
  return { current, total, raw, normalized, confidence: 1 };
}

function parseInteger(value, { min = 0, max = 999 } = {}) {
  const normalized = numericGlyphs(value).replace(/[^0-9]/g, '');
  if (!normalized) return null;
  const parsed = Number(normalized);
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) return null;
  return parsed;
}

function parseCs(value) {
  return parseInteger(value, { min: 0, max: 999 });
}

function parseCounter(value) {
  return parseInteger(value, { min: 0, max: 99 });
}

function parseKda(value) {
  const normalized = numericGlyphs(value);
  const match = /^(\d{1,2})\/(\d{1,2})\/(\d{1,2})$/.exec(normalized);
  if (!match) return null;
  return { kills: Number(match[1]), deaths: Number(match[2]), assists: Number(match[3]) };
}

function parseTeamGold(value) {
  const raw = cleanText(value);
  const normalized = numericGlyphs(raw).replace(',', '.').replace(/[kK]$/, '');
  const match = /^(\d{1,3}(?:\.\d)?)$/.exec(normalized);
  if (match && /[kK]/.test(raw)) {
    const displayed = Number(match[1]) * 1000;
    // El HUD solo muestra décimas de K; no se presenta como oro exacto.
    return { displayed, exact: null, tolerance: 100, raw };
  }
  const integer = parseInteger(raw, { min: 0, max: 999999 });
  return integer === null ? null : { displayed: integer, exact: integer, tolerance: 0, raw };
}

function teamFromAnnouncement(words) {
  if (/\bequipo\s+azul\b/.test(words) || /\bblue\s+team\b/.test(words)) return 1;
  if (/\bequipo\s+rojo\b/.test(words) || /\bred\s+team\b/.test(words)) return 2;
  return null;
}

function parseAnnouncement(value) {
  const raw = cleanText(value);
  const words = normalizedWords(raw);
  const team = teamFromAnnouncement(words);
  if (!team || words.length < 5) return null;
  const base = { team, rawText: raw, source: 'announcement' };

  if (/\bbaron\s+nashor\b/.test(words) && /\b(mato|derroto|slain|killed|defeated)\b/.test(words)) {
    return { ...base, kind: 'baron', dragonType: null };
  }
  if (/\bheraldo\s+de\s+la\s+grieta\b/.test(words) || /\brift\s+herald\b/.test(words)) {
    if (/\b(mato|derroto|slain|killed|defeated)\b/.test(words)) {
      return { ...base, kind: 'riftHerald', dragonType: null };
    }
  }
  if (/\b(vacuolarvas|vacularvas|void\s*grubs|voidgrubs)\b/.test(words)) {
    if (/\b(mato|derroto|slain|killed|defeated)\b/.test(words)) {
      return { ...base, kind: 'grubs', dragonType: null };
    }
  }
  if (/\bdragon\b/.test(words) && /\b(mato|derroto|slain|killed|defeated)\b/.test(words)) {
    const dragonType = normalizeDragonType(words);
    if (dragonType) return { ...base, kind: 'dragon', dragonType };
  }
  return null;
}

function sameTeamGold(goldCell, teamDisplay) {
  if (!goldCell || !teamDisplay || !Number.isFinite(teamDisplay.displayed)) return null;
  return Math.abs(goldCell.total - teamDisplay.displayed) <= teamDisplay.tolerance;
}

module.exports = {
  cleanText,
  normalizedWords,
  numericGlyphs,
  parseGoldCell,
  parseInteger,
  parseCs,
  parseCounter,
  parseKda,
  parseTeamGold,
  parseAnnouncement,
  sameTeamGold,
  teamNumber
};
