'use strict';

// Accesorios derivados de las siete capturas aportadas por el usuario. Solo
// conservan las ROI numéricas; el resto del fotograma es negro. Se comprimen
// con gzip para que la regresión BMP sea portable y ocupe poco en el ZIP.
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const { decodeBmp, findGlyphs } = require('../vision/recognize');
const { scaledLayout } = require('../vision/calibration');

const directory = path.join(__dirname, 'fixtures', 'vision');
const expected = {
  2: { top: ['0', '0', '0', '0', '2.5k', '0', '0', '0', '0', '2.5k'], cs: [[0, 0, 0, 0, 0], [0, 0, 0, 0, 0]] },
  3: { top: ['0', '0', '0', '0', '2.5k', '0', '0', '0', '0', '2.5k'], cs: [[0, 0, 0, 0, 0], [0, 0, 0, 0, 0]] },
  4: { top: ['1', '0', '0', '0', '16.0k', '0', '3', '0', '0', '16.1k'], cs: [[36, 58, 73, 54, 12], [72, 50, 53, 54, 18]] },
  5: { top: ['0', '0', '0', '0', '15.7k', '0', '3', '0', '0', '16.0k'], cs: [[36, 58, 73, 54, 8], [72, 50, 53, 53, 18]] },
  6: { top: ['1', '0', '0', '2', '29.9k', '1', '3', '1', '1', '29.3k'], cs: [[71, 117, 150, 118, 20], [148, 114, 105, 89, 31]] },
  8: {
    top: ['0', '0', '0', '0', '14.3k', '0', '0', '0', '0', '13.7k'],
    cs: [[30, 54, 65, 43, 7], [58, 40, 46, 53, 17]],
    gold: [['352(2002)', '875(3180)', '630(2530)', '488(4063)', '90(2540)'], ['22(3322)', '636(3011)', '201(2651)', '172(2472)', '272(2272)']]
  },
  9: { top: ['0', '0', '0', '1', '36.3k', '7', '3', '1', '2', '49.7k'], cs: [[142, 155, 105, 184, 13], [180, 155, 169, 147, 40]] }
};

const images = new Map();
for (const number of Object.keys(expected)) {
  const compressed = fs.readFileSync(path.join(directory, `image-${number}.bmp.gz`));
  images.set(number, decodeBmp(zlib.gunzipSync(compressed)));
}

function samples(number) {
  const bmp = images.get(String(number));
  const layout = scaledLayout(bmp.width, bmp.height);
  const output = [];
  const add = (rect, style, text, kind, row = null, team = null) => {
    const glyphs = findGlyphs(bmp, rect, style);
    if (glyphs.length !== text.length) throw new Error(`Segmentación ${number}:${kind}: ${glyphs.length} glifos para ${text}`);
    glyphs.forEach((glyph, index) => output.push({ glyph, rect, style, char: text[index], kind, row, team }));
  };
  for (const [teamIndex, team] of [1, 2].entries()) {
    const style = team === 1 ? 'top-blue' : 'top-red';
    const order = team === 1
      ? ['dragon', 'pit', 'grubs', 'towers', 'gold']
      : ['towers', 'grubs', 'pit', 'dragon', 'gold'];
    order.forEach((kind, index) => add(layout.topbar[team][kind], style, expected[number].top[teamIndex * 5 + index], `top-${kind}`, null, team));
    for (let row = 0; row < 5; row += 1) {
      add(layout.cs[team][row], 'score', String(expected[number].cs[teamIndex][row]), 'cs', row, team);
      if (expected[number].gold) add(layout.gold[team][row], 'score', expected[number].gold[teamIndex][row], 'gold', row, team);
    }
  }
  return output;
}

function entry(sample) {
  const { glyph, rect } = sample;
  return {
    w: glyph.w,
    h: glyph.h,
    hRatio: Number((glyph.h / rect.height).toFixed(5)),
    density: Number((glyph.area / (glyph.w * glyph.h)).toFixed(5)),
    rows: glyph.normalized
  };
}

function unique(entries) {
  const seen = new Set();
  return entries.filter(item => {
    const key = JSON.stringify(item);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function buildTemplates(exclude = null, predicate = null) {
  const styles = { score: {}, 'top-blue': {}, 'top-red': {} };
  const all = [];
  for (const number of Object.keys(expected)) {
    if (String(number) === String(exclude)) continue;
    const selected = samples(number);
    all.push(...(predicate ? selected.filter(predicate) : selected));
  }
  for (const sample of all) (styles[sample.style][sample.char] ||= []).push(entry(sample));
  for (const style of ['top-blue', 'top-red']) {
    if (!styles[style]['8'] && styles.score['8']) styles[style]['8'] = styles.score['8'].slice(0, 3);
  }
  for (const style of Object.values(styles)) {
    for (const char of Object.keys(style)) style[char] = unique(style[char]).slice(0, 18);
  }
  return { version: 1, width: 12, height: 16, styles };
}

module.exports = { expected, images, samples, buildTemplates };
