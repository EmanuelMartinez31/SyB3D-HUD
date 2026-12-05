'use strict';

const express = require('express');
const http = require('node:http');
const { EventEmitter } = require('node:events');
const setupIngame = require('./server');
const { applyAndLogPerformanceConfiguration } = require('./live/performance-config');

const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || '127.0.0.1';
const app = express();
const server = http.createServer(app);
const control = new EventEmitter();
const ingame = setupIngame({ app, port: PORT, control });

app.get('/', (req, res) => res.redirect('/overlay/'));

server.on('upgrade', (request, socket, head) => {
  let pathname = '/';
  try { pathname = new URL(request.url, 'http://localhost').pathname; }
  catch { socket.destroy(); return; }
  if (pathname !== '/ws/ingame') {
    socket.destroy();
    return;
  }
  ingame.wss.handleUpgrade(request, socket, head, ws => {
    ingame.wss.emit('connection', ws, request);
  });
});

server.on('error', error => {
  if (error.code === 'EADDRINUSE') {
    console.error(`El puerto ${PORT} esta ocupado. Cierra los servidores antiguos antes de continuar.`);
  } else {
    console.error('No se pudo iniciar el Ingame:', error);
  }
  process.exitCode = 1;
});

server.listen(PORT, HOST, () => {
  applyAndLogPerformanceConfiguration();
  ingame.start();
  console.log('============================================================');
  console.log('SyB3D Ingame listo con Live Client; SyBSensor no se abrio.');
  console.log(`Ingame OBS  -> http://localhost:${PORT}/overlay/`);
  console.log(`Diagnostico -> http://localhost:${PORT}/live/status`);
  console.log('El HUD quedara esperando datos hasta que entres como espectador.');
  console.log('============================================================');
});

process.on('SIGINT', () => {
  server.close(() => process.exit(0));
});
