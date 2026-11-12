// Servidor HTTP del motor. Solo escucha en esta máquina: lo que llega de Internet pasa antes por
// web/serve.mjs, que deja entrar una lista cerrada de rutas y limita el ritmo.
import http from 'node:http';
import { readEnv } from './config.mjs';
import { healthDb, pool } from './db.mjs';
import { handleBiz } from './biz/routes.mjs';

function send(res, code, payload) {
  // Si ya se contestó (o el cliente se fue), no se escribe otra vez: un segundo writeHead lanza y tiraría la petición.
  if (res.headersSent || res.writableEnded) return;
  const body = JSON.stringify(payload);
  res.writeHead(code, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
  });
  res.end(body);
}

const env = readEnv();
const port = Number(env.ENGINE_PORT || 8790);
const host = env.ENGINE_HOST || '127.0.0.1';

const server = http.createServer(async (req, res) => {
  const t0 = Date.now();
  res.on('finish', () => {
    if (req.url === '/health') return;
    process.stdout.write(`${new Date().toISOString()} ${req.method} ${req.url.split('?')[0]} ${res.statusCode} ${Date.now() - t0}ms\n`);
  });
  try {
    let url;
    try {
      url = new URL(req.url || '/', 'http://127.0.0.1');
      decodeURIComponent(url.pathname);
    } catch {
      return send(res, 400, { error: 'URL inválida' });
    }
    const path = url.pathname.replace(/\/+$/, '') || '/';
    if (req.method === 'GET' && path === '/health') {
      const db = await healthDb().catch(() => false);
      return send(res, db ? 200 : 503, { ok: db, db, service: 'obrador-mel-engine' });
    }
    if (await handleBiz({ req, url, path, send: (code, payload) => send(res, code, payload) })) return undefined;
    return send(res, 404, { error: 'not found', path });
  } catch (err) {
    process.stdout.write(`${new Date().toISOString()} ERROR ${req.method} ${req.url.split('?')[0]}: ${err instanceof Error ? err.stack : err}\n`);
    return send(res, 500, { error: err instanceof Error ? err.message : String(err) });
  }
});

// Nada arranca el motor de nuevo si se cae (es un solo proceso), así que un fallo suelto en segundo plano se
// anota y el motor sigue atendiendo, en vez de dejar la web sin asistente.
process.on('unhandledRejection', (reason) => {
  process.stderr.write(`${new Date().toISOString()} ERROR promesa sin atender: ${reason instanceof Error ? reason.stack : reason}\n`);
});
process.on('uncaughtException', (err) => {
  process.stderr.write(`${new Date().toISOString()} ERROR excepción sin capturar: ${err instanceof Error ? err.stack : err}\n`);
  // Si lo que falla es el propio puerto (ya hay otro motor escuchando), no hay nada que atender: se sale.
  if (err?.code === 'EADDRINUSE') process.exit(1);
});

// Al parar, se termina lo que está en marcha antes de cerrar: una confirmación a medias no se queda sin
// escribir su rastro. Como mucho, 10 s.
let stopping = false;
function shutdown(signal) {
  if (stopping) return;
  stopping = true;
  process.stdout.write(`${new Date().toISOString()} ${signal}: cerrando\n`);
  const done = () => pool.end().catch(() => undefined).finally(() => process.exit(0));
  server.close(done);
  server.closeIdleConnections?.();
  setTimeout(done, 10000).unref();
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

server.listen(port, host, () => {
  process.stdout.write(`obrador-mel-engine listening on ${host}:${port}\n`);
});
