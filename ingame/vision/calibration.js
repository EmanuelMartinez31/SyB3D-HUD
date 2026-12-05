'use strict';

// Calibración sobre el área CLIENTE de las capturas reales (1919×1079).
// No son coordenadas del escritorio ni incluyen el 125 % de Windows.
const BASE = Object.freeze({ width: 1919, height: 1079 });

const RECTS = Object.freeze({
  announcement: [480, 175, 960, 125],
  topbar: {
    blue: {
      dragon: [517, 16, 26, 24],
      pit: [592, 16, 26, 24],
      grubs: [662, 16, 26, 24],
      towers: [742, 16, 26, 24],
      gold: [804, 16, 54, 24]
    },
    red: {
      gold: [1106, 16, 54, 24],
      towers: [1185, 16, 26, 24],
      grubs: [1250, 16, 26, 24],
      pit: [1328, 16, 26, 24],
      dragon: [1407, 16, 26, 24]
    }
  },
  scoreboard: {
    // Las filas están separadas 44 px. Los recuadros de oro tienen margen
    // para cifras más largas que las observadas en image-8.png.
    goldBlue: [640, 861, 145, 30],
    goldRed: [1145, 861, 145, 30],
    csBlue: [875, 861, 45, 30],
    csRed: [1015, 861, 45, 30],
    rowStep: 44,
    rows: 5
  }
});

function scaleRect(rect, width, height, base = BASE) {
  const scale = height / base.height;
  const offsetX = (width - base.width * scale) / 2;
  const [x, y, w, h] = rect;
  return {
    left: Math.max(0, Math.round(offsetX + x * scale)),
    top: Math.max(0, Math.round(y * scale)),
    width: Math.max(1, Math.round(w * scale)),
    height: Math.max(1, Math.round(h * scale))
  };
}

function clampRect(rect, width, height) {
  const left = Math.min(Math.max(0, rect.left), Math.max(0, width - 1));
  const top = Math.min(Math.max(0, rect.top), Math.max(0, height - 1));
  return {
    left,
    top,
    width: Math.max(1, Math.min(rect.width, width - left)),
    height: Math.max(1, Math.min(rect.height, height - top))
  };
}

function scoreboardCellRect(field, team, row, width, height) {
  if (!Number.isInteger(row) || row < 0 || row >= RECTS.scoreboard.rows) throw new RangeError('Fila del marcador fuera de rango');
  const key = `${field}${team === 1 ? 'Blue' : 'Red'}`;
  const source = RECTS.scoreboard[key];
  if (!source) throw new RangeError(`Celda desconocida: ${key}`);
  const rect = [...source];
  rect[1] += row * RECTS.scoreboard.rowStep;
  return clampRect(scaleRect(rect, width, height), width, height);
}

function scoreboardGoldRect(team, row, width, height) {
  return scoreboardCellRect('gold', team, row, width, height);
}

function scoreboardCsRect(team, row, width, height) {
  return scoreboardCellRect('cs', team, row, width, height);
}

function scaledLayout(width, height) {
  const map = rect => clampRect(scaleRect(rect, width, height), width, height);
  return {
    width,
    height,
    announcement: map(RECTS.announcement),
    topbar: Object.fromEntries([1, 2].map(team => {
      const side = team === 1 ? 'blue' : 'red';
      return [team, Object.fromEntries(Object.entries(RECTS.topbar[side]).map(([key, rect]) => [key, map(rect)]))];
    })),
    gold: Object.fromEntries([1, 2].map(team => [
      team,
      Array.from({ length: RECTS.scoreboard.rows }, (_, row) => scoreboardGoldRect(team, row, width, height))
    ])),
    cs: Object.fromEntries([1, 2].map(team => [
      team,
      Array.from({ length: RECTS.scoreboard.rows }, (_, row) => scoreboardCsRect(team, row, width, height))
    ]))
  };
}

module.exports = {
  BASE,
  RECTS,
  scaleRect,
  clampRect,
  scoreboardCellRect,
  scoreboardGoldRect,
  scoreboardCsRect,
  scaledLayout
};
