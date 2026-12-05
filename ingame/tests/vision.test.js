'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { decodeBmp, loadTemplates } = require('../vision/recognize');
const { WindowsVisionService, SOURCE_PATH } = require('../vision/windows');

function tinyBmp() {
  // Dos píxeles 24 bpp, una fila de ocho bytes con padding: rojo y verde.
  const buffer = Buffer.alloc(62);
  buffer.write('BM', 0, 'ascii');
  buffer.writeUInt32LE(62, 2);
  buffer.writeUInt32LE(54, 10);
  buffer.writeUInt32LE(40, 14);
  buffer.writeInt32LE(2, 18);
  buffer.writeInt32LE(1, 22);
  buffer.writeUInt16LE(1, 26);
  buffer.writeUInt16LE(24, 28);
  buffer.writeUInt32LE(0, 30);
  buffer[54] = 0; buffer[55] = 0; buffer[56] = 255;
  buffer[57] = 0; buffer[58] = 255; buffer[59] = 0;
  return buffer;
}

test('el BMP nativo se decodifica a RGB y un fotograma inválido se rechaza', () => {
  const bmp = decodeBmp(tinyBmp());
  assert.equal(bmp.width, 2);
  assert.equal(bmp.height, 1);
  assert.deepEqual([...bmp.data], [255, 0, 0, 0, 255, 0]);
  assert.throws(() => decodeBmp(Buffer.from('no es bmp')), /BMP/);
});

test('las plantillas propias cubren dígitos y signos sin depender de paquetes OCR', () => {
  const templates = loadTemplates();
  for (const digit of '0123456789') {
    assert.ok(templates.styles.score[digit]?.length, `score ${digit}`);
    assert.ok(templates.styles['top-blue'][digit]?.length, `azul ${digit}`);
    assert.ok(templates.styles['top-red'][digit]?.length, `rojo ${digit}`);
  }
  assert.ok(templates.styles.score['('].length);
  assert.ok(templates.styles.score[')'].length);
  assert.ok(templates.styles['top-blue']['.'].length);
  assert.ok(templates.styles['top-blue'].k.length);
});

test('el modo CS no solicita X y el modo oro existente conserva el dato exacto', () => {
  const service = new WindowsVisionService({ dataDir: path.join(__dirname, 'unused'), platform: 'linux' });
  let requests = 0;
  service.requestGoldMode = async () => { requests += 1; return true; };
  service.updateGoldAutomation({ scoreboard: { mode: 'cs' } });
  assert.equal(requests, 0);
  assert.equal(service.status().goldAutomation, 'item-value-no-x');
  service.updateGoldAutomation({ scoreboard: { mode: 'gold' } });
  assert.equal(requests, 0);
  assert.equal(service.status().goldAutomation, 'confirmed');
});

test('el próximo dragón elemental necesita dos fotogramas y una ausencia no lo conserva', () => {
  const service = new WindowsVisionService({ dataDir: path.join(__dirname, 'unused'), platform: 'linux' });
  const vision = type => ({ topbar: { blue: {}, red: {} }, dragonNext: type ? { type } : null });
  assert.equal(service.stabilize(vision('Ocean')).dragonNext, null);
  assert.equal(service.stabilize(vision('Ocean')).dragonNext?.type, 'Ocean');
  assert.equal(service.stabilize(vision('Infernal')).dragonNext, null);
  assert.equal(service.stabilize(vision(null)).dragonNext, null);
  assert.equal(service.stabilize(vision('Ocean')).dragonNext, null, 'la ausencia reinicia la confirmación');
});

test('los contadores necesitan dos fotogramas iguales; oro superior no se estabiliza artificialmente', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'syb-vision-test-'));
  try {
    const service = new WindowsVisionService({ dataDir: dir, platform: 'linux' });
    const vision = value => ({
      topbar: { blue: { dragon: value, gold: `${value}.5k` }, red: {} },
      scoreboard: { visible: false }, viewport: { width: 1919, height: 1079 }, capture: {}
    });
    let stable = service.stabilize(vision(1));
    assert.equal(stable.topbar.blue.dragon, undefined);
    assert.equal(stable.topbar.blue.gold, '1.5k');
    stable = service.stabilize(vision(1));
    assert.equal(stable.topbar.blue.dragon, 1);
    stable = service.stabilize(vision(2));
    assert.equal(stable.topbar.blue.dragon, undefined, 'un incremento aislado no se publica');
    stable = service.stabilize(vision(2));
    assert.equal(stable.topbar.blue.dragon, 2);
    service.start();
    assert.equal(service.status().running, false, 'Linux no finge captura Windows');
    const source = fs.readFileSync(SOURCE_PATH, 'utf8');
    assert.match(source, /PrintWindow\(game\.Handle, hdc, PW_CLIENTONLY \| PW_RENDERFULLCONTENT\)/);
    assert.doesNotMatch(source, /CopyFromScreen\s*\(/);
    assert.match(source, /SendInput/);
    assert.doesNotMatch(source, /keybd_event|SendKeys/);
    assert.doesNotMatch(source, /--hide-performance|VK_F|VK_CONTROL/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
