'use strict';
function evaluate2v2(state) {
  const teams = state?.teams || [];
  const players = state?.players || [];
  const feed = (state?.killFeed?.asesinatos || []).filter(e => e?.victim?.tipo === 'campeon');
  const now = Number.isFinite(state?.meta?.gameTime) ? state.meta.gameTime : null;
  const candidates = [];
  for (const team of [1, 2]) {
    const events = feed.filter(e => e?.killer?.team === team)
      .slice().sort((a,b) => (a.gameTime ?? Infinity) - (b.gameTime ?? Infinity));
    const published = teams.find(t => t.team === team)?.kills;
    const members = players.filter(p => p.team === team);
    const sum = members.length && members.every(p => Number.isFinite(p?.kda?.kills))
      ? members.reduce((n,p) => n + p.kda.kills, 0) : 0;
    const kills = Math.max(Number.isFinite(published) ? published : 0, sum, events.length);
    if (kills >= 2) candidates.push({ rule:'kill', team,
      time:Number.isFinite(events[1]?.gameTime) ? events[1].gameTime : now });
    const rival = team === 1 ? 2 : 1;
    const inhibitorTowerDown = (state?.structures?.turrets || []).some(t => t.team === rival
      && t.alive === false && (t.tier === 'inhibitor'
        || /Turret_T(?:Order|Chaos)_L\d+_P1(?:\D|$)/i.test(t.name || '')));
    // Ni la caída del inhibidor ni dos torres genéricas cumplen esta condición.
    if (kills >= 1 && inhibitorTowerDown) candidates.push({ rule:'torre', team, time:now });
  }
  return candidates;
}

module.exports = { evaluate2v2 };
