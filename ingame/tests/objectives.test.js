'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { ObjectiveTracker } = require('../live/objectives');

function camp(snapshot, kind) {
  return snapshot.camps.find(candidate => candidate.kind === kind) || null;
}

test('horarios iniciales independientes: dragón, Vacularvas, Heraldo y Barón', () => {
  const tracker = new ObjectiveTracker();
  let state = tracker.snapshot(0);
  assert.equal(camp(state, 'dragon').remaining, 300);
  assert.equal(camp(state, 'grubs').remaining, 480);
  assert.equal(camp(state, 'riftHerald').remaining, 900);
  assert.equal(camp(state, 'baron').remaining, 1200);
  state = tracker.snapshot(480);
  assert.equal(state.active.grubs, null, 'el calendario no acredita que siga viva');
  assert.equal(state.unknown.grubs, true);
  assert.equal(camp(state, 'riftHerald').remaining, 420);
  assert.equal(state.active.riftHerald, false);
  assert.equal(state.active.baron, false);
});

test('3–0 conserva las tres unidades y no duplica el anuncio al repetirlo', () => {
  const tracker = new ObjectiveTracker();
  tracker.recordGrubUnit({ team: 1, at: 500, id: 'a' });
  tracker.recordGrubUnit({ team: 1, at: 502, id: 'b' });
  tracker.recordGrubUnit({ team: 1, at: 504, id: 'c' });
  let state = tracker.snapshot(504);
  assert.equal(state.grubState.defeated, 3);
  assert.equal(state.scores[1].grubs, 3);
  assert.equal(state.scores[2].grubs, 0);
  assert.equal(state.grubState.objectiveSecuredBy, 1);
  const noticeId = state.notices.grubs.id;
  assert.equal(tracker.recordGrubAnnouncement({ team: 1, at: 504, id: 'anuncio' }), true);
  state = tracker.snapshot(504);
  assert.equal(state.grubState.announcedBy, 1);
  assert.equal(state.scores[1].grubs, 3);
  assert.equal(state.notices.grubs.id, noticeId);
  assert.equal(tracker.recordGrubAnnouncement({ team: 1, at: 504, id: 'anuncio' }), false);
});

test('pausa: no avanza fases ni despawn; reanudar usa el reloj real', () => {
  const tracker = new ObjectiveTracker();
  tracker.updateTime(894, { paused: false });
  tracker.updateTime(901, { paused: true });
  let state = tracker.snapshot(901);
  assert.equal(state.active.grubs, null);
  assert.equal(state.active.riftHerald, false);
  assert.equal(camp(state, 'riftHerald').remaining, 6);
  tracker.updateTime(900, { paused: false });
  state = tracker.snapshot(900);
  assert.equal(state.active.riftHerald, null);
  assert.equal(state.unknown.riftHerald, true);
  assert.equal(camp(state, 'riftHerald'), null);

  tracker.updateTime(1194, { paused: false });
  tracker.updateTime(1201, { paused: true });
  state = tracker.snapshot(1201);
  assert.equal(state.active.baron, false);
  assert.equal(state.heraldState.endedReason, null);
  tracker.updateTime(1200, { paused: false });
  state = tracker.snapshot(1200);
  assert.equal(state.active.baron, null);
  assert.equal(state.unknown.baron, true);
  assert.equal(state.heraldState.endedReason, 'expired');
});

test('2–1: el objetivo es del equipo con dos aunque el anuncio nombre al ejecutor de la tercera', () => {
  const tracker = new ObjectiveTracker();
  tracker.updateTime(500);
  tracker.recordGrubUnit({ team: 1, at: 500, id: 'a' });
  tracker.recordGrubUnit({ team: 1, at: 510, id: 'b' });
  let state = tracker.snapshot(515);
  assert.equal(state.grubState.objectiveSecuredBy, 1);
  assert.equal(state.grubState.campEnded, false);
  assert.equal(state.notices.grubs, null);

  tracker.recordGrubAnnouncement({ team: 2, at: 520, id: 'anuncio-rojo' });
  state = tracker.snapshot(520);
  assert.equal(state.scores[1].grubs, 2);
  assert.equal(state.scores[2].grubs, 1);
  assert.equal(state.grubState.objectiveSecuredBy, 1);
  assert.equal(state.grubState.announcedBy, 2);
  assert.equal(state.grubState.endedReason, 'killed');
  assert.equal(state.notices.grubs.team, 1);
  assert.equal(state.notices.grubs.announcedBy, 2);
  assert.equal(camp(state, 'riftHerald').remaining, 380);
});

test('2–0 con expiración: hay ganador, una no adjudicada y ningún anuncio inventado', () => {
  const tracker = new ObjectiveTracker();
  tracker.recordGrubUnit({ team: 2, at: 500, id: 'a' });
  tracker.recordGrubUnit({ team: 2, at: 510, id: 'b' });
  tracker.updateTime(885, { grubs: false });
  const state = tracker.snapshot(885);
  assert.equal(state.scores[2].grubs, 2);
  assert.equal(state.grubState.objectiveSecuredBy, 2);
  assert.equal(state.grubState.expired, 1);
  assert.equal(state.grubState.endedReason, 'expired');
  assert.equal(state.grubState.announcedBy, null);
  assert.equal(state.notices.grubs, null);
  assert.equal(camp(state, 'riftHerald').remaining, 15);
});

test('1–1 con expiración: nadie se lleva el objetivo y Heraldo aparece a las 15:00', () => {
  const tracker = new ObjectiveTracker();
  tracker.recordGrubUnit({ team: 1, at: 500, id: 'a' });
  tracker.recordGrubUnit({ team: 2, at: 510, id: 'b' });
  tracker.updateTime(896);
  let state = tracker.snapshot(896);
  assert.equal(state.grubState.objectiveSecuredBy, null);
  assert.equal(state.grubState.expired, 1);
  assert.equal(state.notices.grubs, null);
  state = tracker.snapshot(900);
  assert.equal(state.active.grubs, false);
  assert.equal(state.active.riftHerald, null);
  assert.equal(state.unknown.riftHerald, true);
});

test('sin muertes, las desapariciones no bloquean Heraldo a las 15 ni Barón a las 20', () => {
  const tracker = new ObjectiveTracker();
  let state = tracker.snapshot(900);
  assert.equal(state.grubState.expired, 3);
  assert.equal(state.active.riftHerald, null);
  state = tracker.snapshot(1200);
  assert.equal(state.heraldState.endedReason, 'expired');
  assert.equal(state.active.riftHerald, false);
  assert.equal(state.active.baron, null);
  assert.equal(state.unknown.baron, true);
});

test('matar Heraldo muestra Barón; matar Barón solo programa el siguiente Barón', () => {
  const tracker = new ObjectiveTracker();
  tracker.recordHeraldKill({ team: 2, at: 994, id: 'heraldo', source: 'live-client' });
  let state = tracker.snapshot(994);
  assert.equal(state.scores[2].riftHerald, 1);
  assert.equal(camp(state, 'baron').remaining, 206);
  tracker.recordBaronKill({ team: 2, at: 1391, id: 'baron', source: 'live-client' });
  state = tracker.snapshot(1391);
  assert.equal(state.scores[2].riftHerald, 1);
  assert.equal(state.scores[2].baron, 1);
  assert.equal(state.active.baron, false);
  assert.equal(camp(state, 'baron').remaining, 360);
  assert.equal(state.notices.baron.team, 2);
  state = tracker.snapshot(1751);
  assert.equal(state.active.baron, null);
  assert.equal(state.unknown.baron, true);
});

test('evento, anuncio y contador del mismo dragón no lo duplican y Live Client afina la hora', () => {
  const tracker = new ObjectiveTracker();
  tracker.reconcileCounter('dragon', 1, 1, 547);
  let state = tracker.snapshot(547);
  assert.equal(state.scores[1].dragon, 1);
  assert.equal(camp(state, 'dragon'), null, 'el contador inicial no conoce la hora de muerte');

  tracker.applyAnnouncement({ kind: 'dragon', team: 1, dragonType: 'Infernal', gameTime: 547, id: 'anuncio' }, 547);
  assert.equal(tracker.scores[1].dragon, 1);
  tracker.recordDragonKill({ team: 1, at: 546.25, dragonType: 'Fire', id: 44, source: 'live-client' });
  state = tracker.snapshot(547);
  assert.equal(state.scores[1].dragon, 1);
  assert.equal(camp(state, 'dragon').spawnAt, 846.25);
  assert.ok(Math.abs(camp(state, 'dragon').remaining - 299.25) < 0.0001);
});

test('dos anuncios idénticos en tiempos distintos cuentan dos dragones, no uno permanente', () => {
  const tracker = new ObjectiveTracker();
  const announcement = { kind: 'dragon', team: 1, dragonType: 'Infernal', rawText: 'El equipo azul mató al Dragón Infernal' };
  assert.equal(tracker.applyAnnouncement(announcement, 300), true);
  assert.equal(tracker.applyAnnouncement(announcement, 302), false);
  assert.equal(tracker.applyAnnouncement(announcement, 306), false, 'cruzar una ventana no rompe la deduplicación temporal');
  assert.equal(tracker.snapshot(306).scores[1].dragon, 1);
  assert.equal(tracker.applyAnnouncement(announcement, 900), true);
  const state = tracker.snapshot(900);
  assert.equal(state.scores[1].dragon, 2);
  assert.equal(state.camps.find(camp => camp.kind === 'dragon').spawnAt, 1200);
});

test('el cuarto dragón cambia la siguiente aparición a Ancestral +6 minutos', () => {
  const tracker = new ObjectiveTracker();
  [300, 610, 920, 1230].forEach((at, index) => {
    tracker.recordDragonKill({ team: 1, at, dragonType: 'Infernal', id: index, source: 'live-client' });
  });
  const state = tracker.snapshot(1230);
  assert.equal(state.scores[1].dragon, 4);
  assert.equal(state.upcomingDragonType, 'Elder');
  assert.equal(camp(state, 'dragon').remaining, 360);
});
