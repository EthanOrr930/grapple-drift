import express from 'express';
import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import QRCode from 'qrcode';
import { Server } from 'colyseus';
import { WebSocketTransport } from '@colyseus/ws-transport';
import { LexiconRoom } from './rooms/LexiconRoom.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT) || 2567;
const CLIENT_PORT = Number(process.env.CLIENT_PORT) || 5173;
const IS_PROD = process.env.NODE_ENV === 'production';
const SERVE_STATIC =
  IS_PROD || Boolean(process.env.RENDER) || process.env.SERVE_STATIC === 'true';

function getLanIp(): string {
  const nets = os.networkInterfaces();
  const candidates: string[] = [];
  for (const iface of Object.values(nets)) {
    if (!iface) continue;
    for (const net of iface) {
      if (net.family === 'IPv4' && !net.internal) {
        candidates.push(net.address);
      }
    }
  }
  const preferred =
    candidates.find((ip) => ip.startsWith('192.168.')) ||
    candidates.find((ip) => ip.startsWith('10.')) ||
    candidates.find((ip) => ip.startsWith('172.'));
  return preferred || candidates[0] || 'localhost';
}

const app = express();
app.set('trust proxy', 1);
app.use((req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,DELETE,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  if (req.method === 'OPTIONS') {
    res.sendStatus(204);
    return;
  }
  next();
});
app.use(express.json());

const httpServer = http.createServer(app);

const gameServer = new Server({
  transport: new WebSocketTransport({
    server: httpServer,
  }),
});

gameServer.define('lexicon', LexiconRoom);

app.get('/api/health', (_req, res) => {
  res.json({ ok: true, game: 'lexicon-drift' });
});

app.get('/api/info', async (req, res) => {
  const ip = getLanIp();
  const targetPort = SERVE_STATIC ? PORT : CLIENT_PORT;
  const hostHeader = req.get('host') || `${ip}:${PORT}`;
  const proto = (req.get('x-forwarded-proto') || req.protocol || 'http').split(',')[0].trim();
  const isLocalReq = hostHeader.startsWith('localhost') || hostHeader.startsWith('127.');
  const lanUrl = SERVE_STATIC
    ? `${proto}://${hostHeader}`
    : isLocalReq
      ? `http://${ip}:${targetPort}`
      : `${proto}://${hostHeader.replace(`:${PORT}`, `:${targetPort}`)}`;

  let qrDataUrl = '';
  try {
    qrDataUrl = await QRCode.toDataURL(lanUrl, {
      margin: 1,
      width: 180,
      color: { dark: '#00e5ff', light: '#060a14' },
    });
  } catch {
    qrDataUrl = '';
  }

  res.json({
    ip,
    port: PORT,
    clientPort: targetPort,
    lanUrl,
    qrDataUrl,
  });
});

const clientDist = path.resolve(__dirname, '../dist/client');
if (SERVE_STATIC && fs.existsSync(clientDist)) {
  app.use(express.static(clientDist));
  app.get('/projector', (_req, res) => {
    res.sendFile(path.join(clientDist, 'projector.html'));
  });
  app.get('/{*splat}', (_req, res) => {
    res.sendFile(path.join(clientDist, 'index.html'));
  });
}

gameServer.listen(PORT, '0.0.0.0').then(() => {
  const ip = getLanIp();
  console.log(`\n🚀 LEXICON // DRIFT Colyseus LAN Server listening on http://0.0.0.0:${PORT}`);
  console.log(`🌐 Classroom LAN URL: http://${ip}:${SERVE_STATIC ? PORT : CLIENT_PORT}`);
  console.log(`📽  Projector URL:     http://${ip}:${SERVE_STATIC ? PORT : CLIENT_PORT}/projector.html\n`);
});
