'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { ObjectivePresence } = require('../objective-presence');
const source = fs.readFileSync(require.resolve('../server'), 'utf8');
const classifySource = source.slice(source.indexOf('function objectiveKindFromUnit('), source.indexOf('function normalizeDragonType('));
const classify = vm.runInNewContext(`${classifySource}; objectiveKindFromUnit`);
for (const kind of ['dragon', 'baron', 'grubs', 'riftHerald']) {
  test(`${kind}: conserva presencia entre paquetes vacíos y la cierra con muerte real`, () => {
    const tracker = new ObjectivePresence();
    const update = (time, observations = [], extra = {}) => tracker.update({gameId:'A', time, observations, ...extra});
    assert.equal(update(500).has(kind), false);
    assert.equal(update(501, [{kind,id:12,alive:true}]).has(kind), true);
    assert.equal(update(502).has(kind), true);
    assert.equal(update(503, [], {defeated:new Set([`${kind}:12`])}).has(kind), false);
    assert.equal(update(504, [{kind,id:12,alive:true}], {defeated:new Set([`${kind}:12`])}).has(kind), false);
  });
}
test('una unidad muerta no borra las otras vacularvas vivas', () => {
  const p = new ObjectivePresence();
  p.update({time:500, observations:[{kind:'grubs',id:1,alive:true},{kind:'grubs',id:2,alive:true}]});
  assert.ok(p.update({time:501,observations:[{kind:'grubs',id:1,alive:false}]}).has('grubs'));
  assert.ok(!p.update({time:502,observations:[{kind:'grubs',id:2,alive:false}]}).has('grubs'));
});
test('reinicia al retroceder replay o cambiar de partida', () => {
  const p = new ObjectivePresence();
  p.update({gameId:'A',time:700,observations:[{kind:'dragon',id:1,alive:true}]});
  assert.equal(p.update({gameId:'A',time:699,observations:[]}).size,0);
  p.update({gameId:'A',time:700,observations:[{kind:'dragon',id:1,alive:true}]});
  assert.equal(p.update({gameId:'B',time:701,observations:[]}).size,0);
});
test('un contador futuro cierra presencia, uno agotado no inventa vida', () => {
  const p = new ObjectivePresence();
  p.update({time:700,observations:[{kind:'dragon',id:1,alive:true}]});
  assert.equal(p.update({time:701,observations:[],camps:[{kind:'dragon',remaining:300}]}).size,0);
  assert.equal(p.update({time:1001,observations:[],camps:[{kind:'dragon',remaining:0}]}).size,0);
});
test('respeta límites de desaparición de vacularvas y Heraldo', () => {
  const p = new ObjectivePresence();
  p.update({time:890,observations:[{kind:'grubs',id:1,alive:true},{kind:'riftHerald',id:2,alive:true}]});
  assert.ok(!p.update({time:895,observations:[]}).has('grubs'));
  assert.ok(!p.update({time:1195,observations:[]}).has('riftHerald'));
});
test('reconoce nombres nativos sin Identifier y excluye marcadores de todos los objetivos', () => {
  for (const [name,kind] of [['SRU_Dragon_Fire','dragon'],['SRU_Baron','baron'],['SRU_Horde','grubs'],['SRU_RiftHerald','riftHerald']]) {
    assert.equal(classify({Info:{Name:name},Common:{}}),kind);
    assert.equal(classify({Info:{Name:name},Common:{Identifier:'SRU_CampRespawnMarker',IsAlive:true}}),null);
  }
});

test('compactObjectives conserva VIVO entre snapshots reales del adaptador', () => {
  const begin = source.indexOf('function compactObjectives(');
  const end = source.indexOf('function normalizedDragonName(', begin);
  const context = {
    objectivePresence:new ObjectivePresence(),
    objectiveTracking:{defeatedObjectives:new Set(),defeatedKinds:new Set(),respawnAt:new Map()},
    objectiveKindFromUnit:classify,
    finiteNumber:x => typeof x === 'number' && Number.isFinite(x) ? x : null,
    remainingUntil:(at,now) => Math.max(0,at-now),
    normalizedDragonName:() => null,liveDragonType:() => null
  };
  const compact = vm.runInNewContext(`${source.slice(begin,end)}; compactObjectives`,context);
  for (const [identifier,kind] of [['SRU_Dragon_Fire','dragon'],['SRU_Baron','baron'],['SRU_Horde','grubs'],['SRU_RiftHerald','riftHerald']]) {
    context.objectivePresence.reset();
    const game={GameId:'A',NeutralMinions:[{Info:{NetworkId:1},Common:{Identifier:identifier,IsAlive:true}}]};
    assert.equal(compact(game,800).active[kind],true);
    assert.equal(compact({...game,NeutralMinions:[]},801).active[kind],true);
    assert.equal(compact({...game,NeutralMinions:[{Info:{NetworkId:1},Common:{Identifier:identifier,IsAlive:false}}]},802).active[kind],false);
  }
});
