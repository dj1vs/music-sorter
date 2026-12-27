import { createReadStream } from 'node:fs';
import { realpath, stat } from 'node:fs/promises';
import { createServer } from 'node:http';
import { resolve, sep } from 'node:path';

const [directory = '.', port = '4173', base = '/music-sorter/'] = process.argv.slice(2);
if (!base.startsWith('/') || !base.endsWith('/')) throw new Error('URL сайта должен начинаться и заканчиваться знаком /.');
const root = await realpath(resolve(directory));
const assets = resolve(root, 'assets');
const types = { html: 'text/html; charset=utf-8', js: 'text/javascript; charset=utf-8', css: 'text/css; charset=utf-8',
  mjs: 'text/javascript; charset=utf-8', wasm: 'application/wasm', json: 'application/json', woff2: 'font/woff2' };

createServer(async (request, response) => {
  try {
    const url = new URL(request.url, 'http://localhost');
    if (!url.pathname.startsWith(base)) throw new Error('Outside mount');
    const relative = decodeURIComponent(url.pathname.slice(base.length)) || 'index.html';
    const filename = await realpath(resolve(root, relative));
    const publicFile = filename === resolve(root, 'index.html') || filename.startsWith(assets + sep);
    if (!publicFile || !(await stat(filename)).isFile()) throw new Error('Outside site');
    const extension = filename.split('.').at(-1);
    response.writeHead(200, { 'Content-Type': types[extension] ?? 'application/octet-stream' });
    const stream = createReadStream(filename);
    stream.on('error', () => response.destroy());
    stream.pipe(response);
  } catch {
    response.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }).end('Not found');
  }
}).listen(Number(port), '127.0.0.1', () => console.log(`http://127.0.0.1:${port}${base}`));
