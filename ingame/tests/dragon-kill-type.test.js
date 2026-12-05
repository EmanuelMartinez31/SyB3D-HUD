'use strict';
const test=require('node:test');const assert=require('node:assert/strict');
const {ObjectiveTracker}=require('../live/objectives');
for(const type of ['Infernal','Ocean','Mountain','Cloud','Hextech','Chemtech']){
 test(`${type}: evento detallado corrige la última muerte sin rellenar otra anterior`,()=>{
  const t=new ObjectiveTracker();
  t.scores[1].dragon=1;t.scores[1].dragonTypes=[null];
  t.observeDragonSpawn('Mountain',650);
  t.recordDragonKill({team:1,at:660,source:'counter',id:'counter'});
  const id=t.notices.dragon.id;
  t.recordDragonKill({team:1,at:661,source:'live-client',dragonType:type,id:'event'});
  assert.equal(t.scores[1].dragon,2);assert.deepEqual(t.scores[1].dragonTypes,[null,type]);
  assert.equal(t.notices.dragon.dragonType,type);assert.equal(t.notices.dragon.id,id);
 });
}
test('historial confirmado completa el tipo del aviso genérico de esa muerte',()=>{
 const t=new ObjectiveTracker();t.recordDragonKill({team:1,at:330,source:'counter',id:'c'});
 const id=t.notices.dragon.id;
 t.reconcileDragonHistory(1,[{type:'Ocean'}],331);
 assert.equal(t.notices.dragon.dragonType,'Ocean');assert.equal(t.notices.dragon.id,id);
});
test('sensor no usa UpcomingDragonType ni borra un tipo por lectura incompleta',()=>{
 const fs=require('node:fs');const s=fs.readFileSync(require.resolve('../server'),'utf8');
 assert.ok(s.includes('if (confirmedType) objectiveTracking.dragonTypes.set(id, confirmedType)'));
 assert.ok(!s.includes('dragonTypeFromUnit(unit) || upcomingDragonType'));
 assert.ok(!s.includes('dragonTypes.get(id) || upcomingDragonType'));
});
