// Servidor estático mínimo — sin dependencias.
// Uso:  node server.js   →   http://localhost:5173
import { createServer } from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { join, extname, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';

const PORT = 5173;
const ROOT = fileURLToPath(new URL('.', import.meta.url));

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css':  'text/css; charset=utf-8',
  '.js':   'application/javascript; charset=utf-8',
  '.mjs':  'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg':  'image/svg+xml',
  '.png':  'image/png',
  '.jpg':  'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif':  'image/gif',
  '.webp': 'image/webp',
  '.ico':  'image/x-icon',
  '.woff': 'font/woff',
  '.woff2':'font/woff2',
  '.stl':  'application/vnd.ms-pki.stl'
};

const server = createServer(async (req, res) => {
  try {
    let url = decodeURIComponent(req.url.split('?')[0]);
    if (url === '/' || url.endsWith('/')) url += 'index.html';
    const fsPath = normalize(join(ROOT, url));
    if (!fsPath.startsWith(ROOT)) {
      res.writeHead(403); res.end('Forbidden'); return;
    }
    const info = await stat(fsPath);
    if (info.isDirectory()) {
      res.writeHead(302, { Location: url + '/index.html' });
      res.end(); return;
    }
    const data = await readFile(fsPath);
    const type = MIME[extname(fsPath).toLowerCase()] || 'application/octet-stream';
    res.writeHead(200, {
      'Content-Type': type,
      'Cache-Control': 'no-cache'
    });
    res.end(data);
  } catch (err) {
    if (err.code === 'ENOENT') {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('404 — ' + req.url);
    } else {
      console.error(err);
      res.writeHead(500); res.end('Server error');
    }
  }
});

server.listen(PORT, () => {
  console.log(`\n  Faceta listo en  →  http://localhost:${PORT}\n`);
});
