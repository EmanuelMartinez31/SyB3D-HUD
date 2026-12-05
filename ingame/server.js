const express = require('express');
const { ObjectivePresence } = require('./objective-presence');
const crearCamaras = require('./camaras');
const crearReplay = require('./replay');
const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const { WebSocketServer } = require('ws');
const { LiveClientService } = require('./live/client');
const { INTERFACE_PROPERTIES, nativeHudProperties } = require('./live/hud');
const { WindowsVisionService } = require('./vision/windows');

// Cinematica de inicio: se lanza sola al segundo configurado de la partida.
const crearCinematica = require('./cinematica');

module.exports = function setupIngame({ app, port, control, liveGetJson, replayRequest, visionService: injectedVisionService }) {
// Cinematica de inicio (una sola instancia por servidor).
const cinematica = crearCinematica({
  app,
  log: mensaje => console.log(mensaje),
  onCinematicChange: (active, gameId) => { void applyCinematicHud(active, gameId); }
});
const DRAFT_ORIGIN = process.env.SYB_DRAFT_URL || `http://127.0.0.1:${port}`;
const DATA_DIR = process.env.SYB_DATA_DIR
  ? path.resolve(process.env.SYB_DATA_DIR)
  : path.join(__dirname, 'data');
const LATEST_PATH = path.join(DATA_DIR, 'latest-gameinfo.json');
const SAMPLE_PATH = path.join(DATA_DIR, 'sample-gameinfo.json');
const SCHEMA_PATH = path.join(DATA_DIR, 'sample-schema.json');
const OVERLAY_DIR = path.join(__dirname, 'overlay');

fs.mkdirSync(DATA_DIR, { recursive: true });
const wss = new WebSocketServer({ noServer: true });

let latest = null;
let latestState = null;
let activeSource = 'none';
let ultimoGameInfoCrudo = null;
let sequence = 0;
let lastReceivedAt = null;
let lastBytes = 0;
let lastCompactBytes = 0;
let sampleSaved = false;
let diskDirty = false;
let diskWriting = false;
let seriesSignature = '';
let draftPollInFlight = false;
const reportedWinners = new Set();
const winnerReportsInFlight = new Set();

// (r94) 1 vs 1: la partida se gana con la primera de las tres reglas. En el
// Abismo no hay nexo, así que la detección por nexo nunca dispara y la serie
// no sumaba. El detector vive aparte, en 1v1-ganador.js.
const ganadorUnoContraUno = require('./1v1-ganador')({
  httpRequestJson,
  draftOrigin: DRAFT_ORIGIN,
  getRevision: () => draftSync.revision,
  reportedWinners,
  winnerReportsInFlight,
  finiteNumber,
  log: mensaje => console.log(mensaje)
});
const ignoredGameIds = new Set();
const draftSync = {
  connected: false,
  info: null,
  score: null,
  sideTeams: null,
  revision: 0,
  lastSync: null,
  lastError: null
};

function emptyObjectiveScores() {
  return {
    1: { dragon: 0, grubs: 0, riftHerald: 0, baron: 0, atakhan: 0, dragonType: null, dragonTypes: [] },
    2: { dragon: 0, grubs: 0, riftHerald: 0, baron: 0, atakhan: 0, dragonType: null, dragonTypes: [] }
  };
}

const objectivePresence = new ObjectivePresence();

let objectiveTracking = {
  gameId: null,
  previousGameTime: null,
  scores: emptyObjectiveScores(),
  objectiveKinds: new Map(),
  dragonTypes: new Map(),
  unitTeams: new Map(),
  countedObjectives: new Set(),
  defeatedKinds: new Set(),
  defeatedObjectives: new Set(),
  defeatedGrubIds: new Set(),
  defeatedGrubTeams: new Map(),
  grubNotice: null,
  dragonNotice: null,
  baronNotice: null,
  heraldNotice: null,
  respawnAt: new Map(),
  buffWindows: { 1: null, 2: null },
  seenBuffNames: new Set()
};

function normalizeNonFinite(value) {
  if (value === 'NaN' || value === 'Infinity' || value === '-Infinity') return null;
  if (Array.isArray(value)) return value.map(normalizeNonFinite);
  if (value && typeof value === 'object') {
    const result = {};
    for (const [key, item] of Object.entries(value)) result[key] = normalizeNonFinite(item);
    return result;
  }
  return value;
}

function finiteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

// ============================================================================
// BUFFS DE OBJETIVO: BARÓN Y DRAGÓN ANCESTRAL
// Los datos vienen del propio juego. El evento de muerte del objetivo da el
// equipo, el instante y quién estaba vivo; el buff que el juego publica en
// Common.Buffs (StartTime/EndTime en ms) afina la hora exacta de fin.
// No se adivina por duración: un campamento duraba parecido y pintaba marcos.
// ============================================================================
const OBJECTIVE_BUFF_SECONDS = { baron: 180, elder: 150 };
let objectiveBuffSignature = '';
const OBJECTIVE_BUFF_MIN_SECONDS = 60;  // ignora buffs demasiado cortos
const OBJECTIVE_BUFF_MAX_SECONDS = 400; // ignora auras y buffs permanentes

// Acepta tanto el formato del juego (Name/StartTime/EndTime) como el ya
// compacto que viaja al HUD (name/start/end).
function compactObjectiveBuff(buff) {
  const name = String(buff?.Name ?? buff?.name ?? '').trim();
  const start = finiteNumber(buff?.StartTime ?? buff?.start);
  const end = finiteNumber(buff?.EndTime ?? buff?.end);
  if (end === null || start === null || end <= start) return null;
  const seconds = (end - start) / 1000;
  if (seconds < OBJECTIVE_BUFF_MIN_SECONDS || seconds > OBJECTIVE_BUFF_MAX_SECONDS) return null;
  return { name, start, end, seconds };
}

// Lista mínima que viaja al HUD: solo los buffs con una ventana compatible con
// los de objetivo. Evita mandar los ~20 buffs de cada campeón en cada lectura.
function compactHeroBuffs(common) {
  const raw = Array.isArray(common?.Buffs) ? common.Buffs : [];
  const out = [];
  for (const buff of raw) {
    const compact = compactObjectiveBuff(buff);
    if (!compact) continue;
    // Rastro de depuración: una línea por nombre de buff nuevo, con su
    // duración real. Es lo que permite ver en partida cómo los llama el juego.
    const vistos = objectiveTracking?.seenBuffNames;
    if (vistos && !vistos.has(compact.name)) {
      vistos.add(compact.name);
      console.log(`Buff visto | ${compact.name || '(sin nombre)'} | ${compact.seconds.toFixed(1)}s`);
    }
    if (objectiveBuffKindByName(compact.name)) {
      out.push({ name: compact.name, start: compact.start, end: compact.end });
    }
  }
  return out;
}

// Pista por nombre. Se descartan los buffs del propio monstruo (corrosión,
// objetivo marcado, etc.) que también llevan «baron» en el nombre.
function objectiveBuffKindByName(name) {
  const label = String(name || '');
  if (/elder/i.test(label)) return 'elder';
  if (/baron/i.test(label) && !/debuff|corrupt|target/i.test(label)) return 'baron';
  return null;
}

// El buff de objetivo se decide con DOS fuentes de datos reales:
//   1. el evento de muerte del objetivo (DeathEvents/ObjectiveStealEvents), que
//      ya alimenta las alertas 3D y los contadores: da el equipo, el instante y
//      quién estaba vivo en ese momento;
//   2. el buff que el propio juego publica en Common.Buffs, si trae en el
//      nombre «baron» o «elder»: sirve para afinar la hora exacta de fin.
// Nunca se adivina por duración: eso hacía que un campamento pintara marcos.
function resolveObjectiveBuffs(players, gameTime) {
  const now = finiteNumber(gameTime);

  // Evidencia por nombre (solo barón / ancestral, descartando debuffs).
  const evidencia = { 1: null, 2: null };
  for (const player of players) {
    if (player?.team !== 1 && player?.team !== 2) continue;
    for (const buff of Array.isArray(player.buffs) ? player.buffs : []) {
      const candidate = compactObjectiveBuff(buff);
      if (!candidate) continue;
      if (player.alive === false) continue;
      const kind = objectiveBuffKindByName(candidate.name);
      if (!kind) continue;
      const actual = evidencia[player.team];
      if (!actual || candidate.end > actual.end) {
        evidencia[player.team] = { kind, end: candidate.end, seconds: candidate.seconds };
      }
    }
  }

  const equipo = { 1: null, 2: null };
  for (const team of [1, 2]) {
    const ventana = objectiveTracking.buffWindows?.[team] || null;
    const ev = evidencia[team];
    let fuente = null;
    // La ventana del evento manda: es la que conoce al equipo que lo mató.
    if (ventana && now !== null && now < ventana.endsAt) {
      fuente = {
        kind: ventana.kind,
        endsAt: ventana.endsAt,
        duration: ventana.duration,
        source: 'evento',
        eligible: ventana.eligible,
        lost: ventana.lost
      };
    }
    // El buff del juego, cuando existe, solo puede alargar/confirmar la ventana
    // del mismo objetivo (por si el evento llegó tarde).
    if (ev) {
      const fin = ev.end / 1000;
      if (!fuente || (ev.kind === fuente.kind && fin > fuente.endsAt + 2)) {
        fuente = {
          kind: ev.kind,
          endsAt: fin,
          duration: ev.seconds,
          source: 'buff',
          eligible: null
        };
      }
    }
    if (!fuente) continue;
    const remaining = now === null ? null : Math.max(0, fuente.endsAt - now);
    if (remaining !== null && remaining <= 0.05) continue;
    equipo[team] = { ...fuente, remaining };
  }

  // Marco por jugador: vivos, dentro del reparto que hizo el juego y sin
  // haber muerto desde entonces (el buff se pierde al morir).
  for (const player of players) {
    const buff = player?.team === 1 || player?.team === 2 ? equipo[player.team] : null;
    let visible = false;
    if (buff && player.alive === false && buff.eligible?.has(player.id)) {
      buff.lost.add(player.id);
    }
    if (buff && player.alive !== false) {
      visible = buff.eligible
        ? buff.eligible.has(player.id) && !buff.lost.has(player.id)
        : Array.isArray(player.buffs)
          && player.buffs.some(item => objectiveBuffKindByName(item?.name) === buff.kind);
    }
    player.objectiveBuff = visible ? buff.kind : null;
  }

  const firma = [1, 2]
    .map(team => (equipo[team] ? `${team}:${equipo[team].kind}:${Math.round(equipo[team].remaining)}` : ''))
    .filter(Boolean)
    .join('|');
  if (firma !== objectiveBuffSignature) {
    objectiveBuffSignature = firma;
    console.log(firma ? `Buff de objetivo activo | ${firma}` : 'Buff de objetivo finalizado');
  }

  // La ventana interna (con el set de elegibles) no viaja al HUD.
  return {
    1: equipo[1] ? sinElegibles(equipo[1]) : null,
    2: equipo[2] ? sinElegibles(equipo[2]) : null
  };
}

function sinElegibles(buff) {
  return {
    kind: buff.kind,
    remaining: buff.remaining,
    endsAt: Math.round(buff.endsAt),
    duration: buff.duration,
    source: buff.source
  };
}

function compactPosition(position) {
  if (!position || typeof position !== 'object') return null;
  return {
    x: finiteNumber(position.x),
    y: finiteNumber(position.y),
    z: finiteNumber(position.z)
  };
}

function remainingUntil(readyAt, gameTime) {
  const target = finiteNumber(readyAt);
  const now = finiteNumber(gameTime);
  if (target === null || now === null) return null;
  return Math.max(0, target - now);
}

function sideForTeam(team) {
  if (team === 1) return 'order';
  if (team === 2) return 'chaos';
  return 'neutral';
}

function sumBy(items, selector) {
  return items.reduce((total, item) => {
    const value = finiteNumber(selector(item));
    return total + (value === null ? 0 : value);
  }, 0);
}

function roleFromBuffs(common) {
  const buffs = Array.isArray(common.Buffs) ? common.Buffs : [];
  for (const buff of buffs) {
    const match = /RoleBound_(Top|Jungle|Mid|Bot|Support)_Quest/i.exec(buff?.Name || '');
    if (match) return match[1].toLowerCase();
  }
  return null;
}

function compactSpell(spell, gameTime) {
  if (!spell || typeof spell !== 'object') return null;
  return {
    name: spell.Name ?? null,
    icon: spell.Icon ?? null,
    level: spell.Level ?? null,
    readyAt: spell.ReadyAt ?? null,
    remaining: remainingUntil(spell.ReadyAt, gameTime),
    maxCooldown: spell.MaxCooldown ?? null,
    ammoReadyAt: spell.AmmoReadyAt ?? null,
    ammoRemaining: remainingUntil(spell.AmmoReadyAt, gameTime),
    ammoCooldown: spell.AmmoCooldown ?? null,
    ammoCount: spell.AmmoCount ?? null,
    toggled: spell.IsToggled ?? null
  };
}

function compactItem(item) {
  return {
    id: item.Id ?? null,
    slot: item.Slot ?? null,
    count: item.Count ?? null,
    stacks: item.Stacks ?? null,
    charges: item.Charges ?? null,
    combineCost: item.CombineCost ?? null
  };
}

// Misión de rol (parche 26.1+). El juego publica su estado en dos buffs:
//   SR_2026_S1_RoleBound_<Rol>_Quest           → Count = puntos acumulados
//   SR_2026_S1_RoleBound_<Rol>_QuestCompleted  → misión cumplida (Count 1)
// Solo top, mid y bot llevan puntos en ese contador (1200 / 1350 / 1350).
// La jungla lo deja en 1 y el apoyo no lo usa: ahí NO se inventa progreso,
// únicamente se informa si la misión está cumplida. El objeto del hueco 8
// (y su recompensa) sirve de respaldo cuando el buff todavía no ha salido.
const QUEST_POINT_MAX = { top: 1200, mid: 1350, bot: 1350, support: 800 };
// La mascota de jungla lleva los tratos en sus cargas (es el contador que se
// muestra tal cual). El objeto de apoyo NO se usa como contador: sus cargas son
// las wards disponibles, no el avance de la misión.
const JUNGLE_PET_IDS = new Set([1101, 1102, 1103, 1104, 1105, 1106, 1107]);
const SUPPORT_ITEM_IDS = new Set([3865, 3866, 3867, 3869, 3870, 3871, 3876, 3877]);
const QUEST_ROLE_BY_ITEM = {
  1200: 'top', 1222: 'top', 1201: 'mid', 1202: 'bot', 1203: 'support', 1204: 'jungle'
};
const QUEST_REWARD_ROLE = {
  1220: 'top', 1221: 'top', 1206: 'mid', 1207: 'bot', 1208: 'support',
  1205: 'jungle', 1209: 'jungle', 1210: 'jungle', 1211: 'jungle'
};

function compactQuest(hero, role) {
  const buffs = Array.isArray(hero?.Common?.Buffs) ? hero.Common.Buffs : [];
  const items = Array.isArray(hero?.Items) ? hero.Items : [];

  let questRole = null;
  let done = null;
  let points = null;

  for (const buff of buffs) {
    const match = /RoleBound_(Top|Jungle|Mid|Bot|Support)_Quest(Completed)?/i.exec(buff?.Name || '');
    if (!match) continue;
    questRole = match[1].toLowerCase();
    if (match[2]) done = true;
    else if (done === null) done = false;
    const count = finiteNumber(buff.Count);
    if (count !== null) points = count;
  }

  // Respaldo por objetos cuando el buff aún no aparece (primeros segundos).
  const questItem = items.find(item => finiteNumber(item?.Slot) === 8) || null;
  const slotId = finiteNumber(questItem?.Id);
  const rewardRole = QUEST_REWARD_ROLE[slotId] || null;
  const itemRole = QUEST_ROLE_BY_ITEM[slotId] || null;
  if (!questRole) questRole = rewardRole || itemRole || role || null;
  if (!questRole) return null;
  if (rewardRole && done !== true) done = true;

  const quest = { role: questRole, itemId: itemRole || rewardRole ? slotId : null, done, value: null, max: null, count: null, smiteStage: null, petId: null };

  const max = QUEST_POINT_MAX[questRole];

  if (max && questRole === 'support') {
    // El apoyo llena su objeto: el avance es el oro que acumula la misión. Se
    // toma del buff de la misión y, si aún no lo publica, de las acumulaciones
    // del objeto de apoyo. Las cargas (wards) quedan descartadas a propósito.
    let value = finiteNumber(points);
    if (!(value > 1)) {
      const supportItem = items.find(item => SUPPORT_ITEM_IDS.has(finiteNumber(item?.Id)));
      const stacks = finiteNumber(supportItem?.Stacks);
      value = stacks > 1 ? stacks : null;
    }
    if (quest.done !== true && value !== null && value > 1) {
      const clamped = Math.max(0, Math.min(max, value));
      quest.done = clamped >= max;
      if (!quest.done) {
        quest.max = max;
        quest.value = clamped;
      }
    }
  } else if (max && finiteNumber(points) !== null) {
    const value = Math.max(0, Math.min(max, points));
    if (quest.done !== true) quest.done = value >= max;
    // Al cumplirse el juego reinicia el contador a 1: no se publica ese valor
    // como si fuera progreso.
    if (!quest.done) {
      quest.max = max;
      quest.value = value;
    }
  }

  // Contador de tratos de la mascota, el mismo en el indicador de misión y en
  // el icono del castigo. Para el apoyo no se publica nada: su contador de
  // objeto serían las wards, que no miden la misión.
  const petItem = questRole === 'jungle'
    ? items.find(item => JUNGLE_PET_IDS.has(finiteNumber(item?.Id)))
    : null;
  if (petItem) {
    const treats = finiteNumber(petItem.Charges)
      ?? finiteNumber(petItem.Count)
      ?? finiteNumber(petItem.Stacks);
    const petId = finiteNumber(petItem?.Id);
    if (petId !== null) quest.petId = petId;
    if (treats !== null) {
      quest.count = treats;
      quest.smiteStage = smiteStageFor(treats);
      // Sin tratos pendientes termina la misión de jungla.
      if (quest.smiteStage === 'primal') quest.done = true;
    }
  }

  return quest;
}

// El objeto de la mascota cuenta los tratos que FALTAN (empieza en 35 y baja).
// Etapas del castigo según ese contador:
//   más de 20 restantes → castigo normal (amarillo)
//   20 a 1 restantes    → castigo desatado (arcoíris)
//   0 restantes         → castigo primigenio, del color del objeto comprado
function smiteStageFor(remaining) {
  if (remaining <= 0) return 'primal';
  if (remaining <= 20) return 'unleashed';
  return 'smite';
}

// CONTADOR DE REAPARICIÓN
// El sensor publica hero.RespawnTime, pero según la versión del juego ese valor
// puede ser el instante de juego en que reaparece (absoluto) o los segundos que
// le faltan (cuenta atrás). En vez de elegir a ciegas, se observa cómo cambia el
// valor mientras avanza el tiempo de juego:
//   · el valor baja al mismo ritmo que el reloj  → es cuenta atrás
//   · el valor se queda quieto mientras corre    → es un instante absoluto
// Así funciona con las dos variantes sin tocar el sensor.
const respawnTracking = new Map();

function respawnSecondsLeft(hero, gameTime) {
  const bruto = finiteNumber(hero?.RespawnTime);
  const ahora = finiteNumber(gameTime);
  const id = hero?.Info?.NetworkId ?? hero?.NameAndTagline ?? null;
  if (bruto === null || bruto <= 0) {
    if (id !== null) respawnTracking.delete(id);
    return null;
  }
  if (ahora === null) return Math.round(bruto * 10) / 10;

  const previo = id !== null ? respawnTracking.get(id) : null;
  let modo = previo?.modo ?? null;
  if (previo) {
    const pasoReloj = ahora - previo.gameTime;
    if (pasoReloj > 0.05) {
      const pasoValor = bruto - previo.valor;
      const tolerancia = Math.max(0.8, pasoReloj * 0.6);
      if (Math.abs(pasoValor + pasoReloj) <= tolerancia) modo = 'cuenta';
      else if (Math.abs(pasoValor) <= tolerancia) modo = 'absoluta';
    }
  }
  if (!modo) modo = bruto <= ahora ? 'cuenta' : 'absoluta';

  if (id !== null) respawnTracking.set(id, { valor: bruto, gameTime: ahora, modo });

  const restante = modo === 'cuenta' ? bruto : bruto - ahora;
  return Math.max(0, Math.round(restante * 10) / 10);
}

// NOMBRE DEL JUGADOR, CON MEMORIA
// El juego no siempre publica el nombre (repeticiones antiguas, modo observador,
// jugadores anónimos). Cuando llega vacío se recupera el último nombre conocido
// de ese mismo jugador, para que no desaparezca a media partida. La memoria se
// vacía al empezar otra partida.
const rememberedNames = new Map();
// Los nombres de la partida anterior se guardan aparte y se usan solo si los
// nuevos todavía no han llegado: así, si el número de partida cambia a mitad
// (cosa que pasa al reconectar), no se queda la ficha sin nombre.
let previousNames = new Map();
let rememberedNamesGame = null;
const rememberedChampions = new Map();
let rememberedChampionsGame = null;

function championIdentityForPlayer(hero, info, gameId) {
  if (gameId !== rememberedChampionsGame) {
    rememberedChampions.clear();
    rememberedChampionsGame = gameId;
  }
  const reported = hero?.Common?.Identifier ?? hero?.champion ?? null;
  const id = info?.NetworkId ?? null;
  if (id === null || !reported) return { champion: reported, form: null };
  const key = String(id);
  const base = rememberedChampions.get(key) || reported;
  if (!rememberedChampions.has(key)) rememberedChampions.set(key, base);
  return { champion: base, form: reported !== base ? reported : null };
}

function playerDisplayName(hero, info, gameId, liveName = null, baseChampion = null) {
  if (gameId !== rememberedNamesGame) {
    previousNames = rememberedNames;
    rememberedNamesGame = gameId;
  }
  const id = info.NetworkId ?? null;
  let raw = String(hero?.NameAndTagline ?? info.Name ?? '').trim();
  // El juego a veces entrega como «nombre del jugador» el nombre del CAMPEÓN
  // (pasa con bots y con jugadores cuyo nombre no resuelve: «Rammus»). Eso no
  // es un nombre: se descarta y se sigue con las demás fuentes.
  if (raw && [hero?.Common?.Identifier, baseChampion].some(champion => skinName(raw) === skinName(champion))) raw = '';
  raw = raw || String(liveName || '').trim();
  // El nombre nunca se enseña con su etiqueta: de «Ana#EUW» solo va «Ana».
  raw = raw.replace(/#.*$/, '').trim();
  if (raw) {
    if (id !== null) rememberedNames.set(String(id), raw);
    return raw;
  }
  if (id !== null && rememberedNames.has(String(id))) return rememberedNames.get(String(id));
  if (id !== null && previousNames.has(String(id))) return previousNames.get(String(id));
  return null;
}

/* Las estadisticas de combate. El juego no siempre publica los mismos nombres,
   asi que no se busca una lista fija: se recogen TODOS los numeros del heroe
   con la ruta de su clave y luego se elige el que mejor encaja con cada
   estadistica. Las reglas estan en REGLAS_STATS. */
const REGLAS_STATS = [
  ['vida', 'MaxHealth', ['maxhealth', 'maxhp', 'healthmax'], ['maxhealth', 'maxhp'], ['regen', 'growth', 'perlevel', 'ratio', 'pct', 'percent', 'mod', 'bonus', 'item']],
  ['mana', 'MaxResource', ['maxresource', 'maxmana', 'resourcemax'], ['maxresource', 'maxmana', 'resourcemax'], ['regen', 'growth', 'perlevel', 'pct', 'percent', 'mod', 'bonus']],
  ['fisico', 'AttackDamage', ['attackdamage'], ['attackdamage'], ['percent', 'pct', 'mod', 'bonus', 'flat', 'total']],
  ['magico', 'AbilityPower', ['abilitypower', 'spellpower'], ['abilitypower', 'spellpower'], ['percent', 'pct', 'mod', 'total']],
  ['armadura', 'Armor', ['armor', 'totalarmor'], ['armor'], ['pen', 'penet', 'flat', 'percent', 'pct', 'mod', 'bonus', 'shred', 'reduction']],
  ['resistencia', 'MagicResist', ['magicresist', 'spellblock', 'magicresistance'], ['magicresist', 'spellblock', 'magicresistance'], ['pen', 'penet', 'flat', 'percent', 'pct', 'mod', 'bonus', 'shred', 'reduction']],
  ['velocidadAtaque', 'AttackSpeed', ['attackspeed', 'attackspeedtotal'], ['attackspeed', 'attackrate'], ['mod', 'percent', 'pct', 'ratio', 'growth']],
  ['velocidadMovimiento', 'MoveSpeed', ['movespeed', 'movementspeed'], ['movespeed', 'movementspeed', 'runspeed'], ['percent', 'pct', 'mod', 'flat', 'bonus']],
  ['regeneracionVida', 'HealthRegen', ['healthregen', 'healthregenrate', 'hpregen', 'hp5'], ['healthregen', 'hpregen', 'hp5', 'healthper5'], ['percent', 'pct']],
  ['regeneracionMana', 'ResourceRegen', ['resourceregen', 'resourceregenrate', 'manaregen', 'mpregen', 'mp5'], ['resourceregen', 'manaregen', 'mpregen', 'mp5'], ['percent', 'pct']],
  ['critico', 'CritChance', ['critchance', 'criticalchance', 'flatcritchancemod'], ['critchance'], ['damage', 'dmg', 'multiplier', 'perlevel', 'growth']],
  ['aceleracion', 'AbilityHaste', ['abilityhaste', 'cooldownreduction', 'cdr'], ['abilityhaste', 'cooldownreduction', 'haste', 'cdr'], ['percent', 'pct', 'mod']],
  ['roboVida', 'LifeSteal', ['lifesteal', 'percentlifestealmod'], ['lifesteal'], []],
  ['omnivampirismo', 'Omnivamp', ['omnivamp', 'omnivampirism'], ['omnivamp'], []],
  ['alcance', 'AttackRange', ['attackrange', 'range'], ['attackrange', 'range'], ['indicator', 'bonus', 'mod', 'perlevel']],
  ['tenacidad', 'Tenacity', ['tenacity'], ['tenacity'], ['percent', 'pct']],
  ['letalidad', 'Lethality', ['lethality', 'physicallethality'], ['lethality'], []],
  ['penetracionArmadura', 'ArmorPenetration', ['armorpenetration', 'armorpenetrationflat', 'flatarmorpenetration'], ['armorpenetration', 'armorpen'], ['percent', 'pct']]
];

// Deja la clave en minusculas y sin simbolos: «m_Armor» -> «marmor».
function clavePlana(texto) {
  return String(texto || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-zA-Z0-9]/g, '')
    .toLowerCase();
}

// Todos los numeros del heroe, con la ruta de donde salieron.
function numerosDelHeroe(hero) {
  const salida = [];
  const vistos = new Set();
  const andar = (objeto, ruta, profundidad) => {
    if (!objeto || typeof objeto !== 'object' || profundidad > 3 || vistos.has(objeto)) return;
    vistos.add(objeto);
    const entradas = Array.isArray(objeto)
      ? objeto.slice(0, 6).map((valor, indice) => [String(indice), valor])
      : Object.entries(objeto);
    for (const [clave, valor] of entradas) {
      const camino = ruta ? `${ruta}.${clave}` : clave;
      /* El juego manda muchos de estos numeros como texto («924»). Si solo se
         aceptaran numeros de verdad, no se leeria ni uno. */
      const numero = typeof valor === 'number' ? valor
        : typeof valor === 'string' && valor.trim() !== '' ? Number(valor) : NaN;
      if (Number.isFinite(numero)) {
        salida.push({ ruta: camino, clave: clavePlana(clave), valor: numero });
      } else if (valor && typeof valor === 'object') {
        andar(valor, camino, profundidad + 1);
      }
    }
  };
  andar(hero, '', 0);
  return salida;
}

/* Elige el numero de una estadistica. Primero por nombre exacto y luego por
   parecido, siempre descartando los nombres vetados. */
function elegirStat(numeros, exactos, trozos, vetos) {
  for (const buscado of exactos) {
    let mejor = null;
    for (const numero of numeros) {
      if (numero.clave !== buscado) continue;
      if (!mejor || numero.ruta.length < mejor.ruta.length) mejor = numero;
    }
    if (mejor) return mejor;
  }
  for (const trozo of trozos) {
    let mejor = null;
    for (const numero of numeros) {
      if (!numero.clave.includes(trozo)) continue;
      if (vetos.some(veto => numero.clave.includes(veto))) continue;
      if (!mejor || numero.ruta.length < mejor.ruta.length) mejor = numero;
    }
    if (mejor) return mejor;
  }
  return null;
}

// Devuelve las 18 estadisticas y, de paso, de donde salio cada una.
function leerStats(hero) {
  const numeros = numerosDelHeroe(hero);
  const valores = {};
  const origenes = {};
  for (const [campo, , exactos, trozos, vetos] of REGLAS_STATS) {
    const elegido = elegirStat(numeros, exactos, trozos, vetos);
    valores[campo] = elegido ? elegido.valor : null;
    origenes[campo] = elegido ? { ruta: elegido.ruta, valor: elegido.valor } : null;
  }
  return { valores, origenes };
}

function compactStats(hero) {
  return leerStats(hero).valores;
}

/* ============================================================================
   DATOS BASE DEL CAMPEON Y DE LOS OBJETOS
   La repeticion en modo observer solo manda vida y mana: de armadura, poder,
   velocidad... no llega nada. Los demas numeros se calculan aqui, en el
   servidor, con los datos base que publica Data Dragon (los mismos de los
   retratos), el nivel y los objetos que lleva el jugador.
   ============================================================================ */
const DDRAGON = 'https://ddragon.leagueoflegends.com';
let datosBase = { campeones: null, objetos: null, version: null, intento: 0, error: null };

function descargarJson(url, limite = 6 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const request = https.get(url, { headers: { 'User-Agent': 'SyB3D-HUD' } }, response => {
      if ((response.statusCode || 0) < 200 || (response.statusCode || 0) >= 300) {
        request.destroy(new Error(`HTTP ${response.statusCode}`));
        return;
      }
      let texto = '';
      response.setEncoding('utf8');
      response.on('data', trozo => {
        texto += trozo;
        if (texto.length > limite) request.destroy(new Error('Respuesta demasiado grande'));
      });
      response.on('end', () => {
        try { resolve(JSON.parse(texto)); }
        catch { reject(new Error('JSON invalido')); }
      });
    });
    request.setTimeout(20000, () => request.destroy(new Error('Tiempo de espera agotado')));
    request.on('error', reject);
  });
}

let cargaDatosBaseEnCurso = null;

function cargarDatosBase() {
  if (datosBase.campeones && datosBase.objetos) return Promise.resolve(true);
  if (cargaDatosBaseEnCurso) return cargaDatosBaseEnCurso;
  if (Date.now() - datosBase.intento < 60000) return Promise.resolve(false);
  datosBase.intento = Date.now();
  cargaDatosBaseEnCurso = descargarDatosBase().finally(() => { cargaDatosBaseEnCurso = null; });
  return cargaDatosBaseEnCurso;
}

async function descargarDatosBase() {
  try {
    const versiones = await descargarJson(`${DDRAGON}/api/versions.json`);
    const ultima = Array.isArray(versiones) && versiones.length ? String(versiones[0]) : null;
    // Se puede forzar otra con ?v=16.23.1 en /ingame/campos, para probar.
    const version = datosBase.versionForzada || ultima;
    if (!version) throw new Error('sin lista de versiones');
    const [champs, items] = await Promise.all([
      descargarJson(`${DDRAGON}/cdn/${version}/data/es_ES/champion.json`),
      descargarJson(`${DDRAGON}/cdn/${version}/data/es_ES/item.json`)
    ]);
    const campeones = new Map();
    for (const [id, datos] of Object.entries(champs?.data || {})) {
      if (datos && datos.stats) campeones.set(skinName(id), datos.stats);
    }
    const objetos = new Map();
    for (const [id, datos] of Object.entries(items?.data || {})) {
      if (datos && datos.stats) objetos.set(String(id), datos.stats);
    }
    if (!campeones.size) throw new Error('lista de campeones vacia');
    datosBase = { campeones, objetos, version, intento: datosBase.intento, error: null };
    console.log(`Datos base listos: ${campeones.size} campeones y ${objetos.size} objetos (${version}).`);
    return true;
  } catch (error) {
    datosBase.error = error.message;
    console.log(`Datos base: no se pudieron descargar (${error.message}). Se reintenta en un minuto.`);
    return false;
  }
}

// Se piden al arrancar; si falla, el bucle de abajo lo reintenta.
void cargarDatosBase();

/* Lo que suma cada objeto de Data Dragon. */
const SUMAS_OBJETO = {
  FlatHPPoolMod: 'vidaPlana',
  PercentHPPoolMod: 'vidaPorciento',
  FlatMPPoolMod: 'manaPlana',
  PercentMPPoolMod: 'manaPorciento',
  FlatPhysicalDamageMod: 'fisicoPlano',
  PercentAttackDamageMod: 'fisicoPorciento',
  FlatMagicDamageMod: 'magicoPlano',
  FlatArmorMod: 'armaduraPlana',
  PercentArmorMod: 'armaduraPorciento',
  FlatSpellBlockMod: 'resistenciaPlana',
  PercentAttackSpeedMod: 'ataquePorciento',
  FlatMovementSpeedMod: 'movimientoPlano',
  PercentMovementSpeedMod: 'movimientoPorciento',
  FlatHPRegenMod: 'regenVidaPlana',
  FlatMPRegenMod: 'regenManaPlana',
  FlatCritChanceMod: 'criticoPlano',
  PercentCooldownMod: 'reduccion',
  PercentLifeStealMod: 'roboVida',
  PercentOmnivampMod: 'omnivamp',
  PercentTenacityMod: 'tenacidad',
  FlatArmorPenetrationMod: 'letalidad',
  PercentArmorPenetrationMod: 'penArmadura'
};

function sumarObjetos(items) {
  const total = {
    vidaPlana: 0, vidaPorciento: 0, manaPlana: 0, manaPorciento: 0,
    fisicoPlano: 0, fisicoPorciento: 0, magicoPlano: 0,
    armaduraPlana: 0, armaduraPorciento: 0, resistenciaPlana: 0,
    ataquePorciento: 0, movimientoPlano: 0, movimientoPorciento: 0,
    regenVidaPlana: 0, regenManaPlana: 0, criticoPlano: 0, reduccion: 0,
    roboVida: 0, omnivamp: 0, tenacidad: 0, letalidad: 0, penArmadura: 0
  };
  const catalogo = datosBase.objetos;
  if (!catalogo) return total;
  for (const item of Array.isArray(items) ? items : []) {
    const id = item?.Id ?? item?.id;
    if (id === null || id === undefined) continue;
    const stats = catalogo.get(String(id));
    if (!stats) continue;
    const cuantos = Number(item?.Count ?? item?.count);
    const veces = Number.isFinite(cuantos) && cuantos > 0 ? cuantos : 1;
    for (const [campo, destino] of Object.entries(SUMAS_OBJETO)) {
      const valor = Number(stats[campo]);
      if (Number.isFinite(valor)) total[destino] += valor * veces;
    }
  }
  return total;
}

/* Las 18 estadisticas calculadas. Devuelve null si no hay datos base. */
function calcularStats(hero, common) {
  const catalogo = datosBase.campeones;
  if (!catalogo) return null;
  const base = catalogo.get(skinName(common?.Identifier || hero?.champion || ''));
  if (!base) return null;
  const nivel = Math.max(1, Math.round(Number(common?.Level ?? hero?.Level ?? 1) || 1));
  const pasos = nivel - 1;
  const suma = sumarObjetos(hero?.Items);
  const numero = valor => {
    const n = Number(valor);
    return Number.isFinite(n) ? n : 0;
  };
  const crece = (campo, porNivel) => numero(base[campo]) + (porNivel ? numero(base[porNivel]) * pasos : 0);
  const conPorcentaje = (valor, porciento, plano) => valor * (1 + (porciento || 0)) + (plano || 0);

  return {
    vida: conPorcentaje(crece('hp', 'hpperlevel'), suma.vidaPorciento, suma.vidaPlana),
    mana: conPorcentaje(crece('mp', 'mpperlevel'), suma.manaPorciento, suma.manaPlana),
    fisico: conPorcentaje(crece('attackdamage', 'attackdamageperlevel'), suma.fisicoPorciento, suma.fisicoPlano),
    magico: suma.magicoPlano,
    armadura: conPorcentaje(crece('armor', 'armorperlevel'), suma.armaduraPorciento, suma.armaduraPlana),
    resistencia: crece('spellblock', 'spellblockperlevel') + suma.resistenciaPlana,
    velocidadAtaque: numero(base.attackspeed)
      * (1 + (numero(base.attackspeedperlevel) * pasos) / 100 + suma.ataquePorciento),
    velocidadMovimiento: conPorcentaje(crece('movespeed', null), suma.movimientoPorciento, suma.movimientoPlano),
    regeneracionVida: crece('hpregen', 'hpregenperlevel') + suma.regenVidaPlana,
    regeneracionMana: crece('mpregen', 'mpregenperlevel') + suma.regenManaPlana,
    critico: suma.criticoPlano,
    aceleracion: Math.max(0, -suma.reduccion * 100),
    roboVida: suma.roboVida,
    omnivampirismo: suma.omnivamp,
    alcance: numero(base.attackrange),
    tenacidad: suma.tenacidad,
    letalidad: suma.letalidad,
    penetracionArmadura: suma.penArmadura
  };
}

let liveActiveStats = null;
let liveActiveError = null;

/* Las estadisticas del heroe. Si el cliente del juego esta publicando las del
   jugador que sigue la camara y es este mismo, esas mandan: son las de verdad. */
function statsConLasDelCliente(hero, common) {
  /* Se empieza por lo calculado y encima se pone lo que mande el juego. */
  const stats = calcularStats(hero, common) || {};
  for (const [campo, valor] of Object.entries(compactStats(hero))) {
    if (valor !== null && valor !== undefined && Number.isFinite(valor)) stats[campo] = valor;
  }
  if (!liveActiveStats || !liveActiveStats.champion || !liveActiveStats.stats) return stats;
  const campeon = skinName(common?.Identifier || hero?.champion);
  if (!campeon || campeon !== skinName(liveActiveStats.champion)) return stats;
  for (const [campo, valor] of Object.entries(liveActiveStats.stats)) {
    if (valor !== null && valor !== undefined && Number.isFinite(valor)) stats[campo] = valor;
  }
  stats.delCliente = true;
  return stats;
}

function compactPlayer(hero, gameTime, gameId) {
  const info = hero.Info || {};
  const common = hero.Common || {};
  const identity = championIdentityForPlayer(hero, info, gameId);
  // De dónde salió el nombre. Solo lo lee el panel de diagnóstico (?debug=1).
  const crudo = String(hero?.NameAndTagline ?? info.Name ?? '').trim();
  const nombreSensor = crudo && skinName(crudo) !== skinName(common.Identifier) ? crudo : '';
  const nombreCliente = liveNameFor(info.Team, identity.champion) || '';
  const nameFrom = nombreSensor ? 'sensor'
    : (nombreCliente ? 'cliente'
      : ((rememberedNames.has(String(info.NetworkId)) || previousNames.has(String(info.NetworkId))) ? 'memoria' : 'ninguno'));
  const spells = {};
  for (const key of ['Q', 'W', 'E', 'R', 'D', 'F']) {
    spells[key.toLowerCase()] = compactSpell(hero[key], gameTime);
  }
  const role = roleFromBuffs(common);

  return {
    id: info.NetworkId ?? null,
    team: info.Team ?? null,
    side: sideForTeam(info.Team),
    index: hero.HeroIndex ?? null,
    role,
    quest: compactQuest(hero, role),
    champion: identity.champion,
    championForm: identity.form,
    player: playerDisplayName(hero, info, gameId, liveNameFor(info.Team, identity.champion), identity.champion),
    nameFrom,
    position: compactPosition(info.Position),
    level: common.Level ?? null,
    experience: hero.Experience ?? null,
    kda: {
      kills: hero.Kills ?? null,
      deaths: hero.Deaths ?? null,
      assists: hero.Assists ?? null
    },
    cs: {
      total: hero.CreepScore ?? null,
      lane: hero.LaneMinionKills ?? null,
      neutral: hero.NeutralMinionKills ?? null
    },
    gold: {
      current: hero.Gold ?? null,
      total: hero.TotalGold ?? null,
      givenOnDeath: hero.GoldGivenOnDeath ?? null
    },
    stats: statsConLasDelCliente(hero, { ...common, Identifier: identity.champion }),
    health: {
      current: common.Health ?? null,
      max: common.MaxHealth ?? null
    },
    resource: {
      current: hero.Resource ?? null,
      max: hero.MaxResource ?? null,
      type: hero.ResourceType ?? null
    },
    alive: common.IsAlive ?? null,
    // Solo tiene sentido mientras está muerto; el HUD lo pinta sobre el icono.
    respawnIn: common.IsAlive === false ? respawnSecondsLeft(hero, gameTime) : null,
    zombie: common.IsZombie ?? null,
    recalling: common.IsRecalling ?? null,
    targetable: common.IsTargetable ?? null,
    respawnTime: hero.RespawnTime ?? null,
    visionScore: hero.VisionScore ?? null,
    // Solo los buffs con ventana compatible con los de objetivo (barón o
    // ancestral). El resto de buffs del campeón no viajan al HUD.
    buffs: compactHeroBuffs(common),
    items: Array.isArray(hero.Items) ? hero.Items.map(compactItem) : [],
    runes: Array.isArray(hero.Perks) ? hero.Perks.map(perk => perk.Id ?? null) : [],
    spells
  };
}

// ============================================================================
// SKINS DEL CLIENTE
// El sensor no envía la skin de cada campeón, pero el cliente del juego sí la
// publica en su API local: 127.0.0.1:2999/liveclientdata/playerlist.
// Se consulta cada pocos segundos y se guarda un mapa equipo+campeón → skin.
//
// Si el cliente no responde (partida sin empezar, repetición antigua, cliente
// cerrado) el mapa se queda vacío y las fichas usan el arte base del campeón:
// esto nunca puede romper ni frenar el HUD, solo mejora el retrato.
// ============================================================================
const LIVE_CLIENT_PATH = '/liveclientdata/playerlist';
const LIVE_SKINS_EVERY_MS = 3000;
const liveSkins = new Map();
// La misma respuesta trae el nombre de cada jugador (summonerName / riotId).
// El sensor a veces lo entrega vacío; el cliente del juego, no.
const liveNames = new Map();
let liveSkinsInFlight = false;
let liveSkinsFails = 0;
let liveSkinsLastPoll = 0;
let liveSkinsLogged = '';
// Lo último que publicó el cliente del juego, para el informe de diagnóstico.
const liveDiag = { at: null, cuantos: 0, error: null, muestra: [] };
let liveSkinsError = null;

// El cliente publica el nombre visible («Cho'Gath») y el sensor el identificador
// interno («Chogath»). Al normalizar los dos coinciden casi siempre; estos son
// los pocos campeones cuyo nombre visible no se parece al identificador.
const SKIN_ALIASES = {
  wukong: 'monkeyking',
  nunuwillump: 'nunu',
  nunuandwillump: 'nunu',
  renataglasc: 'renata'
};

function skinName(value) {
  const base = String(value || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-zA-Z0-9]/g, '')
    .toLowerCase();
  return SKIN_ALIASES[base] || base;
}

function getLiveClientJson(path, limiteBytes = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const request = https.request({
      hostname: '127.0.0.1',
      port: 2999,
      path,
      method: 'GET',
      // Certificado propio del cliente del juego, igual que en /replay.
      rejectUnauthorized: false
    }, response => {
      if ((response.statusCode || 0) < 200 || (response.statusCode || 0) >= 300) {
        request.destroy(new Error(`HTTP ${response.statusCode}`));
        return;
      }
      const chunks = [];
      let size = 0;
      response.on('data', chunk => {
        size += chunk.length;
        if (size > limiteBytes) {
          request.destroy(new Error('Respuesta demasiado grande'));
          return;
        }
        chunks.push(chunk);
      });
      response.on('end', () => {
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
        } catch (error) {
          reject(error);
        }
      });
    });
    request.setTimeout(1500, () => request.destroy(new Error('sin respuesta')));
    request.on('error', reject);
    request.end();
  });
}

/* ------------------------------------------------------------------
   ESTADISTICAS EXACTAS DEL JUGADOR QUE SIGUE LA CAMARA
   El GameInfo de la repeticion NO trae armadura, poder, velocidad...
   El cliente del juego SI las publica, con los 18 campos, en su API
   local (127.0.0.1:2999). Pero solo del jugador que se esta viendo:
   no hay forma de pedirselas a los diez a la vez.
   ------------------------------------------------------------------ */
const LIVE_ACTIVE_PATH = '/liveclientdata/activeplayer';

function statsDelCliente(stats) {
  if (!stats || typeof stats !== 'object') return null;
  const numero = valor => {
    const n = Number(valor);
    return Number.isFinite(n) ? n : null;
  };
  return {
    vida: numero(stats.maxHealth),
    mana: numero(stats.resourceMax),
    fisico: numero(stats.attackDamage),
    magico: numero(stats.abilityPower),
    armadura: numero(stats.armor),
    resistencia: numero(stats.magicResist ?? stats.spellBlock),
    velocidadAtaque: numero(stats.attackSpeed),
    velocidadMovimiento: numero(stats.moveSpeed),
    regeneracionVida: numero(stats.healthRegenRate),
    regeneracionMana: numero(stats.resourceRegenRate),
    critico: numero(stats.critChance),
    aceleracion: numero(stats.abilityHaste),
    roboVida: numero(stats.lifeSteal),
    omnivampirismo: numero(stats.omnivamp),
    alcance: numero(stats.attackRange),
    tenacidad: numero(stats.tenacity),
    letalidad: numero(stats.physicalLethality),
    penetracionArmadura: numero(stats.armorPenetrationPercent)
  };
}

async function refreshLiveActive() {
  try {
    // /activeplayer no es /allgamedata: championStats y summonerName vienen
    // en la raíz. En espectador Riot puede responder que no está soportado.
    const activo = await getLiveClientJson(LIVE_ACTIVE_PATH, 4 * 1024 * 1024);
    if (!activo || activo.error || !activo.championStats) {
      liveActiveStats = null;
      liveActiveError = typeof activo?.error === 'string' ? activo.error : null;
      return;
    }
    const nombre = String(activo.summonerName || '').trim();
    let suyo = null;
    if (nombre) {
      try {
        const lista = await getLiveClientJson(LIVE_CLIENT_PATH, 4 * 1024 * 1024);
        if (Array.isArray(lista)) {
          suyo = lista.find(jugador => String(jugador?.summonerName || '').trim() === nombre) || null;
        }
      } catch {
        // Las estadísticas del activo siguen siendo válidas aunque no podamos
        // resolver su campeón mediante playerlist.
      }
    }
    liveActiveError = null;
    liveActiveStats = {
      champion: suyo?.championName ? String(suyo.championName) : null,
      summoner: nombre || null,
      stats: statsDelCliente(activo.championStats)
    };
  } catch (error) {
    // Sin partida, sin observador o cliente cerrado: se olvida lo anterior.
    liveActiveError = error?.message || String(error);
    liveActiveStats = null;
  }
}

async function refreshLiveSkins() {
  if (liveSkinsInFlight) return;
  liveSkinsInFlight = true;
  try {
    const list = await getLiveClientJson(LIVE_CLIENT_PATH);
    if (!Array.isArray(list)) throw new Error(`respuesta inesperada (${typeof list})`);
    liveSkinsError = null;
    // Se guardan dos jugadores tal cual los publica el juego: si algo no
    // cuadra, en el informe se ve exactamente qué manda.
    liveDiag.at = new Date().toISOString();
    liveDiag.cuantos = list.length;
    liveDiag.muestra = list.slice(0, 2).map(entry => ({ ...entry, items: undefined, runes: undefined, summonerSpells: undefined, scores: undefined }));
    const next = new Map();
    const nextNames = new Map();
    for (const entry of list) {
      const teamName = String(entry?.team || '').toUpperCase();
      const team = teamName === 'ORDER' ? 1 : teamName === 'CHAOS' ? 2 : null;
      const champion = skinName(entry?.championName || entry?.rawChampionName);
      if (!champion) continue;
      const skin = Number(entry?.skinID);
      if (team !== null && Number.isFinite(skin) && skin >= 0) next.set(`${team}-${champion}`, skin);
      const nombre = String(entry?.summonerName || entry?.riotId || '').trim();
      if (nombre) {
        if (team !== null) nextNames.set(`${team}-${champion}`, nombre);
        // Sin equipo también sirve como último recurso, por campeón.
        nextNames.set(`*-${champion}`, nombre);
      }
    }
    // Nada de lanzar error si no hay skins: los nombres valen por sí solos.
    liveSkins.clear();
    for (const [key, value] of next) liveSkins.set(key, value);
    liveNames.clear();
    for (const [key, value] of nextNames) liveNames.set(key, value);
    liveSkinsFails = 0;
    // Una sola línea por partida en la consola: lo que el cliente publicó.
    const firma = [...liveSkins].map(([key, value]) => `${key}=${value}`).join(' | ');
    if (firma !== liveSkinsLogged) {
      liveSkinsLogged = firma;
      console.log(`Skins del cliente: ${firma || 'ninguna'}`);
      const nombres = [...liveNames].filter(([key]) => !key.startsWith('*'))
        .map(([key, value]) => `${key}=${value}`).join(' | ');
      if (nombres) console.log(`Nombres del cliente: ${nombres}`);
    }
  } catch (error) {
    // Tras varios fallos seguidos se olvida lo anterior: mejor el arte base que
    // arrastrar la skin de una partida que ya terminó.
    liveSkinsFails += 1;
    liveSkinsError = error?.code || error?.message || String(error);
    liveDiag.at = new Date().toISOString();
    liveDiag.error = liveSkinsError;
    if (liveSkinsError !== liveSkinsLogged) {
      liveSkinsLogged = liveSkinsError;
      console.log(`Skins del cliente: no se pudo leer 127.0.0.1:2999 (${liveSkinsError})`);
    }
    if (liveSkinsFails >= 3) {
      liveSkins.clear();
      liveNames.clear();
    }
  } finally {
    liveSkinsInFlight = false;
  }
}

function skinForPlayer(player) {
  if (!player || !player.champion) return null;
  const skin = liveSkins.get(`${player.team}-${skinName(player.champion)}`);
  return Number.isFinite(skin) ? skin : null;
}

// Nombre del jugador según el cliente del juego (el mismo de la lista de skins).
function liveNameFor(team, champion) {
  if (!champion) return null;
  const clave = skinName(champion);
  if (team !== null && team !== undefined) {
    const nombre = liveNames.get(`${team}-${clave}`);
    if (nombre) return nombre;
  }
  return liveNames.get(`*-${clave}`) || null;
}

const LANE_NAMES = { 0: 'bot', 1: 'mid', 2: 'top' };
const TURRET_TIERS = {
  0: 'base',
  1: 'inhibitor',
  2: 'inner',
  3: 'outer',
  4: 'nexus',
  5: 'nexus'
};

function parseTurretName(name) {
  const match = /Turret_T(Order|Chaos)_L(\d+)_P(\d+)/i.exec(name || '');
  if (!match) return { lane: null, laneCode: null, tier: null, tierCode: null, countsTowardTowers: null };
  const laneCode = Number(match[2]);
  const tierCode = Number(match[3]);
  return {
    lane: LANE_NAMES[laneCode] ?? null,
    laneCode,
    tier: TURRET_TIERS[tierCode] ?? null,
    tierCode,
    // P0 es la torreta especial de base presente en GameInfo.
    countsTowardTowers: tierCode !== 0
  };
}

function compactTurret(turret) {
  const info = turret.Info || {};
  const common = turret.Common || {};
  return {
    id: info.NetworkId ?? null,
    name: info.Name ?? null,
    team: info.Team ?? null,
    side: sideForTeam(info.Team),
    ...parseTurretName(info.Name),
    position: compactPosition(info.Position),
    alive: common.IsAlive ?? null,
    health: common.Health ?? null,
    maxHealth: common.MaxHealth ?? null,
    plates: turret.PlateCount ?? null,
    maxPlates: turret.MaxPlateCount ?? null
  };
}

function compactInhibitor(inhibitor) {
  const info = inhibitor.Info || {};
  const match = /Inhib_T(?:Order|Chaos)_L(\d+)/i.exec(info.Name || '');
  const laneCode = match ? Number(match[1]) : null;
  return {
    id: info.NetworkId ?? null,
    name: info.Name ?? null,
    team: info.Team ?? null,
    side: sideForTeam(info.Team),
    lane: LANE_NAMES[laneCode] ?? null,
    laneCode,
    position: compactPosition(info.Position),
    health: inhibitor.Health ?? null,
    maxHealth: inhibitor.MaxHealth ?? null,
    status: inhibitor.Status ?? null
  };
}

function compactNexus(nexus) {
  const info = nexus.Info || {};
  return {
    id: info.NetworkId ?? null,
    name: info.Name ?? null,
    team: info.Team ?? null,
    side: sideForTeam(info.Team),
    position: compactPosition(info.Position),
    health: nexus.Health ?? null,
    maxHealth: nexus.MaxHealth ?? null,
    status: nexus.Status ?? null
  };
}

function campKind(name) {
  const normalized = String(name || '').toLowerCase();
  if (normalized.includes('dragon crab')) return 'scuttle-dragon';
  if (normalized.includes('baron crab')) return 'scuttle-baron';
  if (normalized.includes('dragon')) return 'dragon';
  if (normalized.includes('horde') || normalized.includes('grub')) return 'grubs';
  if (normalized.includes('herald')) return 'riftHerald';
  if (normalized.includes('atakhan')) return 'atakhan';
  if (normalized.includes('baron')) return 'baron';
  const kinds = {
    'minion_order red': 'red-order',
    'minion_order blue': 'blue-order',
    'minion_chaos red': 'red-chaos',
    'minion_chaos blue': 'blue-chaos'
  };
  return kinds[normalized] || 'unknown';
}

function objectiveSpawnAt(kind, endTime) {
  const target = finiteNumber(endTime);
  if (target === null) return null;
  // Los primeros marcadores de dragón y vacularbas llegan un minuto antes
  // y después aparece otro marcador con el minuto restante. Se fija la
  // aparición inicial real para que la cuenta nunca salte de 00:00 a 01:00.
  if (kind === 'dragon' && target <= 300) return 300;
  if (kind === 'grubs' && target <= 480) return 480;
  return target;
}

function compactObjectives(game, gameTime) {
  const camps = [];
  const neutralMinions = Array.isArray(game.NeutralMinions) ? game.NeutralMinions : [];
  for (const minion of neutralMinions) {
    const info = minion.Info || {};
    const common = minion.Common || {};
    if (common.Identifier !== 'SRU_CampRespawnMarker') continue;
    const buffs = Array.isArray(common.Buffs) ? common.Buffs : [];
    const timer = buffs.find(buff => /camprespawncountdown/i.test(buff?.Name || ''));
    if (!timer) continue;
    const kind = campKind(info.Name);
    const spawnAt = objectiveSpawnAt(kind, timer.EndTime);
    camps.push({
      id: info.NetworkId ?? null,
      name: info.Name ?? null,
      kind,
      position: compactPosition(info.Position),
      spawnAt,
      remaining: remainingUntil(spawnAt, gameTime),
      timerVisible: !/hidden/i.test(timer.Name || '')
    });
  }

  const active = {
    dragon: game.Dragon !== null && game.Dragon !== undefined,
    baron: game.Baron !== null && game.Baron !== undefined,
    atakhan: game.Atakhan !== null && game.Atakhan !== undefined,
    riftHerald: game.RiftHerald !== null && game.RiftHerald !== undefined,
    grubs: game.Grubs !== null && game.Grubs !== undefined
  };
  // Los punteros pueden ser nulos aunque la unidad sí esté en NeutralMinions.
  // Solo una unidad objetivo con IsAlive confirma presencia; los marcadores
  // SRU_CampRespawnMarker tienen IsAlive=true incluso cuando el pozo está vacío.
  const observedActive = new Map();
  const presenceObservations = [];
  for (const unit of neutralMinions) {
    const kind = objectiveKindFromUnit(unit);
    const alive = unit?.Common?.IsAlive;
    if (!kind || typeof alive !== 'boolean') continue;
    presenceObservations.push({ kind, id: unit?.Info?.NetworkId, alive });
    observedActive.set(kind, (observedActive.get(kind) || false) || alive);
  }
  for (const [kind, alive] of observedActive) active[kind] = alive;
  for (const [kind, field] of Object.entries({ dragon: 'Dragon', baron: 'Baron',
    grubs: 'Grubs', riftHerald: 'RiftHerald', atakhan: 'Atakhan' })) {
    const values = Array.isArray(game[field]) ? game[field] : [game[field]];
    for (const unit of values) {
      if (!unit || unit?.Common?.Identifier === 'SRU_CampRespawnMarker') continue;
      const alive = unit?.Common?.IsAlive;
      presenceObservations.push({ kind, id: unit?.Info?.NetworkId, alive });
      if (alive === false && !observedActive.has(kind)) active[kind] = false;
    }
  }
  const retainedPresence = objectivePresence.update({ gameId: game.GameId, time: gameTime,
    observations: presenceObservations, defeated: objectiveTracking.defeatedObjectives, camps });
  for (const kind of retainedPresence) active[kind] = true;

  // Elimina marcadores agotados: dejar uno en 00:00 impediría seleccionar el
  // siguiente dragón o el Heraldo aunque ya exista un horario posterior.
  for (let index = camps.length - 1; index >= 0; index -= 1) {
    const camp = camps[index];
    if (finiteNumber(camp.remaining) !== null && camp.remaining <= 0.05 && !active[camp.kind]) {
      camps.splice(index, 1);
    }
  }
  const hasCamp = kind => camps.some(camp => camp.kind === kind);
  const addScheduledCamp = (kind, spawnAt) => {
    if (hasCamp(kind) || active[kind] || objectiveTracking.defeatedKinds.has(kind)) return;
    if (gameTime !== null && gameTime >= spawnAt) return;
    camps.push({
      id: `schedule-${kind}`,
      name: kind,
      kind,
      position: null,
      spawnAt,
      remaining: remainingUntil(spawnAt, gameTime),
      timerVisible: true,
      scheduled: true
    });
  };

  // Tras una muerte el juego puede tardar en crear el siguiente marcador o no
  // incluirlo. Dragón reaparece a los 5 minutos y Barón a los 6.
  for (const kind of ['dragon', 'baron']) {
    const spawnAt = objectiveTracking.respawnAt.get(kind);
    if (spawnAt === undefined || hasCamp(kind) || active[kind]) continue;
    camps.push({
      id: `tracked-${kind}-respawn`, name: kind, kind, position: null,
      spawnAt, remaining: remainingUntil(spawnAt, gameTime), timerVisible: true, tracked: true
    });
  }
  // Horarios iniciales para continuar la secuencia aunque no haya marcador nativo.
  addScheduledCamp('riftHerald', 900);
  addScheduledCamp('atakhan', 1200);
  // Barón aparece siempre a los 20:00, independientemente de cuándo muera el Heraldo.
  addScheduledCamp('baron', 1200);

  return {
    // El juego entrega «Fire», «Water»… El HUD solo conoce los nombres
    // canónicos, así que se normaliza aquí y se conserva el original si algún
    // día aparece un tipo nuevo.
    upcomingDragonType: normalizedDragonName(game.UpcomingDragonType),
    // Tipo del dragón que está vivo en el pozo (para su icono cuando ya salió).
    dragonType: liveDragonType(game),
    active,
    camps
  };
}

function normalizedDragonName(value) {
  const raw = typeof value === 'string' && value.trim() ? value.trim() : null;
  return normalizeDragonType(raw) || raw;
}

function liveDragonType(game) {
  const candidates = [];
  if (game.Dragon && typeof game.Dragon === 'object') candidates.push(game.Dragon);
  const units = Array.isArray(game.NeutralMinions) ? game.NeutralMinions : [];
  for (const unit of units) {
    if (objectiveKindFromUnit(unit) === 'dragon' && unit?.Common?.IsAlive === true) candidates.push(unit);
  }
  for (const unit of candidates) {
    const type = dragonTypeFromUnit(unit);
    if (type) return type;
  }
  return null;
}

function compactWards(game) {
  const minions = Array.isArray(game.Minions) ? game.Minions : [];
  const wards = [];
  for (const minion of minions) {
    const info = minion.Info || {};
    const common = minion.Common || {};
    const identifier = common.Identifier || '';
    if (!/ward|trinket/i.test(identifier)) continue;
    wards.push({
      id: info.NetworkId ?? null,
      type: identifier,
      name: info.Name ?? null,
      team: info.Team ?? null,
      side: sideForTeam(info.Team),
      position: compactPosition(info.Position),
      alive: common.IsAlive ?? null,
      health: common.Health ?? null,
      maxHealth: common.MaxHealth ?? null
    });
  }
  return wards;
}

function eventCounts(gameEvents) {
  const counts = {};
  for (const [name, events] of Object.entries(gameEvents || {})) {
    counts[name] = Array.isArray(events) ? events.length : null;
  }
  return counts;
}

function objectiveKindFromUnit(unit) {
  const info = unit?.Info || {};
  const common = unit?.Common || {};
  const name = String(info.Name || '').toLowerCase();
  const identifier = String(common.Identifier || '').toLowerCase();
  if (identifier === 'sru_camprespawnmarker') return null;
  if (name.startsWith('sru_dragon_') || identifier.startsWith('sru_dragon')) return 'dragon';
  if (identifier.startsWith('sru_baron') || name.startsWith('sru_baron')) return 'baron';
  if (identifier === 'sru_horde' || name.startsWith('sru_horde')) return 'grubs';
  if (identifier === 'sru_riftherald' || name.startsWith('sru_riftherald')) return 'riftHerald';
  if (identifier === 'sru_atakhan') return 'atakhan';
  return null;
}

function normalizeDragonType(value) {
  const normalized = String(value || '').toLowerCase();
  if (!normalized) return null;
  if (normalized.includes('elder')) return 'Elder';
  if (normalized.includes('infernal') || normalized.includes('fire')) return 'Infernal';
  if (normalized.includes('mountain') || normalized.includes('earth')) return 'Mountain';
  if (normalized.includes('ocean') || normalized.includes('water')) return 'Ocean';
  if (normalized.includes('cloud') || normalized.includes('air')) return 'Cloud';
  if (normalized.includes('hextech')) return 'Hextech';
  if (normalized.includes('chemtech')) return 'Chemtech';
  return null;
}

function dragonTypeFromUnit(unit) {
  return normalizeDragonType(`${unit?.Info?.Name || ''} ${unit?.Common?.Identifier || ''}`);
}

function objectiveKindFromEvent(value) {
  const byNumber = ['dragon', 'baron', 'grubs', 'atakhan', 'riftHerald'];
  if (Number.isInteger(value)) return byNumber[value] || null;
  const normalized = String(value || '').toLowerCase();
  const kinds = {
    dragon: 'dragon',
    baron: 'baron',
    horde: 'grubs',
    grubs: 'grubs',
    atakhan: 'atakhan',
    riftherald: 'riftHerald'
  };
  return kinds[normalized] || null;
}

function resetObjectiveTracking(gameId) {
  objectivePresence.reset();
  objectiveTracking = {
    gameId,
    previousGameTime: null,
    scores: emptyObjectiveScores(),
    objectiveKinds: new Map(),
    dragonTypes: new Map(),
    unitTeams: new Map(),
    countedObjectives: new Set(),
    defeatedKinds: new Set(),
    defeatedObjectives: new Set(),
    defeatedGrubIds: new Set(),
    defeatedGrubTeams: new Map(),
    grubNotice: null,
    dragonNotice: null,
    baronNotice: null,
    heraldNotice: null,
    respawnAt: new Map(),
    // Ventanas de buff de objetivo por equipo, abiertas con la muerte real
    // del barón o del ancestral. Guardan también quién estaba vivo entonces.
    buffWindows: { 1: null, 2: null },
    seenBuffNames: new Set()
  };
}

function registerUnitTeams(units) {
  for (const unit of units || []) {
    const id = finiteNumber(unit?.Info?.NetworkId);
    const team = finiteNumber(unit?.Info?.Team);
    if (id !== null && (team === 1 || team === 2)) objectiveTracking.unitTeams.set(id, team);
  }
}

function recordSecuredObjective(kind, objectiveId, killerId) {
  const team = objectiveTracking.unitTeams.get(killerId);
  if (!kind || !finiteNumber(objectiveId) || objectiveId <= 0 || (team !== 1 && team !== 2)) return;
  const key = `${kind}:${objectiveId}`;
  if (objectiveTracking.countedObjectives.has(key)) return;
  objectiveTracking.countedObjectives.add(key);
  objectiveTracking.scores[team][kind] += 1;
  if (kind === 'dragon') {
    const dragonType = objectiveTracking.dragonTypes.get(objectiveId) || null;
    objectiveTracking.scores[team].dragonTypes.push(dragonType);
    objectiveTracking.scores[team].dragonType = dragonType
      || objectiveTracking.scores[team].dragonType;
  }
}

function updateObjectiveScores(game) {
  const gameId = game.GameId ?? null;
  const gameTime = finiteNumber(game.GameTime);
  const newGame = gameId !== null && objectiveTracking.gameId !== null && gameId !== objectiveTracking.gameId;
  const timeReset = gameTime !== null && objectiveTracking.previousGameTime !== null
    && gameTime + 5 < objectiveTracking.previousGameTime;
  if (newGame || timeReset || (gameId !== null && objectiveTracking.gameId === null)) {
    resetObjectiveTracking(gameId);
  }
  objectiveTracking.previousGameTime = gameTime;

  registerUnitTeams(game.Heroes);
  registerUnitTeams(game.Minions);
  registerUnitTeams(game.NeutralMinions);
  const upcomingDragonType = normalizeDragonType(game.UpcomingDragonType);
  // El puntero del objetivo puede publicarse aunque NeutralMinions lo omita.
  // Registrar también esas unidades permite reconocer después su DeathEvent.
  const objectiveUnits = [...(game.NeutralMinions || [])];
  for (const field of ['Dragon', 'Baron', 'Grubs', 'RiftHerald', 'Atakhan']) {
    const value = game[field];
    objectiveUnits.push(...(Array.isArray(value) ? value : value ? [value] : []));
  }
  for (const unit of objectiveUnits) {
    const id = finiteNumber(unit?.Info?.NetworkId);
    const kind = objectiveKindFromUnit(unit);
    if (id !== null && kind) {
      objectiveTracking.objectiveKinds.set(id, kind);
      if (kind === 'dragon') {
        const confirmedType = dragonTypeFromUnit(unit);
        if (confirmedType) objectiveTracking.dragonTypes.set(id, confirmedType);
      }
    }
  }

  // Reparto real del buff: el juego se lo da a los miembros vivos del equipo
  // que mata el objetivo, y se pierde al morir. Se congela ese reparto aquí.
  const abrirVentanaBuff = (buffKind, at, securedByTeam) => {
    if (at === null || (securedByTeam !== 1 && securedByTeam !== 2)) return;
    const duration = OBJECTIVE_BUFF_SECONDS[buffKind];
    if (!duration) return;
    const eligible = new Set();
    for (const hero of Array.isArray(game.Heroes) ? game.Heroes : []) {
      const info = hero?.Info || {};
      const common = hero?.Common || {};
      if (info.Team !== securedByTeam || common.IsAlive === false) continue;
      const id = finiteNumber(info.NetworkId);
      if (id !== null) eligible.add(id);
    }
    objectiveTracking.buffWindows[securedByTeam] = {
      kind: buffKind,
      startAt: at,
      endsAt: at + duration,
      duration,
      eligible,
      // Quien muere con el buff lo pierde para siempre: aunque reviva, no lo
      // recupera. Se apunta aquí para no volver a pintarle el marco.
      lost: new Set()
    };
    console.log(`Buff de objetivo | equipo=${securedByTeam} | ${buffKind} | ventana=${duration}s | vivos=${eligible.size}`);
  };

  const trackDefeat = (kind, eventTime, objectiveId, killerId) => {
    if (!kind) return;
    const id = finiteNumber(objectiveId);
    // Un tipo declarado por un evento no basta. La víctima tiene que haber
    // sido registrada como unidad neutral real en este mismo juego.
    if (id === null || objectiveTracking.objectiveKinds.get(id) !== kind) return;
    const at = finiteNumber(eventTime) ?? gameTime;
    const killerTeam = objectiveTracking.unitTeams.get(finiteNumber(killerId));
    const securedByTeam = killerTeam === 1 || killerTeam === 2 ? killerTeam : null;
    // El mismo DeathEvent llega en muchos snapshots; no debe mover el respawn.
    const defeatKey = `${kind}:${id ?? at ?? 'unknown'}`;
    if (objectiveTracking.defeatedObjectives.has(defeatKey)) return;
    objectiveTracking.defeatedObjectives.add(defeatKey);
    objectiveTracking.defeatedKinds.add(kind);
    if (at !== null && kind === 'dragon') {
      objectiveTracking.respawnAt.set(kind, at + 300);
      // Cada dragón tiene un aviso propio; trackDefeat ya descartó eventos repetidos.
      objectiveTracking.dragonNotice = {
        id: `dragon:${String(gameId ?? 'partida')}:${id ?? at ?? 'desconocido'}`,
        kind: 'dragon',
        dragonType: objectiveTracking.dragonTypes.get(id) || null,
        gameId: gameId ?? null,
        gameTime: at,
        team: securedByTeam
      };
      console.log(`Aviso 3D de dragón activado | juego=${gameId ?? 'desconocido'} | tipo=${objectiveTracking.dragonNotice.dragonType || 'desconocido'}`);
      // Solo el dragón ancestral reparte el buff temporal de 150 s.
      if (objectiveTracking.dragonNotice.dragonType === 'Elder') {
        abrirVentanaBuff('elder', at, securedByTeam);
      }
    }
    if (at !== null && kind === 'baron') {
      objectiveTracking.respawnAt.set(kind, at + 360);
      objectiveTracking.baronNotice = {
        id: `baron:${String(gameId ?? 'partida')}:${id ?? at ?? 'desconocido'}`,
        kind: 'baron',
        gameId: gameId ?? null,
        gameTime: at,
        team: securedByTeam
      };
      console.log(`Aviso 3D de Barón activado | juego=${gameId ?? 'desconocido'}`);
      abrirVentanaBuff('baron', at, securedByTeam);
    }
    if (at !== null && kind === 'riftHerald') {
      objectiveTracking.heraldNotice = {
        id: `herald:${String(gameId ?? 'partida')}:${id ?? at ?? 'desconocido'}`,
        kind: 'riftHerald',
        gameId: gameId ?? null,
        gameTime: at,
        team: securedByTeam
      };
      console.log(`Aviso 3D de Heraldo activado | juego=${gameId ?? 'desconocido'}`);
    }
    if (kind === 'grubs' && id !== null && id > 0) {
      objectiveTracking.defeatedGrubIds.add(id);
      if (securedByTeam !== null) objectiveTracking.defeatedGrubTeams.set(id, securedByTeam);
      // El aviso depende exclusivamente de tres muertes con NetworkId distinto.
      // Que Grubs desaparezca al surgir el Heraldo no interviene en esta condición.
      if (objectiveTracking.defeatedGrubIds.size === 3 && !objectiveTracking.grubNotice) {
        const blueGrubs = [...objectiveTracking.defeatedGrubTeams.values()].filter(team => team === 1).length;
        const redGrubs = [...objectiveTracking.defeatedGrubTeams.values()].filter(team => team === 2).length;
        // Las vacularbas se adjudican al equipo que asegura dos de tres, no al que mata la última.
        const grubMajorityTeam = blueGrubs >= 2 ? 1 : redGrubs >= 2 ? 2 : null;
        objectiveTracking.grubNotice = {
          id: `grubs:${String(gameId ?? 'partida')}:${[...objectiveTracking.defeatedGrubIds].sort((a, b) => a - b).join('-')}`,
          kind: 'grubs',
          gameId: gameId ?? null,
          gameTime: at,
          team: grubMajorityTeam,
          defeated: 3
        };
        console.log(`Aviso 3D de vacularbas activado | juego=${gameId ?? 'desconocido'} | muertes=3 | equipo=${grubMajorityTeam ?? 'desconocido'}`);
      }
    }
  };

  const events = game.GameEvents || {};
  for (const event of events.DeathEvents || []) {
    const victimId = finiteNumber(event?.VictimNetworkId);
    const killerId = finiteNumber(event?.KillerNetworkId);
    const kind = objectiveTracking.objectiveKinds.get(victimId);
    trackDefeat(kind, event?.GameTime, victimId, killerId);
    recordSecuredObjective(kind, victimId, killerId);
  }
  // Los robos también llegan como muerte. countedObjectives evita sumarlos dos veces.
  for (const event of events.ObjectiveStealEvents || []) {
    const objectiveId = finiteNumber(event?.ObjectiveNetworkId);
    const killerId = finiteNumber(event?.KillerNetworkId);
    const kind = objectiveTracking.objectiveKinds.get(objectiveId) || null;
    trackDefeat(kind, event?.GameTime, objectiveId, killerId);
    recordSecuredObjective(kind, objectiveId, killerId);
  }

  return {
    1: { ...objectiveTracking.scores[1], dragonTypes: [...objectiveTracking.scores[1].dragonTypes] },
    2: { ...objectiveTracking.scores[2], dragonTypes: [...objectiveTracking.scores[2].dragonTypes] }
  };
}

// ============================================================================
// SERIE DE ORO DE LA PARTIDA
// El postpartida necesita la evolución del oro, no solo el valor final. Cada
// GameInfo ya trae el oro total de cada héroe, así que aquí se guarda una
// muestra cada GOLD_SERIES_STEP segundos de partida. La serie se escribe en
// ingame/data/gold-series.json (y una copia por partida) y el postpartida la lee
// al capturar el resumen. Nunca frena al sensor: si falla el disco, se sigue
// jugando igual y solo falta la gráfica.
// ============================================================================
const GOLD_SERIES_STEP = 15; // segundos de partida entre muestras
const GOLD_SERIES_LATEST = path.join(DATA_DIR, 'gold-series.json');
const GOLD_SERIES_DIR = path.join(DATA_DIR, 'gold-series');
const GOLD_SERIES_KEEP = 12; // partidas que se conservan en disco
fs.mkdirSync(GOLD_SERIES_DIR, { recursive: true });

let goldSeries = newGoldSeries(null);
let goldSeriesDirty = false;
let goldSeriesWriting = false;
let goldSeriesPrunedFor = null;

function newGoldSeries(gameId) {
  return { gameId, step: GOLD_SERIES_STEP, duration: 0, times: [], players: [] };
}

function goldSeriesKey(hero) {
  if (hero.id !== null && hero.id !== undefined) return `id:${hero.id}`;
  return `c:${hero.team}:${hero.champion}`;
}

// Un héroe que aparece a mitad de partida entra con ceros detrás para que todas
// las columnas sigan alineadas con times[].
function goldSeriesAddPlayer(serie, hero, indice) {
  serie.players.push({
    key: goldSeriesKey(hero),
    champion: hero.champion ?? null,
    role: hero.role ?? null,
    // El ingame llama 'order'/'chaos' a los lados; el postpartida usa
    // 'blue'/'red', así que aquí se guarda ya con el nombre de la pantalla.
    side: hero.team === 1 ? 'blue' : hero.team === 2 ? 'red' : null,
    team: hero.team ?? null,
    total: new Array(indice).fill(0)
  });
}

function recordGoldSeries(state) {
  const gameId = state?.meta?.gameId ?? null;
  const gameTime = finiteNumber(state?.meta?.gameTime);
  if (gameTime === null) return;

  if (goldSeries.gameId !== gameId) {
    goldSeries = newGoldSeries(gameId);
    console.log(`Serie de oro: partida nueva | juego=${gameId ?? 'desconocido'}`);
  }
  let ultima = goldSeries.times.length ? goldSeries.times[goldSeries.times.length - 1] : null;
  // Una repetición puede devolver el reloj atrás: la serie empieza otra vez.
  if (ultima !== null && gameTime + 5 < ultima) {
    goldSeries = newGoldSeries(gameId);
    ultima = null;
  }
  if (ultima !== null && gameTime - ultima < GOLD_SERIES_STEP - 0.5) return;

  const heroes = (Array.isArray(state?.players) ? state.players : [])
    .filter(hero => (hero.team === 1 || hero.team === 2) && Number.isFinite(hero.gold?.total));
  if (heroes.length === 0) return;

  for (const hero of heroes) {
    const key = goldSeriesKey(hero);
    if (goldSeries.players.some(jugador => jugador.key === key)) continue;
    goldSeriesAddPlayer(goldSeries, hero, goldSeries.times.length);
  }

  const valores = new Map(heroes.map(hero => [goldSeriesKey(hero), hero.gold.total]));
  const t = Math.round(gameTime);
  goldSeries.times.push(t);
  for (const jugador of goldSeries.players) {
    const valor = valores.get(jugador.key);
    // Si esa muestra no trae el jugador, se repite su último valor conocido.
    jugador.total.push(
      Number.isFinite(valor) ? valor : jugador.total[jugador.total.length - 1] ?? 0
    );
  }
  goldSeries.duration = t;
  goldSeriesDirty = true;
}

function keepGoldSeriesFiles() {
  if (goldSeriesPrunedFor === goldSeries.gameId) return;
  goldSeriesPrunedFor = goldSeries.gameId;
  try {
    const sobrantes = fs
      .readdirSync(GOLD_SERIES_DIR)
      .filter(nombre => nombre.endsWith('.json'))
      .map(nombre => ({
        nombre,
        cuando: fs.statSync(path.join(GOLD_SERIES_DIR, nombre)).mtimeMs
      }))
      .sort((a, b) => b.cuando - a.cuando)
      .slice(GOLD_SERIES_KEEP);
    for (const sobrante of sobrantes) {
      fs.unlinkSync(path.join(GOLD_SERIES_DIR, sobrante.nombre));
    }
  } catch {}
}

const goldSeriesTimer = setInterval(async () => {
  if (!goldSeriesDirty || goldSeriesWriting || goldSeries.times.length === 0) return;
  goldSeriesWriting = true;
  goldSeriesDirty = false;
  const texto = JSON.stringify(goldSeries);
  try {
    const temporal = `${GOLD_SERIES_LATEST}.tmp`;
    await fs.promises.writeFile(temporal, texto);
    await fs.promises.rename(temporal, GOLD_SERIES_LATEST);
    const seguro = String(goldSeries.gameId ?? 'sin-id')
      .replace(/[^a-zA-Z0-9_-]/g, '_')
      .slice(0, 80);
    await fs.promises.writeFile(path.join(GOLD_SERIES_DIR, `${seguro}.json`), texto);
    keepGoldSeriesFiles();
  } catch (error) {
    console.error('No se pudo guardar la serie de oro:', error.message);
  } finally {
    goldSeriesWriting = false;
  }
}, 3000);
goldSeriesTimer.unref();

// ============================================================================
// ASESINATOS ENTRE CAMPEONES Y ASESINATOS MÚLTIPLES
// El GameInfo ya trae los asesinatos en GameEvents.DeathEvents, con el matador,
// la víctima y el segundo de partida. Aquí solo se separan los que son entre
// campeones (los objetivos y los súbditos también salen en esa lista), se
// descartan los ya contados y se encadenan para saber si van dos, tres,
// cuatro o cinco seguidos.
// Márgenes del propio juego: 10 s entre asesinato y asesinato del mismo
// campeón, y 30 s del cuádruple al penta.
// ============================================================================
const MARGEN_CADENA_S = 10;
const MARGEN_PENTA_S = 30;
const ASESINATOS_QUE_SE_MANDAN = 8;
// Lo que se escribe cuando quien mata o quien muere no es un campeón.
const NOMBRES_DE_OBJETIVO = {
  dragon: 'Dragón',
  baron: 'Barón',
  riftHerald: 'Heraldo',
  grubs: 'Vacularbas',
  atakhan: 'Atakhan'
};

// Cuando llega una muerte que no se puede emparejar con nadie (el juego no
// dice quién la causó), se apunta el evento tal cual en este archivo para
// poder mirarlo después en vez de adivinar.
const ASESINATOS_CRUDOS_PATH = path.join(DATA_DIR, 'asesinatos-crudos.json');
// Muestra del primer evento de cada lista de GameEvents, una vez por partida.
// Es el diagnóstico para saber qué manda el juego en cada caso (por ejemplo,
// cómo viene el primer asesinato de la partida).
const EVENTOS_CRUDOS_PATH = path.join(DATA_DIR, 'eventos-crudos.json');
let eventosCrudos = [];
let eventosCrudosTimer = null;
function anotarEventoCrudo(lista, evento, gameId, gameTime) {
  eventosCrudos.push({ cuando: new Date().toISOString(), lista, gameId, gameTime, evento });
  if (eventosCrudos.length > 60) eventosCrudos.shift();
  console.log('[eventos] muestra de ' + lista + ': ' + JSON.stringify(evento));
  clearTimeout(eventosCrudosTimer);
  eventosCrudosTimer = setTimeout(() => {
    fs.promises.writeFile(EVENTOS_CRUDOS_PATH, JSON.stringify(eventosCrudos, null, 1)).catch(() => {});
  }, 400);
}
let asesinatosCrudos = [];
let asesinatosCrudosTimer = null;
function guardarAsesinatoCrudo(entrada) {
  asesinatosCrudos.push(entrada);
  if (asesinatosCrudos.length > 40) asesinatosCrudos.shift();
  clearTimeout(asesinatosCrudosTimer);
  asesinatosCrudosTimer = setTimeout(() => {
    fs.promises.writeFile(ASESINATOS_CRUDOS_PATH, JSON.stringify(asesinatosCrudos, null, 1))
      .catch(() => {});
  }, 400);
}

let killTracking = {
  gameId: null,
  previousGameTime: null,
  vistos: new Map(),
  // Torres vistas (id → equipo) y monstruos vistos (id → nombre), para poder
  // nombrar al que ejecuta: una torre o un bicho que mata a un campeón.
  torres: new Map(),
  monstruos: new Map(),
  listas: new Set(),
  asesinatos: [],
  cadena: null,
  secuencia: 0
};

function resetKillTracking(gameId) {
  killTracking = {
    gameId,
    previousGameTime: null,
    vistos: new Map(),
    torres: new Map(),
    monstruos: new Map(),
    listas: new Set(),
    asesinatos: [],
    cadena: null,
    secuencia: 0
  };
}

// Listas de GameEvents que también pueden traer una muerte de campeón. El
// primer asesinato de la partida llega en FirstBloodEvents, así que hay que
// mirarlas además de DeathEvents: si no, la primera kill se queda sin cartel.
const LISTAS_DE_MUERTE_EXTRA = ['FirstBloodEvents', 'HeroDieEvents'];

// Lectura defensiva para esas listas: se prueban los nombres de campo que se
// usan en este tipo de eventos. Si no está ninguno, no se inventa nada.
function idsDeMuerte(evento) {
  const num = valor => (typeof valor === 'number' && Number.isFinite(valor) ? valor : null);
  return {
    killer: num(evento?.KillerNetworkId) ?? num(evento?.KillerId) ?? num(evento?.SourceNetworkId),
    victim: num(evento?.VictimNetworkId) ?? num(evento?.VictimId) ?? num(evento?.TargetNetworkId),
    at: num(evento?.GameTime) ?? num(evento?.EventTime)
  };
}

// Nombre del monstruo tal como lo da el juego, sin prefijos ni sufijos raros.
// Se descartan los marcadores de campamento, que no son bichos.
function nombreDeMonstruo(unidad) {
  const identificador = String(unidad?.Common?.Identifier || '');
  const bruto = String(unidad?.Info?.Name || '');
  if (/RespawnMarker|TestCube|Sigil/i.test(identificador) || /RespawnMarker|TestCube|Sigil/i.test(bruto)) return null;
  return bruto.replace(/^Minion_/, '').replace(/[\d.]+$/, '').trim() || null;
}

// Quién ha matado cuando el matador NO es un campeón: una torre o un monstruo.
// Es lo que se llama ejecución.
function ejecutorDe(killerId) {
  const torre = killTracking.torres.get(killerId);
  if (torre) return { tipo: 'torre', nombre: 'Torre', team: torre.team };
  const kind = objectiveTracking.objectiveKinds.get(killerId);
  if (kind) {
    return {
      tipo: 'monstruo',
      kind,
      nombre: NOMBRES_DE_OBJETIVO[kind] || null,
      dragonType: objectiveTracking.dragonTypes.get(killerId) || null,
      team: null
    };
  }
  const nombre = killTracking.monstruos.get(killerId);
  if (nombre) return { tipo: 'monstruo', kind: null, nombre, dragonType: null, team: null };
  return null;
}

function updateKillFeed(game, players, turrets) {
  const gameId = game.GameId ?? null;
  const gameTime = finiteNumber(game.GameTime);
  const newGame = gameId !== null && killTracking.gameId !== null && gameId !== killTracking.gameId;
  const timeReset = gameTime !== null && killTracking.previousGameTime !== null
    && gameTime + 5 < killTracking.previousGameTime;
  if (newGame || timeReset || (gameId !== null && killTracking.gameId === null)) {
    resetKillTracking(gameId);
  }
  killTracking.previousGameTime = gameTime;

  const porId = new Map();
  for (const player of players || []) {
    const id = finiteNumber(player?.id);
    if (id !== null) porId.set(id, player);
  }

  // Torres y monstruos que hay ahora, para reconocerlos si matan.
  for (const turret of turrets || []) {
    const id = finiteNumber(turret?.id);
    if (id !== null) killTracking.torres.set(id, { team: finiteNumber(turret?.team) });
  }
  for (const unidad of game.NeutralMinions || []) {
    const id = finiteNumber(unidad?.Info?.NetworkId);
    if (id === null) continue;
    const nombre = nombreDeMonstruo(unidad);
    if (nombre) killTracking.monstruos.set(id, nombre);
  }

  const resumenDeCampeon = player => ({
    id: finiteNumber(player?.id),
    team: finiteNumber(player?.team),
    champion: player?.champion ?? null,
    player: player?.player ?? null
  });

  const anotar = fila => {
    killTracking.asesinatos.push(fila);
    if (killTracking.asesinatos.length > ASESINATOS_QUE_SE_MANDAN) killTracking.asesinatos.shift();
  };

  // Una misma muerte puede llegar repetida en varios GameInfo con el instante
  // redondeado de otra forma. Se compara la pareja matador/víctima y se
  // descarta si es la misma de hace menos de dos segundos: así no se duplica,
  // pero dos muertes distintas (aunque sean en el mismo instante) sí salen.
  const esRepetida = (clave, at) => {
    const antes = killTracking.vistos.get(clave);
    const ahora = at ?? gameTime ?? 0;
    if (antes !== undefined && Math.abs(ahora - antes) <= 2) return true;
    killTracking.vistos.set(clave, ahora);
    return false;
  };

  // Fila de asesinato entre campeones, con su cadena de multikill.
  const registrarAsesinato = (killerId, victimId, at, origen) => {
    const killer = killerId === null ? null : porId.get(killerId);
    const victima = victimId === null ? null : porId.get(victimId);
    if (!killer || !victima || killerId === victimId) return false;
    if (esRepetida(`campeon|${killerId}|${victimId}`, at)) return false;
    killTracking.secuencia += 1;
    const base = `${String(gameId ?? 'partida')}:${killTracking.secuencia}`;
    anotar({
      id: base,
      gameTime: at,
      killer: resumenDeCampeon(killer),
      victim: { tipo: 'campeon', ...resumenDeCampeon(victima) }
    });

    const cadena = killTracking.cadena;
    let nivel = 1;
    if (cadena && cadena.killerId === killerId && at !== null && cadena.lastTime !== null && at >= cadena.lastTime) {
      if (cadena.nivel >= 5) {
        nivel = 1; // después del penta, la siguiente muerte empieza otra cadena
      } else {
        const margen = cadena.nivel >= 4 ? MARGEN_PENTA_S : MARGEN_CADENA_S;
        if (at - cadena.lastTime <= margen) nivel = cadena.nivel + 1;
      }
    }
    killTracking.cadena = {
      id: `${base}:${nivel}`,
      killerId,
      nivel,
      gameTime: at,
      lastTime: at,
      killer: resumenDeCampeon(killer)
    };
    console.log(`[asesinato] ${killer.player} -> ${victima.player} (${origen}, ${at ?? '?'} s) nivel ${nivel}`);
    return true;
  };

  // Muestra de cada lista de eventos, una vez por partida.
  for (const [lista, contenido] of Object.entries(game.GameEvents || {})) {
    if (!Array.isArray(contenido) || !contenido.length) continue;
    if (killTracking.listas.has(lista)) continue;
    killTracking.listas.add(lista);
    anotarEventoCrudo(lista, contenido[0], gameId, gameTime);
  }

  for (const event of game.GameEvents?.DeathEvents || []) {
    const killerId = finiteNumber(event?.KillerNetworkId);
    const victimId = finiteNumber(event?.VictimNetworkId);
    const at = finiteNumber(event?.GameTime) ?? gameTime;
    if (victimId === null) continue;
    const killer = killerId === null ? null : porId.get(killerId);
    const victimaCampeon = porId.get(victimId);
    const tipoObjetivo = objectiveTracking.objectiveKinds.get(victimId) || null;

    // 1) Asesinato entre campeones: fila con los dos y cadena de multikill.
    if (victimaCampeon && killer && killerId !== victimId) {
      registrarAsesinato(killerId, victimId, at, 'DeathEvents');
      continue;
    }

    // 2) Ejecución: un campeón muere a manos de una torre o de un monstruo.
    if (victimaCampeon && killerId !== null) {
      const ejecutor = ejecutorDe(killerId);
      if (!ejecutor) {
        // No se sabe quién lo mató: la fila sale solo con el campeón muerto,
        // para que la muerte no se pierda, y se guarda el evento crudo.
        if (esRepetida(`desconocido|${killerId}|${victimId}`, at)) continue;
        killTracking.secuencia += 1;
        anotar({
          id: `${String(gameId ?? 'partida')}:${killTracking.secuencia}`,
          gameTime: at,
          killer: null,
          victim: { tipo: 'campeon', ...resumenDeCampeon(victimaCampeon) }
        });
        guardarAsesinatoCrudo({
          cuando: new Date().toISOString(),
          motivo: 'matador no reconocido',
          gameId,
          gameTime: at,
          evento: event
        });
        console.log('[asesinato] ' + victimaCampeon.player + ' murio y no se reconoce al matador: ' + JSON.stringify(event));
        continue;
      }
      if (esRepetida(`ejecucion|${killerId}|${victimId}`, at)) continue;
      killTracking.secuencia += 1;
      anotar({
        id: `${String(gameId ?? 'partida')}:${killTracking.secuencia}`,
        gameTime: at,
        killer: ejecutor,
        victim: { tipo: 'campeon', ...resumenDeCampeon(victimaCampeon) }
      });
      console.log(`[asesinato] ${ejecutor.nombre || ejecutor.tipo} -> ${victimaCampeon.player} (ejecucion)`);
      continue;
    }

    // 3) Campeón muerto sin matador en el evento (ejecutado sin dueño):
    //    también sale, solo con el campeón, y se guarda el evento crudo.
    if (victimaCampeon) {
      if (esRepetida(`sin-matador|${victimId}`, at)) continue;
      killTracking.secuencia += 1;
      anotar({
        id: `${String(gameId ?? 'partida')}:${killTracking.secuencia}`,
        gameTime: at,
        killer: null,
        victim: { tipo: 'campeon', ...resumenDeCampeon(victimaCampeon) }
      });
      guardarAsesinatoCrudo({
        cuando: new Date().toISOString(),
        motivo: 'muerte sin matador',
        gameId,
        gameTime: at,
        evento: event
      });
      console.log('[asesinato] ' + victimaCampeon.player + ' murio sin matador en el evento: ' + JSON.stringify(event));
      continue;
    }

    // 4) Monstruo muerto a manos de un campeón: fila con el bicho y su nombre.
    if (tipoObjetivo && killer) {
      if (esRepetida(`objetivo|${killerId}|${victimId}`, at)) continue;
      killTracking.secuencia += 1;
      anotar({
        id: `${String(gameId ?? 'partida')}:${killTracking.secuencia}`,
        gameTime: at,
        killer: resumenDeCampeon(killer),
        victim: {
          tipo: 'monstruo',
          kind: tipoObjetivo,
          nombre: NOMBRES_DE_OBJETIVO[tipoObjetivo] || null,
          dragonType: objectiveTracking.dragonTypes.get(victimId) || null
        }
      });
    }
  }

  // Además de DeathEvents, se miran las listas del primer asesinato y de la
  // muerte de campeón por si ese asesinato no viene en DeathEvents. Si viene
  // en las dos, la comprobación de repetidos deja una sola fila.
  for (const lista of LISTAS_DE_MUERTE_EXTRA) {
    for (const event of game.GameEvents?.[lista] || []) {
      const { killer, victim, at } = idsDeMuerte(event);
      const cuando = at ?? gameTime;
      if (registrarAsesinato(killer, victim, cuando, lista)) continue;
    }
  }

  return {
    asesinatos: killTracking.asesinatos,
    // Lo que el HUD necesita para el cartel central: el nivel de la cadena y
    // quién la lleva. El HUD solo pinta a partir de triple.
    cadena: killTracking.cadena
  };
}

function buildIngameState(game, meta) {
  const gameTime = finiteNumber(game.GameTime);
  const gameId = game.GameId ?? null;
  const players = (Array.isArray(game.Heroes) ? game.Heroes : [])
    .map(hero => compactPlayer(hero, gameTime, gameId))
    .map(player => ({ ...player, skin: skinForPlayer(player) }));
  const turrets = (Array.isArray(game.Turrets) ? game.Turrets : []).map(compactTurret);
  const inhibitors = (Array.isArray(game.BarracksDampeners) ? game.BarracksDampeners : []).map(compactInhibitor);
  const nexus = (Array.isArray(game.Hqs) ? game.Hqs : []).map(compactNexus);
  const objectiveScores = updateObjectiveScores(game);
  // Se resuelve después de tener a los jugadores: el buff pertenece al equipo
  // que mató el objetivo, así que se valida por equipo y luego por campeón.
  const buffsDeObjetivo = resolveObjectiveBuffs(players, gameTime);
  const killFeed = updateKillFeed(game, players, turrets);

  const teams = [1, 2].map((team, index) => {
    const members = players.filter(player => player.team === team);
    const teamTurrets = turrets.filter(turret => turret.team === team && turret.countsTowardTowers);
    const outerTurrets = teamTurrets.filter(turret => turret.tier === 'outer');
    const teamStats = Array.isArray(game.TeamStats) ? game.TeamStats[index] : null;
    return {
      team,
      side: sideForTeam(team),
      kills: sumBy(members, player => player.kda.kills),
      deaths: sumBy(members, player => player.kda.deaths),
      assists: sumBy(members, player => player.kda.assists),
      totalGold: sumBy(members, player => player.gold.total),
      currentGold: sumBy(members, player => player.gold.current),
      totalCs: sumBy(members, player => player.cs.total),
      // Se conserva el orden TeamStats[0]=Order y [1]=Chaos observado en Farsight.
      towersLost: teamStats?.TowersLost ?? null,
      towersRemaining: teamTurrets.filter(turret => turret.alive === true).length,
      outerTurretPlatesRemaining: sumBy(outerTurrets, turret => turret.plates),
      objectives: objectiveScores[team]
    };
  });

  return {
    schemaVersion: 1,
    meta: {
      sequence: meta.sequence,
      receivedAt: meta.receivedAt,
      rawBytes: meta.rawBytes,
      gameId: game.GameId ?? null,
      gameTime,
      playbackSpeed: game.PlaybackSpeed ?? null,
      utcTime: game.UtcTime ?? null
    },
    teams,
    players,
    objectives: {
      ...compactObjectives(game, gameTime),
      // Tiempo restante del buff de barón o del dragón ancestral por equipo.
      buffs: buffsDeObjetivo
    },
    notices: {
      grubs: objectiveTracking.grubNotice,
      dragon: objectiveTracking.dragonNotice,
      baron: objectiveTracking.baronNotice,
      herald: objectiveTracking.heraldNotice
    },
    structures: { turrets, inhibitors, nexus },
    wards: compactWards(game),
    killFeed,
    eventCounts: eventCounts(game.GameEvents)
  };
}

function httpRequestJson(url, method = 'GET', payload = null) {
  return new Promise((resolve, reject) => {
    const body = payload === null ? null : JSON.stringify(payload);
    const request = http.request(url, {
      method,
      headers: body ? {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(body)
      } : {}
    }, response => {
      let text = '';
      response.setEncoding('utf8');
      response.on('data', chunk => {
        text += chunk;
        if (text.length > 2_000_000) request.destroy(new Error('Respuesta demasiado grande'));
      });
      response.on('end', () => {
        let data = null;
        try { data = text ? JSON.parse(text) : null; }
        catch { return reject(new Error(`JSON inválido de SyB3D (HTTP ${response.statusCode})`)); }
        if (response.statusCode < 200 || response.statusCode >= 300) {
          return reject(new Error(data?.error || `SyB3D respondió HTTP ${response.statusCode}`));
        }
        resolve(data);
      });
    });
    request.setTimeout(2000, () => request.destroy(new Error('Tiempo de espera agotado')));
    request.on('error', reject);
    if (body) request.write(body);
    request.end();
  });
}

function absoluteDraftAsset(value) {
  if (typeof value !== 'string' || !value.trim()) return '';
  try { return new URL(value.trim(), `${DRAFT_ORIGIN}/`).href; }
  catch { return ''; }
}

function normalizeDraftInfo(info) {
  if (!info || typeof info !== 'object' || Array.isArray(info)) return null;
  return {
    ...info,
    blueLogo: absoluteDraftAsset(info.blueLogo),
    redLogo: absoluteDraftAsset(info.redLogo)
  };
}

function broadcastLatestState() {
  if (!latestState) return;
  latestState.fightMode = modoPelea;
  latestState.mapOpen = mapaAbierto;
  latestState.cenital = vistaCenital?.estado().arriba === true;
  latestState.cinematic = cinematica.estado();
  const message = JSON.stringify({ type: 'ingame-state', data: latestState });
  lastCompactBytes = Buffer.byteLength(message);
  for (const client of wss.clients) {
    if (client.readyState === 1) client.send(message);
  }
}

function applyDraftState(data, broadcastWaiting = true) {
  const info = normalizeDraftInfo(data?.info);
  const score = data?.score && typeof data.score === 'object' ? data.score : null;
  const sideTeams = data?.sideTeams && typeof data.sideTeams === 'object' ? data.sideTeams : null;
  const revision = Number.isInteger(data?.revision) ? data.revision : draftSync.revision;
  const wasConnected = draftSync.connected;
  draftSync.connected = true;
  draftSync.info = info;
  draftSync.score = score;
  draftSync.sideTeams = sideTeams;
  draftSync.revision = revision;
  draftSync.lastSync = new Date().toISOString();
  draftSync.lastError = null;
  if (!wasConnected) console.log(`SyB3D sincronizado desde ${DRAFT_ORIGIN}`);

  const signature = JSON.stringify({ info, score, sideTeams, revision });
  if (signature === seriesSignature) return;
  seriesSignature = signature;
  if (latestState) {
    latestState.info = info;
    latestState.score = score;
    latestState.sideTeams = sideTeams;
    broadcastLatestState();
  } else if (broadcastWaiting) {
    const message = JSON.stringify({ type: 'ingame-clear', data: currentSeriesConfig() });
    for (const client of wss.clients) {
      if (client.readyState === 1) client.send(message);
    }
  }
}

async function syncDraftState() {
  if (draftPollInFlight) return;
  draftPollInFlight = true;
  try {
    applyDraftState(await httpRequestJson(`${DRAFT_ORIGIN}/series-state`));
  } catch (error) {
    const shouldLog = draftSync.connected || draftSync.lastError !== error.message;
    draftSync.connected = false;
    draftSync.lastError = error.message;
    if (shouldLog) console.log(`SyB3D no disponible; se conserva la última configuración (${error.message})`);
  } finally {
    draftPollInFlight = false;
  }
}

function detectGameWinner(game) {
  const gameId = game?.GameId;
  const gameTime = finiteNumber(game?.GameTime);
  if (gameId === null || gameId === undefined || gameTime === null || gameTime < 60) return null;
  const deathIds = new Set((game.GameEvents?.DeathEvents || [])
    .map(event => finiteNumber(event?.VictimNetworkId))
    .filter(id => id !== null));

  for (const nexus of Array.isArray(game.Hqs) ? game.Hqs : []) {
    const team = finiteNumber(nexus?.Info?.Team);
    if (team !== 1 && team !== 2) continue;
    const health = finiteNumber(nexus?.Health);
    const id = finiteNumber(nexus?.Info?.NetworkId);
    const destroyed = (health !== null && health <= 0) || (id !== null && deathIds.has(id));
    if (destroyed) {
      return {
        gameId: String(gameId),
        winner: team === 1 ? 'red' : 'blue',
        losingTeam: team,
        gameTime
      };
    }
  }
  return null;
}

async function maybeReportGameWinner(game) {
  const result = detectGameWinner(game);
  if (!result || reportedWinners.has(result.gameId) || winnerReportsInFlight.has(result.gameId)) return;
  winnerReportsInFlight.add(result.gameId);
  // El postpartida también depende del nexo: en personalizadas observadas LCU
  // puede permanecer en None y nunca generar una fase EndOfGame.
  control.emit('ingame-game-ended', result);
  try {
    const response = await httpRequestJson(
      `${DRAFT_ORIGIN}/series/game-winner`,
      'POST',
      { ...result, revision: draftSync.revision }
    );
    if (response?.ok) {
      reportedWinners.add(result.gameId);
      console.log(
        `Victoria ${result.winner} reportada | juego=${result.gameId} | ` +
        `${response.stale ? 'partida anterior descartada' : response.duplicate ? 'ya estaba registrada' : response.pending ? 'pendiente hasta Siguiente juego' : 'registrada'}`
      );
    }
  } catch (error) {
    if (!draftSync.lastError || draftSync.connected) {
      console.log(`No se pudo reportar la victoria; se reintentará (${error.message})`);
    }
  } finally {
    winnerReportsInFlight.delete(result.gameId);
  }
}

function currentSeriesConfig(reason = 'waiting') {
  return {
    reason,
    info: draftSync.info,
    score: draftSync.score,
    sideTeams: draftSync.sideTeams,
    revision: draftSync.revision
  };
}

function clearIngame(config) {
  const previousGameId = latest?.GameId ?? latestState?.meta?.gameId;
  if (previousGameId !== null && previousGameId !== undefined) {
    ignoredGameIds.add(String(previousGameId));
    // Evita crecimiento indefinido durante muchas series en el mismo proceso.
    if (ignoredGameIds.size > 20) ignoredGameIds.delete(ignoredGameIds.values().next().value);
  }

  latest = null;
  latestState = null;
  activeSource = 'none';
  liveService.reset();
  visionService.reset();
  liveEndNotified.clear();
  sequence = 0;
  lastReceivedAt = null;
  lastBytes = 0;
  lastCompactBytes = 0;
  diskDirty = false;
  rememberedChampions.clear();
  rememberedChampionsGame = null;
  resetObjectiveTracking(null);
  ganadorUnoContraUno.reiniciar();
  applyDraftState(config, false);

  const message = JSON.stringify({ type: 'ingame-clear', data: currentSeriesConfig(config?.reason) });
  lastCompactBytes = Buffer.byteLength(message);
  for (const client of wss.clients) {
    if (client.readyState === 1) client.send(message);
  }
  console.log(`Ingame limpio (${config?.reason || 'control de serie'}); se ignorará la partida anterior`);
}

control.on('series-control', clearIngame);

const REPLAY_RENDER_PATH = '/replay/render';
function parseReplayBody(text) {
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

function replayRenderRequest(method, properties) {
  if (typeof replayRequest === 'function') return replayRequest(method, properties);
  return new Promise((resolve, reject) => {
    const body = properties ? JSON.stringify(properties) : null;
    const request = https.request({
      hostname: '127.0.0.1',
      port: 2999,
      path: REPLAY_RENDER_PATH,
      method,
      // El endpoint local de replay usa un certificado propio del juego.
      // Esta excepción queda limitada exclusivamente a 127.0.0.1:2999.
      rejectUnauthorized: false,
      headers: body ? {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(body)
      } : {}
    }, response => {
      const chunks = [];
      let size = 0;
      response.on('data', chunk => {
        size += chunk.length;
        if (size > 2 * 1024 * 1024) {
          request.destroy(new Error('Respuesta de replay demasiado grande'));
          return;
        }
        chunks.push(chunk);
      });
      response.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve({
          statusCode: response.statusCode || 0,
          body: parseReplayBody(text)
        });
      });
    });
    request.setTimeout(2500, () => {
      request.destroy(new Error('El endpoint de replay no respondió a tiempo'));
    });
    request.on('error', reject);
    if (body) request.write(body);
    request.end();
  });
}

function replayError(message, result) {
  const error = new Error(message);
  error.gameStatus = result?.statusCode ?? null;
  error.gameResponse = result?.body ?? null;
  return error;
}

async function getReplayRenderStatus() {
  const result = await replayRenderRequest('GET');
  if (result.statusCode < 200 || result.statusCode >= 300) {
    throw replayError(`El juego respondió HTTP ${result.statusCode} al consultar replay`, result);
  }
  return result;
}

const LEGACY_HUD_PRESERVE = new Set(['interfaceMinimap', 'interfaceTarget']);
const LIVE_OCR_HUD_PRESERVE = new Set(
  INTERFACE_PROPERTIES.filter(property => property !== 'interfaceNeutralTimers')
);

async function writeNativeHudProperties(properties) {
  let lastResult = null;
  // GameLib también reintenta 404/405 mientras el endpoint se hace escribible.
  for (let attempt = 1; attempt <= 9; attempt += 1) {
    lastResult = await replayRenderRequest('POST', properties);
    if (lastResult.statusCode >= 200 && lastResult.statusCode < 300) {
      return { properties, game: lastResult };
    }
    const retryable = lastResult.statusCode === 404 || lastResult.statusCode === 405;
    if (!retryable || attempt === 9) {
      throw replayError(`El juego rechazó el cambio de HUD con HTTP ${lastResult.statusCode}`, lastResult);
    }
    await new Promise(resolve => setTimeout(resolve, 250));
  }
  throw replayError('No se pudo cambiar la visibilidad del HUD', lastResult);
}

async function setInterfaceVisibility(visible, mode = 'legacy') {
  const properties = nativeHudProperties(visible ? 'visible' : mode);
  return writeNativeHudProperties(properties);
}

let autoHideInFlight = false;
let autoHideGameId = null;
let autoHideRetryAt = 0;
let autoHideLastError = '';
let autoHideMode = 'legacy';
let cinematicHudProfile = null;
let cinematicHudGameId = null;
let cinematicHudGeneration = 0;
let cinematicHudQueue = Promise.resolve();

async function writeCinematicHud(profile, generation, gameId) {
  if (process.env.SYB_AUTO_HIDE === '0') return;
  // Una escritura ordinaria que ya empezó termina antes de la transición.
  while (autoHideInFlight) await new Promise(resolve => setTimeout(resolve, 40));
  for (let attempt = 1; attempt <= 6; attempt += 1) {
    if (generation !== cinematicHudGeneration) return;
    try {
      // Solo al terminar la cinemática: primero se reactiva el interruptor
      // general y después se aplica el HUD post-cinematic ya definido.
      if (profile === 'post-cinematic') {
        await writeNativeHudProperties({ interfaceAll: true });
      }
      await writeNativeHudProperties(nativeHudProperties(profile));
      if (generation !== cinematicHudGeneration) return;
      autoHideMode = profile;
      autoHideLastError = '';
      autoHideGameId = `${profile}:${gameId}`;
      console.log(profile === 'cinematic'
        ? 'HUD de cinemática: solo minimapa nativo'
        : 'HUD posterior a cinemática: todo restaurado excepto la línea de tiempo');
      if (profile !== 'cinematic' && teamfightHudVisible) void applyTeamfightHud(true);
      return;
    } catch (error) {
      autoHideLastError = error.message;
      if (attempt < 6) await new Promise(resolve => setTimeout(resolve, 400));
    }
  }
  console.log(`No se pudo aplicar el perfil ${profile}; se agotaron los reintentos (${autoHideLastError})`);
}

function applyCinematicHud(active, gameId) {
  const identity = String(gameId ?? 'partida-actual');
  cinematicHudProfile = active ? 'cinematic' : 'post-cinematic';
  cinematicHudGameId = identity;
  const profile = cinematicHudProfile;
  const generation = ++cinematicHudGeneration;
  cinematicHudQueue = cinematicHudQueue
    .then(() => writeCinematicHud(profile, generation, identity))
    .catch(error => { autoHideLastError = error.message; });
  return cinematicHudQueue;
}

let teamfightHudGeneration = 0;
let teamfightHudVisible = false;
function applyTeamfightHud(visible) {
  if (process.env.SYB_AUTO_HIDE === '0') return Promise.resolve(false);
  teamfightHudVisible = visible === true;
  const generation = ++teamfightHudGeneration;
  const profile = teamfightHudVisible ? 'teamfight' : 'live-ocr';
  // Comparte la cola de cinemática: dos perfiles nunca escriben Replay a la vez.
  cinematicHudQueue = cinematicHudQueue.then(async () => {
    while (autoHideInFlight) await new Promise(resolve => setTimeout(resolve, 40));
    if (generation !== teamfightHudGeneration || cinematicHudProfile === 'cinematic') return false;
    try {
      await writeNativeHudProperties(nativeHudProperties(profile));
      if (generation !== teamfightHudGeneration) return false;
      autoHideMode = profile;
      autoHideLastError = '';
      return true;
    } catch (error) {
      autoHideLastError = error.message;
      console.log(`[pelea] No se pudo ${profile === 'teamfight' ? 'ocultar' : 'restaurar'} el TAB nativo: ${error.message}`);
      return false;
    }
  }).catch(error => { autoHideLastError = error.message; return false; });
  return cinematicHudQueue;
}

async function autoHideNativeHud(game, mode = 'legacy') {
  if (process.env.SYB_AUTO_HIDE === '0') return;
  const identity = String(game?.GameId ?? 'partida-actual');
  if (cinematicHudGameId !== null && cinematicHudGameId !== identity) {
    cinematicHudGameId = null;
    cinematicHudProfile = null;
    cinematicHudGeneration += 1;
  }
  // Tras la cinemática manda explícitamente «todo salvo timeline»; no se
  // vuelve a aplicar el perfil ordinario en el siguiente fotograma.
  if (cinematicHudProfile && cinematicHudGameId === identity) return;
  // Una escritura live-ocr tardía no puede reabrir el TAB durante la pelea.
  if (teamfightHudVisible) return;
  const key = `${mode}:${identity}`;
  if (autoHideGameId === key || autoHideInFlight || Date.now() < autoHideRetryAt) return;
  autoHideInFlight = true;
  try {
    await setInterfaceVisibility(false, mode);
    autoHideGameId = key;
    autoHideMode = mode;
    autoHideLastError = '';
    console.log(`HUD nativo configurado (${mode}) | juego=${identity} | temporizadores neutrales ocultos`);
  } catch (error) {
    autoHideRetryAt = Date.now() + 2000;
    if (autoHideLastError !== error.message) {
      console.log(`HUD automático pendiente; se reintentará (${error.message})`);
    }
    autoHideLastError = error.message;
  } finally {
    autoHideInFlight = false;
  }
}

function inventory(value, currentPath = '$', depth = 0, output = []) {
  if (depth > 14) return output;
  if (Array.isArray(value)) {
    output.push({ path: currentPath, type: 'array', length: value.length });
    if (value.length) inventory(value[0], `${currentPath}[0]`, depth + 1, output);
  } else if (value && typeof value === 'object') {
    output.push({ path: currentPath, type: 'object' });
    for (const [key, item] of Object.entries(value)) {
      inventory(item, `${currentPath}.${key}`, depth + 1, output);
    }
  } else {
    output.push({ path: currentPath, type: value === null ? 'null' : typeof value, value });
  }
  return output;
}

function saveFirstSample(raw) {
  if (sampleSaved) return;
  sampleSaved = true;
  const rawText = JSON.stringify(raw, null, 2);
  const schemaText = JSON.stringify(inventory(raw), null, 2);
  fs.writeFile(SAMPLE_PATH, rawText, error => {
    if (error) console.error('No se pudo guardar la muestra:', error.message);
    else console.log(`Muestra inicial guardada en ${SAMPLE_PATH}`);
  });
  fs.writeFile(SCHEMA_PATH, schemaText, error => {
    if (error) console.error('No se pudo guardar el inventario:', error.message);
    else console.log(`Inventario de campos guardado en ${SCHEMA_PATH}`);
  });
}

const diskTimer = setInterval(async () => {
  if (!diskDirty || diskWriting || latest === null) return;
  diskWriting = true;
  diskDirty = false;
  const tempPath = `${LATEST_PATH}.tmp`;
  try {
    await fs.promises.writeFile(tempPath, JSON.stringify(latest));
    await fs.promises.rename(tempPath, LATEST_PATH);
  } catch (error) {
    console.error('No se pudo actualizar latest-gameinfo.json:', error.message);
  } finally {
    diskWriting = false;
  }
}, 1000);
diskTimer.unref();

app.use(express.json({ limit: '8mb' }));
// Deja rastro en la ventana negra de cuándo el HUD pide sus archivos: sirve
// para saber si la escena está corriendo la versión nueva o una vieja.
app.use('/overlay', (req, res, next) => {
  if (/^\/src\/[^/]+\.(js|css)$/.test(req.path)) console.log('[hud] ' + req.originalUrl);
  next();
});
app.use('/overlay', express.static(OVERLAY_DIR));

// Cámaras de los jugadores: los 10 enlaces de VDO.Ninja (5 por equipo), uno por
// línea. Van después de express.json() para que /camaras/regenerar pueda leer
// el cuerpo, y no dependen del sensor: funcionan desde que abre el servidor.
/* La vista desde arriba: si esta el archivo vista-cenital.js se usa; si no,
   el boton del mapa funciona igual que siempre. */
let vistaCenital = null;
try {
  vistaCenital = require('./vista-cenital');
  /* Sin esto el HUD no puede leer la camara y vuelve al mapa dibujado. */
  vistaCenital.montar(app, { log: (...args) => console.log(...args) });
  console.log('[mapa] camara automatica disponible (/camara/leer, /camara/arriba, ...)');
} catch (error) {
  vistaCenital = null;
  console.log(`[mapa] sin camara automatica (${error.message}); el mapa funciona igual`);
}

const camaras = crearCamaras({ app, log: (...args) => console.log(...args) });
camaras.registrarRutas();

// Repeticiones en el directo: un boton por duracion (10, 30, 60, 90 s) que
// guarda el bufer de OBS, recorta con el cursor y monta la escena. Tambien
// despues de express.json(): /replay/config recibe un cuerpo.
const replay = crearReplay({ app, log: (...args) => console.log(...args) });
replay.registrarRutas();

// ============================================================================
// ADAPTADOR LIVE CLIENT + VISIÓN
// Publica el mismo latestState que entiende el overlay, sin fabricar un
// GameInfo ni un GameId. Si el sensor legacy vuelve a enviar datos recientes,
// tiene prioridad y este adaptador queda en segundo plano.
// ============================================================================
const LIVE_DATA_DIR = path.join(DATA_DIR, 'live');
fs.mkdirSync(LIVE_DATA_DIR, { recursive: true });
let latestLiveRaw = null;
let liveStatus = {};
let liveRawWriting = false;
let liveRawLastWrite = 0;
const liveEndNotified = new Set();

async function persistLiveRaw(payload) {
  if (liveRawWriting || Date.now() - liveRawLastWrite < 1500) return;
  liveRawWriting = true;
  liveRawLastWrite = Date.now();
  try {
    const writes = [
      ['allgamedata.json', payload.allGameData],
      ['eventdata.json', payload.eventData],
      ['vision.json', payload.vision]
    ].filter(([, value]) => value !== null && value !== undefined).map(async ([name, value]) => {
      const target = path.join(LIVE_DATA_DIR, name);
      const temporary = `${target}.tmp`;
      await fs.promises.writeFile(temporary, JSON.stringify(value));
      await fs.promises.rename(temporary, target);
    });
    await Promise.all(writes);
  } catch (error) {
    console.log(`[live] no se pudieron guardar las muestras (${error.message})`);
  } finally {
    liveRawWriting = false;
  }
}

function publishLiveState(state) {
  const sensorReciente = activeSource === 'sensor' && lastReceivedAt
    && Date.now() - Date.parse(lastReceivedAt) < 2500;
  if (sensorReciente) return;

  const nextSequence = sequence + 1;
  state.meta.sequence = nextSequence;
  state.info = draftSync.info;
  state.score = draftSync.score;
  state.sideTeams = draftSync.sideTeams;
  state.fightMode = modoPelea;
  state.mapOpen = mapaAbierto;
  state.cenital = vistaCenital?.estado().arriba === true;

  latestState = state;
  activeSource = 'live-client';
  sequence = nextSequence;
  lastReceivedAt = state.meta.receivedAt;
  lastBytes = state.meta.rawBytes;
  recordGoldSeries(state);
  cinematica.actualizar({
    GameId: state.meta.observationId,
    GameTime: state.meta.gameTime,
    MapNumber: state.meta.mapNumber,
    Heroes: state.players.map(player => ({
      Info: { Team: player.team, Position: player.position }
    })),
    Turrets: state.structures.turrets
  }, state.info);

  latestState.cinematic = cinematica.estado();
  const message = JSON.stringify({ type: 'ingame-state', data: latestState });
  lastCompactBytes = Buffer.byteLength(message);
  for (const client of wss.clients) {
    if (client.readyState === 1) client.send(message);
  }
  void autoHideNativeHud({ GameId: state.meta.observationId, GameTime: state.meta.gameTime }, 'live-ocr');
  control.emit('ingame-live-state', state);

  const endId = state.meta.endEvent?.id;
  const endKey = endId ? `${state.meta.observationId}:${endId}` : null;
  if (state.meta.ended && endKey && !liveEndNotified.has(endKey)) {
    liveEndNotified.add(endKey);
    if (liveEndNotified.size > 20) liveEndNotified.delete(liveEndNotified.values().next().value);
    control.emit('ingame-game-ended', {
      gameId: state.meta.gameId || null,
      observationId: state.meta.observationId,
      endKey,
      gameTime: state.meta.endEvent?.gameTime ?? state.meta.gameTime,
      event: state.meta.endEvent,
      source: 'live-client'
    });
  }
  if (sequence === 1 || sequence % 20 === 0) {
    console.log(`[live] estado #${sequence} | jugadores=${state.players.length} | clientes WS=${wss.clients.size}`);
  }
}

const liveService = new LiveClientService({
  getMode: () => draftSync.info?.modo || null,
  getJson: typeof liveGetJson === 'function' ? liveGetJson : getLiveClientJson,
  intervalMs: Math.max(250, Number(process.env.SYB_LIVE_POLL_MS) || 500),
  log: message => console.log(message),
  onStatus: status => { liveStatus = status; },
  onRaw: payload => {
    latestLiveRaw = payload;
    void persistLiveRaw(payload);
  },
  onState: publishLiveState
});
liveStatus = liveService.status();
const visionService = injectedVisionService || new WindowsVisionService({
  dataDir: LIVE_DATA_DIR,
  intervalMs: Math.max(500, Number(process.env.SYB_VISION_POLL_MS) || 1000),
  log: message => console.log(message),
  spellRoster: () => liveService.spellRoster(),
  getMode: () => draftSync.info?.modo || null,
  onVision: vision => liveService.setVision(vision)
});

app.get('/live/status', (req, res) => {
  const state = liveService.lastState;
  res.json({
    ...liveStatus,
    activeSource,
    hudMode: autoHideMode,
    visionCapture: visionService.status(),
    eventCounts: state?.eventCounts || {},
    lastObjective: state?.provenance?.lastObjective || null,
    eventWarnings: state?.provenance?.eventWarnings || [],
    visionWarnings: state?.provenance?.visionWarnings || []
  });
});
app.get('/live/raw', (req, res) => {
  if (!latestLiveRaw?.allGameData) return res.status(404).json({ error: 'Todavía no llega allgamedata' });
  res.json(latestLiveRaw.allGameData);
});
app.get('/live/events', (req, res) => {
  if (!latestLiveRaw?.eventData) return res.status(404).json({ error: 'Todavía no llega eventdata' });
  res.json(latestLiveRaw.eventData);
});
app.get('/live/vision', (req, res) => {
  res.json(latestLiveRaw?.vision || null);
});
app.post('/live/vision', async (req, res) => {
  if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)) {
    return res.status(400).json({ error: 'Se esperaba una interpretación visual JSON' });
  }
  try {
    const state = await liveService.setVision(req.body);
    res.status(state ? 200 : 202).json({ ok: true, publicado: Boolean(state), gameTime: state?.meta?.gameTime ?? null });
  } catch (error) {
    res.status(400).json({ ok: false, error: error.message });
  }
});

app.post('/sensor', (req, res) => {
  if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)) {
    return res.status(400).json({ error: 'Se esperaba un objeto GameInfo JSON' });
  }

  const normalized = normalizeNonFinite(req.body);
  const incomingGameId = normalized.GameId;
  if (incomingGameId !== null && incomingGameId !== undefined && ignoredGameIds.has(String(incomingGameId))) {
    return res.sendStatus(204);
  }

  ultimoGameInfoCrudo = normalized;
  saveFirstSample(normalized);
  const nextSequence = sequence + 1;
  const receivedAt = new Date().toISOString();
  const rawBytes = Number(req.get('content-length')) || 0;

  let adapted;
  try {
    adapted = buildIngameState(normalized, {
      sequence: nextSequence,
      receivedAt,
      rawBytes
    });
  } catch (error) {
    console.error('No se pudo adaptar GameInfo:', error);
    return res.status(500).json({ error: 'No se pudo adaptar GameInfo' });
  }

  adapted.info = draftSync.info;
  adapted.score = draftSync.score;
  adapted.sideTeams = draftSync.sideTeams;
  adapted.fightMode = modoPelea;
  adapted.mapOpen = mapaAbierto;
  adapted.cenital = vistaCenital?.estado().arriba === true;

  latest = normalized;
  activeSource = 'sensor';
  cinematica.actualizar(normalized, draftSync.info);
  adapted.cinematic = cinematica.estado();
  latestState = adapted;
  recordGoldSeries(adapted);
  sequence = nextSequence;
  lastReceivedAt = receivedAt;
  lastBytes = rawBytes;
  latestState.cinematic = cinematica.estado();
  const message = JSON.stringify({ type: 'ingame-state', data: latestState });
  lastCompactBytes = Buffer.byteLength(message);
  diskDirty = true;

  for (const client of wss.clients) {
    if (client.readyState === 1) client.send(message);
  }
  void maybeReportGameWinner(normalized);
  void ganadorUnoContraUno.reportar(adapted, normalized);
  void autoHideNativeHud(normalized);

  if (sequence === 1 || sequence % 20 === 0) {
    console.log(
      `GameInfo #${sequence}: ${lastBytes} bytes crudos → ${lastCompactBytes} bytes WS | ` +
      `clientes WS: ${wss.clients.size}`
    );
  }
  res.sendStatus(204);
});

// Diagnóstico de asesinatos: lo que el HUD tiene en la banda, la cadena y las
// muestras crudas de los eventos del juego. Se abre desde el navegador en
// http://localhost:3000/asesinatos
app.get('/asesinatos', (req, res) => {
  res.json({
    gameId: killTracking.gameId,
    asesinatos: killTracking.asesinatos,
    cadena: killTracking.cadena,
    eventosCrudos,
    asesinatosCrudos
  });
});

// ===========================================================================
// ABRIR EL SENSOR DESDE EL PANEL
// Si SyBSensor se cierra sin querer, desde el panel se vuelve a abrir con el
// mismo arranque de siempre (abrir-sensor.bat). El proceso se vigila con
// tasklist: "dotnet run" lanza el ejecutable compilado como proceso hijo, asi
// que SyBSensor.exe aparece igual en los dos casos.
// ===========================================================================
const RAIZ_PROYECTO = path.join(__dirname, '..');
const ABRIR_SENSOR_BAT = path.join(RAIZ_PROYECTO, 'abrir-sensor.bat');

// Ultimo dato conocido. /status responde al instante con esto en vez de
// esperar a tasklist: el lanzador de Windows consulta /status con 900 ms.
let procesoVivo = false;

function comprobarProcesoVivo() {
  execFile('tasklist', ['/FI', 'IMAGENAME eq SyBSensor.exe', '/NH'],
    { windowsHide: true, timeout: 4000 },
    (error, salida) => {
      procesoVivo = !error && /SyBSensor\.exe/i.test(salida || '');
    });
}

app.post('/sensor/abrir', (req, res) => {
  // Se mira ahora mismo, no el dato guardado: si acaba de cerrarse, el panel
  // tiene que poder reabrirlo en el acto.
  execFile('tasklist', ['/FI', 'IMAGENAME eq SyBSensor.exe', '/NH'],
    { windowsHide: true, timeout: 4000 },
    (error, salida) => {
      procesoVivo = !error && /SyBSensor\.exe/i.test(salida || '');

      if (procesoVivo) {
        return res.json({ ok: true, yaEstaba: true, mensaje: 'El sensor ya estaba abierto.' });
      }
      if (!fs.existsSync(ABRIR_SENSOR_BAT)) {
        return res.status(404).json({
          ok: false,
          error: 'No encuentro abrir-sensor.bat en la carpeta del proyecto.'
        });
      }
      try {
        const hijo = execFile('cmd.exe', ['/c', ABRIR_SENSOR_BAT],
          { cwd: RAIZ_PROYECTO, windowsHide: true });
        hijo.on('error', () => {});
      } catch (fallo) {
        return res.status(500).json({ ok: false, error: fallo.message });
      }
      console.log('Sensor: se pidio abrirlo desde el panel');
      res.json({ ok: true, lanzado: true, mensaje: 'Sensor lanzado. Tarda unos segundos en arrancar.' });
    });
});

app.get('/status', (req, res) => {
  const staleMs = lastReceivedAt ? Date.now() - Date.parse(lastReceivedAt) : null;
  res.json({
    receiving: staleMs !== null && staleMs < 2000,
    activeSource,
    live: liveStatus,
    sequence,
    sensorProceso: procesoVivo,
    lastReceivedAt,
    lastBytes,
    lastCompactBytes,
    webSocketClients: wss.clients.size,
    latestAvailable: latest !== null,
    compactAvailable: latestState !== null,
    draft: {
      url: DRAFT_ORIGIN,
      connected: draftSync.connected,
      lastSync: draftSync.lastSync,
      error: draftSync.lastError
    },
    winnersReported: reportedWinners.size,
    modoPelea,
    tiraVisible,
    mapaAbierto,
    unoContraUno: ganadorUnoContraUno.estadoActual(),
    hudAutoHide: {
      gameId: autoHideGameId,
      mode: autoHideMode,
      inFlight: autoHideInFlight,
      error: autoHideLastError || null,
      preserve: Object.entries(nativeHudProperties(autoHideMode)).filter(([, visible]) => visible).map(([property]) => property)
    }
  });
});

// ===========================================================================
// R102 · TIRA DE TEAMFIGHT A MANO
// La tira la detecta el overlay por su cuenta (3 contra 3 dentro de un radio
// amplio, con uno de los lados a cuatro). A veces salta sin ser una pelea, así
// que aquí el operador manda: auto (como siempre), off (no sale nunca) u on
// (sale siempre). Se guarda en disco para que aguante un reinicio.
// ===========================================================================
const MODO_PELEA_PATH = path.join(DATA_DIR, 'modo-pelea.json');
const MODOS_PELEA = ['auto', 'off', 'on'];
// El overlay avisa de si la tira está a la vista ahora mismo. Con eso el botón
// de alternar sabe qué hacer sin que el operador tenga que recordar el modo:
// si la está viendo, la quita; si no la está viendo, la pone.
let tiraVisible = false;
let avisoVisible = null;
let modoPelea = (() => {
  try {
    const guardado = JSON.parse(fs.readFileSync(MODO_PELEA_PATH, 'utf8'));
    return MODOS_PELEA.includes(guardado?.modo) ? guardado.modo : 'auto';
  } catch { return 'auto'; }
})();

function guardarModoPelea() {
  try {
    fs.writeFileSync(MODO_PELEA_PATH, JSON.stringify({ modo: modoPelea }, null, 2));
  } catch (error) {
    console.error('No se pudo guardar el modo de pelea:', error.message);
  }
}

function aplicarModoPelea(modo) {
  if (!MODOS_PELEA.includes(modo)) return null;
  modoPelea = modo;
  guardarModoPelea();
  if (latestState) latestState.fightMode = modo;
  const visible = modo === 'on' || (modo === 'auto' && tiraVisible);
  void applyTeamfightHud(visible);
  broadcastLatestState();
  return modo;
}

app.get('/fight', (req, res) => {
  const automatico = modoPelea === 'auto';
  res.json({
    modo: modoPelea,
    modos: MODOS_PELEA,
    automatico,
    tira: automatico ? tiraVisible : modoPelea === 'on',
    visible: tiraVisible
  });
});

// Botón de la tira: abre y cierra. Si el automático está puesto, el primer
// toque lo quita y deja la tira al revés de como se está viendo.
function modoAlternado() {
  if (modoPelea === 'off') return 'on';
  if (modoPelea === 'on') return 'off';
  return tiraVisible ? 'off' : 'on';
}

// Botón del automático: lo quita y lo pone. Al quitarlo, la tira se queda tal
// como está en ese momento (si estaba abierta, se queda abierta; si no, cerrada)
// y el HUD deja de decidir hasta que se vuelva a poner.
function modoAutoAlternado() {
  if (modoPelea !== 'auto') return 'auto';
  return tiraVisible ? 'on' : 'off';
}

app.get('/fight/:modo', (req, res) => {
  const pedido = String(req.params.modo || '').toLowerCase();
  const alternarTira = pedido === 'toggle' || pedido === 'alternar';
  const alternarAuto = pedido === 'auto-toggle' || pedido === 'automatico' || pedido === 'alternar-auto';
  const objetivo = alternarTira
    ? modoAlternado()
    : alternarAuto ? modoAutoAlternado() : pedido;
  const aplicado = aplicarModoPelea(objetivo);
  if (!aplicado) {
    return res.status(400).json({ error: `Modo desconocido: ${pedido}`, modos: MODOS_PELEA });
  }
  const texto = { auto: 'automática (como siempre)', off: 'apagada', on: 'encendida a mano' }[aplicado];
  console.log(`[pelea] Tira de teamfight ${texto}`);
  res.json({ ok: true, modo: aplicado, texto, visible: tiraVisible });
});

// El overlay cuenta si la tira está puesta. Es un aviso corto y sin respuesta.
app.post('/fight/visible', (req, res) => {
  const visible = req.body?.visible === true;
  tiraVisible = visible;
  avisoVisible = new Date().toISOString();
  if (modoPelea === 'auto') void applyTeamfightHud(visible);
  res.json({ ok: true, visible: tiraVisible });
});

// ===========================================================================
// R105 · MAPA GIGANTE
// Interruptor del operador: el mapa de la Grieta crece hasta ocupar la
// pantalla y ensena donde esta cada jugador. Como la tira de teamfight, el
// estado lo lleva el servidor para que el overlay no lo pierda al recargar.
// ===========================================================================
const MAPA_ABIERTO_PATH = path.join(DATA_DIR, 'mapa-abierto.json');
let mapaAbierto = (() => {
  try {
    return JSON.parse(fs.readFileSync(MAPA_ABIERTO_PATH, 'utf8'))?.abierto === true;
  } catch { return false; }
})();

function guardarMapaAbierto() {
  try {
    fs.writeFileSync(MAPA_ABIERTO_PATH, JSON.stringify({ abierto: mapaAbierto }, null, 2));
  } catch (error) {
    console.error('No se pudo guardar el estado del mapa:', error.message);
  }
}

function aplicarMapaAbierto(abierto) {
  mapaAbierto = abierto === true;
  guardarMapaAbierto();
  if (latestState) latestState.mapOpen = mapaAbierto;
  broadcastLatestState();
  return mapaAbierto;
}

app.get('/mapa', (req, res) => {
  res.json({ abierto: mapaAbierto });
});

app.get('/mapa/:accion', async (req, res) => {
  const accion = String(req.params.accion || '').toLowerCase();
  let objetivo;
  if (accion === 'toggle' || accion === 'alternar') objetivo = !mapaAbierto;
  else if (accion === 'on' || accion === 'abrir') objetivo = true;
  else if (accion === 'off' || accion === 'cerrar') objetivo = false;
  else return res.status(400).json({ error: `Acción desconocida: ${accion}`, acciones: ['toggle', 'on', 'off'] });
  const aplicado = aplicarMapaAbierto(objetivo);
  console.log(`[mapa] Mapa gigante ${aplicado ? 'abierto' : 'cerrado'}`);

  /* El boton tambien lleva la camara del juego: arriba al abrir, de vuelta al
     cerrar. Si el juego no obedece, se avisa pero el mapa se abre igual. */
  let camara = 'no instalada';
  if (vistaCenital) {
    try {
      /* El segundo de partida: el juego cuenta los tiempos de la camara desde
         el inicio de la partida, no desde cero. */
      const t = Number(latestState && latestState.meta && latestState.meta.gameTime);
      const segundo = Number.isFinite(t) ? t : undefined;
      if (aplicado) await vistaCenital.subir({ gameTime: segundo });
      else await vistaCenital.bajar({ gameTime: segundo });
      camara = aplicado ? 'arriba' : 'devuelta';
    } catch (error) {
      camara = `no se pudo mover (${error.message})`;
      console.log(`[mapa] camara: ${camara}`);
    }
  }

  res.json({ ok: true, abierto: aplicado, camara });
});

app.get('/gold-series', (req, res) => {
  if (goldSeries.times.length === 0) {
    return res.status(404).json({ error: 'Todavía no hay serie de oro' });
  }
  res.json(goldSeries);
});

app.get('/gameinfo', (req, res) => {
  if (latest === null) return res.status(404).json({ error: 'Todavía no llega GameInfo' });
  res.json(latest);
});

// ============================================================================
// INFORME DE DIAGNÓSTICO EN DISCO
// Mientras hay partida se escribe ingame/data/diag.json cada pocos segundos.
// No hay que capturar nada durante el juego: al terminar, ese archivo dice qué
// skins y qué nombres publicó el cliente, qué mandó el sensor y qué error hubo
// al leer la API del juego. Es lo que hace falta para arreglar un fallo de skin.
// ============================================================================
const DIAG_PATH = path.join(__dirname, 'data', 'diag.json');
let diagDirty = false;
let diagWriting = false;
let diagUltimo = '';
function diagActual() {
  return JSON.stringify({
    actualizado: new Date().toISOString(),
    partida: latestState?.meta?.gameId ?? null,
    apiDelJuego: {
      direccion: 'https://127.0.0.1:2999/liveclientdata/playerlist',
      responde: liveSkinsError === null && liveSkins.size > 0,
      error: liveSkinsError,
      ultimaLectura: liveDiag.at,
      jugadoresRecibidos: liveDiag.cuantos,
      muestraCruda: liveDiag.muestra
    },
    skins: Object.fromEntries(liveSkins),
    nombres: Object.fromEntries([...liveNames].filter(([clave]) => !clave.startsWith('*'))),
    jugadores: (latestState?.players || []).map(player => ({
      team: player.team,
      role: player.role,
      campeon: player.champion,
      skin: player.skin ?? null,
      nombre: player.player ?? null,
      nombreDesde: player.nameFrom ?? null
    }))
  }, null, 2);
}
const diagTimer = setInterval(async () => {
  if (diagWriting || latestState === null) return;
  const texto = diagActual();
  if (texto === diagUltimo) return;
  diagUltimo = texto;
  diagWriting = true;
  const temporal = `${DIAG_PATH}.tmp`;
  try {
    await fs.promises.writeFile(temporal, texto);
    await fs.promises.rename(temporal, DIAG_PATH);
  } catch (error) {
    console.error('No se pudo escribir el informe de diagnóstico:', error.message);
  } finally {
    diagWriting = false;
  }
}, 3000);
diagTimer.unref();

app.get('/ingame', (req, res) => {
  if (latestState === null) return res.status(404).json({ error: 'Todavía no llega GameInfo' });
  res.json(latestState);
});

// Diagnóstico de las fichas: dice qué llegó y de dónde. Se abre en el navegador
// (http://localhost:3000/ingame/diag) mientras hay partida y se ve en una sola
// pantalla si el cliente del juego responde, qué skins publica y qué nombres
// tiene cada jugador.
/* Que campos publica de verdad el sensor. Se abre en el navegador. */
app.get('/ingame/campos', (req, res) => {
  if (!ultimoGameInfoCrudo) {
    res.type('html').send('<!doctype html><meta charset="utf-8"><body style="font:16px system-ui;background:#111;color:#eee;padding:24px">'
      + '<b>Todavia no ha llegado ningun GameInfo.</b><br><br>Entra en una repeticion en modo observer y recarga esta pagina.</body>');
    return;
  }
  const heroes = Array.isArray(ultimoGameInfoCrudo.Heroes) ? ultimoGameInfoCrudo.Heroes : [];
  const hero = heroes[0] || {};
  // Si piden otra version de los datos base, se recargan.
  if (typeof req.query.v === 'string' && req.query.v && req.query.v !== datosBase.version) {
    datosBase.campeones = null;
    datosBase.objetos = null;
    datosBase.intento = 0;
    datosBase.versionForzada = req.query.v;
    void cargarDatosBase();
  }
  const numeros = numerosDelHeroe(hero);
  // Lo que de verdad se manda al HUD para este jugador.
  const finales = statsConLasDelCliente(hero, hero.Common) || {};
  const calculadas = calcularStats(hero, hero.Common) || {};
  const exactas = liveActiveStats && liveActiveStats.stats ? liveActiveStats.stats : null;
  const avisoBase = datosBase.campeones
    ? `<p style="margin:0 0 16px;padding:10px 12px;background:#16321c;border-left:4px solid #4c9">
         Datos base cargados (${datosBase.version}): ${datosBase.campeones.size} campeones y ${datosBase.objetos.size} objetos.
         Con esto se calculan las estadisticas que el juego no manda.</p>`
    : `<p style="margin:0 0 16px;padding:10px 12px;background:#3a1a1a;border-left:4px solid #c55">
         Los datos base NO se han podido descargar${datosBase.error ? ': ' + datosBase.error : ''}. Sin ellos no hay numeros calculados.</p>`;
  const avisoCliente = liveActiveStats && liveActiveStats.champion
    ? `<p style="margin:0 0 16px;padding:10px 12px;background:#16321c;border-left:4px solid #4c9">
         El cliente del juego SI esta publicando las estadisticas de
         <b>${liveActiveStats.champion}</b> (el que sigue la camara). Ese jugador las vera exactas.</p>`
    : `<p style="margin:0 0 16px;padding:10px 12px;background:#2d2416;border-left:4px solid #ca4">
         El cliente del juego no esta publicando estadisticas ahora mismo${liveActiveError ? ' (' + liveActiveError + ')' : ''}.
         Las demas se calculan con los numeros base, el nivel y los objetos.</p>`;

  /* Si el cliente del juego publica las estadisticas exactas del jugador que
     sigue la camara, se compara aqui una por una con lo calculado: es la
     forma de ver de un vistazo que campos van desviados y cuanto. */
  const campoDelCliente = liveActiveStats && liveActiveStats.stats && liveActiveStats.champion
    ? heroes.find(h => skinName(h?.Common?.Identifier || '') === skinName(liveActiveStats.champion)) || null
    : null;
  let tablaComparacion = '';
  if (campoDelCliente) {
    const calculado = calcularStats(campoDelCliente, campoDelCliente.Common) || {};
    const exacto = liveActiveStats.stats;
    const filasComp = REGLAS_STATS.map(([campo, etiqueta]) => {
      const a = Number(calculado[campo]);
      const b = Number(exacto[campo]);
      if (!Number.isFinite(a) && !Number.isFinite(b)) return '';
      const dif = Number.isFinite(a) && Number.isFinite(b) ? a - b : null;
      const color = dif === null ? '#9aa' : Math.abs(dif) < 1 ? '#7fe08a' : Math.abs(dif) < 5 ? '#e0d07f' : '#e08a7f';
      const texto = dif === null ? '—' : (dif > 0 ? '+' : '') + (Math.round(dif * 100) / 100);
      const fmt = v => (Number.isFinite(v) ? String(Math.round(v * 100) / 100) : '—');
      return `<tr><td>${etiqueta}</td><td>${fmt(a)}</td><td>${fmt(b)}</td><td style="color:${color}"><b>${texto}</b></td></tr>`;
    }).join('');
    const objetosDelJugador = (Array.isArray(campoDelCliente.Items) ? campoDelCliente.Items : [])
      .map(item => `${item?.Id ?? '?'}${Number(item?.Count) > 1 ? ' x' + item.Count : ''}`)
      .join(', ') || 'ninguno';
    tablaComparacion = `<h2 style="margin:0 0 6px">Calculado frente a lo que dice el juego</h2>
<p style="margin:0 0 12px;color:#9aa">Jugador que sigue la camara: <b>${liveActiveStats.champion}</b>,
 nivel <b>${campoDelCliente?.Common?.Level ?? '?'}</b>,
 objetos: <b>${objetosDelJugador}</b>.<br>
 Verde = clava, amarillo = menos de 5 de diferencia, rojo = mas.</p>
<table cellpadding="5" style="border-collapse:collapse;margin-bottom:26px">
<tr style="color:#9aa;text-align:left"><th>Estadistica</th><th>Calculado</th><th>Juego</th><th>Diferencia</th></tr>
${filasComp}
</table>`;
  }

  const filas = REGLAS_STATS.map(([campo, etiqueta]) => {
    const valor = finales[campo];
    if (valor === null || valor === undefined) {
      return `<tr><td>${etiqueta}</td><td><b style="color:#e07f7f">—</b></td><td>no hay dato</td></tr>`;
    }
    const redondeado = Math.round(valor * 100) / 100;
    let donde = 'calculado';
    if (exactas && exactas[campo] !== null && exactas[campo] !== undefined
      && Math.abs(Number(exactas[campo]) - valor) < 1e-9) donde = 'cliente del juego (exacto)';
    else if (calculadas[campo] === undefined
      || Math.abs(Number(calculadas[campo]) - valor) > 1e-9) donde = 'GameInfo';
    const color = donde === 'calculado' ? '#e0d07f' : '#7fe08a';
    return `<tr><td>${etiqueta}</td><td><b style="color:${color}">${redondeado}</b></td><td>${donde}</td></tr>`;
  }).join('');

  const todos = numeros
    .slice()
    .sort((a, b) => a.ruta.localeCompare(b.ruta))
    .map(n => `<tr><td><code>${n.ruta}</code></td><td>${n.valor}</td></tr>`)
    .join('');

  res.type('html').send(`<!doctype html><meta charset="utf-8">
<body style="font:15px/1.4 system-ui;background:#111;color:#eee;padding:22px">
<h2 style="margin:0 0 6px">Estadisticas que se estan mandando al HUD (heroe 1)</h2>
${avisoBase}
${avisoCliente}
<p style="margin:0 0 16px;color:#9aa">Campeon: <b>${(hero?.Common?.Identifier || hero?.champion || '?')}</b>
 · ${numeros.length} numeros encontrados</p>
${tablaComparacion}
<table cellpadding="5" style="border-collapse:collapse;margin-bottom:26px">
<tr style="color:#9aa;text-align:left"><th>Estadistica</th><th>Valor</th><th>Ha salido de</th></tr>
${filas}
</table>
<h3 style="margin:0 0 6px">Todos los numeros que trae el juego</h3>
<table cellpadding="3" style="border-collapse:collapse">
<tr style="color:#9aa;text-align:left"><th>Campo</th><th>Valor</th></tr>
${todos}
</table></body>`);
});

app.get('/ingame/diag', async (req, res) => {
  const jugadores = (latestState?.players || []).map(player => ({
    team: player.team,
    role: player.role,
    campeon: player.champion,
    skin: player.skin ?? null,
    nombre: player.player ?? null,
    nombreDesde: player.nameFrom ?? null
  }));
  const datos = JSON.parse(diagActual());
  delete datos.actualizado;
  datos.jugadores = jugadores;
  datos.skinsPublicadas = datos.skins;
  datos.nombresPublicados = datos.nombres;
  delete datos.skins;
  delete datos.nombres;
  if (req.query.json === '1') return res.json(datos);

  // Página legible: se abre en el navegador y se lee de un vistazo.
  const escapar = valor => String(valor === null || valor === undefined ? '—' : valor)
    .replace(/[&<>"]/g, caracter => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[caracter]));
  const bien = datos.apiDelJuego.responde;
  const filas = jugadores.map(jugador => `<tr>
    <td>${jugador.team === 1 ? 'AZUL' : 'ROJO'}</td>
    <td>${escapar(String(jugador.role || '').toUpperCase())}</td>
    <td>${escapar(jugador.campeon)}</td>
    <td class="num">${escapar(jugador.skin)}</td>
    <td>${escapar(jugador.nombre)}</td>
    <td>${escapar(jugador.nombreDesde)}</td>
  </tr>`).join('');
  res.type('html').send(`<!doctype html><html lang="es"><meta charset="utf-8">
<title>Diagnóstico de fichas</title>
<style>
 body{font:14px/1.5 Segoe UI,Arial,sans-serif;background:#14151a;color:#e9e9ee;margin:0;padding:28px}
 h1{font-size:19px;margin:0 0 4px}
 p{margin:0 0 18px;color:#a9abb6}
 .caja{padding:14px 16px;border-radius:8px;margin-bottom:18px;font-size:15px}
 .ok{background:#14301c;border:1px solid #2e7d4f}
 .mal{background:#3a1719;border:1px solid #9c3b3f}
 table{border-collapse:collapse;width:100%;max-width:1000px}
 th,td{text-align:left;padding:7px 10px;border-bottom:1px solid #2a2c35}
 th{color:#a9abb6;font-weight:600;font-size:12px;letter-spacing:.06em;text-transform:uppercase}
 td.num{font-variant-numeric:tabular-nums;color:#e8c05a}
 code{background:#1e2028;padding:2px 6px;border-radius:4px}
</style>
<h1>Diagnóstico de las fichas</h1>
<p>Partida: <code>${escapar(datos.partida)}</code> · skins conocidas: ${liveSkins.size} · nombres conocidos: ${liveNames.size}</p>
<p style="margin-bottom:18px">Si algo falla, mándale a quien te ayuda el archivo <code>ingame\data\diag.json</code>: se escribe solo mientras hay partida.</p>
<div class="caja ${bien ? 'ok' : 'mal'}">
  <b>API del juego (127.0.0.1:2999):</b> ${bien ? 'responde y publica las skins' : 'NO responde'}
  ${datos.apiDelJuego.error ? ` — ${escapar(datos.apiDelJuego.error)}` : ''}
</div>
<table><tr><th>Equipo</th><th>Rol</th><th>Campeón</th><th>Skin</th><th>Nombre</th><th>Nombre desde</th></tr>${filas}</table>
<p style="margin-top:18px">Skins: <code>${escapar(JSON.stringify(datos.skinsPublicadas))}</code></p>
<p>Nombres: <code>${escapar(JSON.stringify(datos.nombresPublicados))}</code></p>
<h1 style="margin-top:26px;font-size:15px">Lo que publica el juego (2 jugadores tal cual)</h1>
<pre style="white-space:pre-wrap;word-break:break-all;color:#9ea3b0;font-size:12px">${escapar(JSON.stringify(datos.apiDelJuego.muestraCruda, null, 1))}</pre>
</html>`);
});

app.get('/hud/status', async (req, res) => {
  try {
    const result = await getReplayRenderStatus();
    res.json({ ok: true, game: result });
  } catch (error) {
    res.status(502).json({
      ok: false,
      error: error.message,
      gameStatus: error.gameStatus ?? null,
      gameResponse: error.gameResponse ?? null
    });
  }
});

app.post('/hud/hide', async (req, res) => {
  try {
    const result = await setInterfaceVisibility(false);
    res.json({ ok: true, visible: false, ...result });
  } catch (error) {
    res.status(502).json({
      ok: false,
      error: error.message,
      gameStatus: error.gameStatus ?? null,
      gameResponse: error.gameResponse ?? null
    });
  }
});

app.post('/hud/show', async (req, res) => {
  try {
    const result = await setInterfaceVisibility(true);
    res.json({ ok: true, visible: true, ...result });
  } catch (error) {
    res.status(502).json({
      ok: false,
      error: error.message,
      gameStatus: error.gameStatus ?? null,
      gameResponse: error.gameResponse ?? null
    });
  }
});

wss.on('connection', ws => {
  console.log(`Overlay conectado por WebSocket (${wss.clients.size} cliente(s))`);
  if (latestState !== null) {
    ws.send(JSON.stringify({ type: 'ingame-init', data: latestState }));
  } else {
    ws.send(JSON.stringify({ type: 'ingame-clear', data: currentSeriesConfig() }));
  }
  ws.on('close', () => console.log(`Overlay desconectado (${wss.clients.size} cliente(s))`));
});

app.use((error, req, res, next) => {
  if (error.type === 'entity.too.large') {
    return res.status(413).json({ error: 'Snapshot demasiado grande' });
  }
  if (error instanceof SyntaxError && error.status === 400) {
    return res.status(400).json({ error: 'JSON inválido' });
  }
  console.error('Error HTTP:', error);
  res.status(500).json({ error: 'Error interno del receptor' });
});

return {
  wss,
  // API interna para probar la transición sin fingir una partida ni abrir LoL.
  cinematicHud: applyCinematicHud,
  teamfightHud: applyTeamfightHud,
  autoHideHud: autoHideNativeHud,
  start() {
    cinematica.iniciar();
    if (process.env.SYB_LIVE_ADAPTER !== '0') {
      liveService.start();
      visionService.start();
    }
    // El panel ofrece reabrir el sensor si se cierra sin querer: se mira cada
    // 7 s si SyBSensor.exe sigue en marcha. Va en segundo plano para no
    // retrasar /status.
    comprobarProcesoVivo();
    const sensorTimer = setInterval(comprobarProcesoVivo, 7000);
    sensorTimer.unref();
    const draftTimer = setInterval(syncDraftState, 1000);
    draftTimer.unref();
    void syncDraftState();
    // Las skins solo se consultan con partida en marcha: si el sensor dejó de
    // enviar (partida terminada, cliente cerrado) no se pregunta nada.
    // Al principio se pregunta cada segundo, que la presentación empieza en el
    // segundo 5 y la skin tiene que estar lista antes. Cuando ya están las diez
    // se baja a una consulta cada 3 s.
    const skinTimer = setInterval(() => {
      if (latestState === null || !lastReceivedAt) return;
      if (Date.now() - Date.parse(lastReceivedAt) > 15000) return;
      const listo = liveSkins.size >= 10;
      if (Date.now() - liveSkinsLastPoll < (listo ? LIVE_SKINS_EVERY_MS : 1000)) return;
      liveSkinsLastPoll = Date.now();
      void refreshLiveSkins();
      void refreshLiveActive();
      void cargarDatosBase();
    }, 1000);
    skinTimer.unref();
  }
};
};
