'use strict';

// La omisión de una unidad en un paquete no equivale a su muerte.
class ObjectivePresence {
  constructor() { this.reset(); }
  reset() { this.units = new Map(); this.previousTime = null; this.gameId = null; }
  update({ gameId, time, observations, defeated = new Set(), camps = [] }) {
    if ((gameId != null && this.gameId != null && gameId !== this.gameId)
      || (Number.isFinite(time) && this.previousTime !== null && time < this.previousTime)) this.reset();
    if (gameId != null) this.gameId = gameId;
    if (Number.isFinite(time)) this.previousTime = time;
    for (const { kind, id, alive } of observations) {
      if (id == null || typeof alive !== 'boolean') continue;
      const key = `${kind}:${id}`;
      if (defeated.has(key)) { this.units.delete(key); continue; }
      if (alive) this.units.set(key, { kind });
      else this.units.delete(key);
    }
    for (const key of defeated) this.units.delete(key);
    // Un contador futuro es evidencia de que ese campamento espera respawn.
    for (const camp of camps) {
      if (!(camp.remaining > 0)) continue;
      for (const [key, unit] of this.units) if (unit.kind === camp.kind) this.units.delete(key);
    }
    // Límites máximos existentes del ciclo, incluyendo margen de combate.
    if (Number.isFinite(time)) {
      for (const [key, unit] of this.units) {
        if ((unit.kind === 'grubs' && time >= 895)
          || (unit.kind === 'riftHerald' && time >= 1195)) this.units.delete(key);
      }
    }
    return new Set([...this.units.values()].map(unit => unit.kind));
  }
}
module.exports = { ObjectivePresence };
