'use strict';

// ROIs pequeñas de los controles aportados; no se distribuyen fotogramas
// completos ni datos de partidas. El resto del lienzo de prueba queda negro.
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const data = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'vision', 'native-visual-rois.json'), 'utf8'));

function paste(target, region) {
  const source = zlib.inflateSync(Buffer.from(region.data, 'base64'));
  for (let y = 0; y < region.height; y += 1) {
    const from = y * region.width * 3;
    const to = ((region.y + y) * target.width + region.x) * 3;
    source.copy(target.data, to, from, from + region.width * 3);
  }
}

function visualFrame(number, names = ['history']) {
  const frame = { width: 1919, height: 1079, data: Buffer.alloc(1919 * 1079 * 3) };
  const regions = data.regions[String(number)];
  if (!regions) throw new Error(`No hay ROI visual ${number}`);
  for (const name of names) paste(frame, regions[name]);
  return frame;
}

module.exports = { visualFrame };
