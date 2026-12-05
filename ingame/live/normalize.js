'use strict';

function finite(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function number(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function text(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : '';
}

function teamNumber(value) {
  const raw = String(value ?? '').trim().toUpperCase();
  if (raw === 'ORDER' || raw === 'BLUE' || raw === 'AZUL' || raw === '1') return 1;
  if (raw === 'CHAOS' || raw === 'RED' || raw === 'ROJO' || raw === '2') return 2;
  return null;
}

function sideForTeam(team) {
  return team === 1 ? 'order' : team === 2 ? 'chaos' : 'neutral';
}

function normalizeName(value) {
  return text(value)
    .replace(/#.*$/, '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-zA-Z0-9]/g, '')
    .toLowerCase();
}

function championIdentifier(player) {
  const raw = text(player?.rawChampionName);
  const fromRaw = raw.replace(/^game_character_displayname_/i, '');
  return fromRaw || text(player?.championName) || null;
}

function normalizeRole(value) {
  const raw = String(value ?? '').trim().toUpperCase();
  const roles = {
    TOP: 'top',
    JUNGLE: 'jungle',
    MIDDLE: 'mid',
    MID: 'mid',
    BOTTOM: 'bot',
    BOT: 'bot',
    ADC: 'bot',
    UTILITY: 'support',
    SUPPORT: 'support',
    SUP: 'support'
  };
  return roles[raw] || null;
}

function normalizeDragonType(value) {
  const raw = text(value)
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();
  const aliases = [
    [/\b(fire|infernal)\b/, 'Infernal'],
    [/\b(earth|mountain|montana)\b/, 'Mountain'],
    [/\b(water|ocean|oceano)\b/, 'Ocean'],
    [/\b(air|cloud|nube|aire)\b/, 'Cloud'],
    [/\b(hextech)\b/, 'Hextech'],
    [/\b(chemtech|quimtech)\b/, 'Chemtech'],
    [/\b(elder|ancestral|anciano)\b/, 'Elder']
  ];
  for (const [pattern, canonical] of aliases) if (pattern.test(raw)) return canonical;
  return null;
}

function sumKnown(items, selector) {
  let found = false;
  let total = 0;
  for (const item of items) {
    const value = finite(selector(item));
    if (value === null) continue;
    found = true;
    total += value;
  }
  return found ? total : null;
}

function clone(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

module.exports = {
  finite,
  number,
  text,
  teamNumber,
  sideForTeam,
  normalizeName,
  championIdentifier,
  normalizeRole,
  normalizeDragonType,
  sumKnown,
  clone
};
