'use strict';

const INTERFACE_PROPERTIES = Object.freeze([
  'interfaceKillCallouts',
  'interfaceAnnounce',
  'interfaceScore',
  'interfaceScoreboard',
  'interfaceNeutralTimers',
  'interfaceFrames',
  'interfaceTimeline',
  'interfaceChat',
  'interfaceMinimap',
  'interfaceTarget',
  'interfaceQuests',
  'interfaceReplay'
]);

// Perfiles completos: cada propiedad se escribe explícitamente para que una
// respuesta parcial del juego no deje paneles de una fase anterior.
function nativeHudProperties(profile) {
  const properties = Object.fromEntries(INTERFACE_PROPERTIES.map(property => {
    if (profile === 'cinematic') return [property, property === 'interfaceMinimap'];
    if (profile === 'post-cinematic') return [property, !['interfaceTimeline', 'interfaceReplay'].includes(property)];
    if (profile === 'live-ocr') return [property, !['interfaceNeutralTimers', 'interfaceTimeline', 'interfaceReplay'].includes(property)];
    if (profile === 'teamfight') return [property, !['interfaceScoreboard', 'interfaceNeutralTimers', 'interfaceTimeline', 'interfaceReplay'].includes(property)];
    if (profile === 'legacy') {
      return [property, property === 'interfaceMinimap' || property === 'interfaceTarget'];
    }
    if (profile === 'visible') return [property, true];
    if (profile === 'hidden') return [property, false];
    throw new RangeError(`Perfil de HUD desconocido: ${profile}`);
  }));
  // El chat y la cuadrícula nativa de temporizadores neutrales nunca forman
  // parte de la señal, tampoco al salir de una cinemática o al restaurar
  // manualmente el resto del HUD.
  properties.interfaceChat = false;
  properties.interfaceNeutralTimers = false;
  // Avisos, llamadas de combate y misiones no alimentan ninguna ROI. El panel
  // de selección sí debe seguir disponible fuera de la cinemática: es el panel
  // nativo inferior izquierdo que usa el operador para inspeccionar al jugador.
  properties.interfaceKillCallouts = false;
  properties.interfaceAnnounce = false;
  properties.interfaceTarget = !['cinematic', 'hidden'].includes(profile);
  properties.interfaceQuests = false;
  return properties;
}

module.exports = { INTERFACE_PROPERTIES, nativeHudProperties };
