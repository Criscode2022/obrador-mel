import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { complete, embed } from './llm.mjs';

// Un servidor compatible con OpenAI de mentira: cada petición recibe la siguiente respuesta de la lista.
async function fakeServer(replies) {
  const seen = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      seen.push({ url: req.url, auth: req.headers.authorization, body: JSON.parse(body) });
      const [status, payload] = replies.shift() ?? [500, { error: 'sin más respuestas' }];
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(payload));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  process.env.LLM_BASE_URL = `http://127.0.0.1:${server.address().port}/v1`;
  return { seen, close: () => new Promise((r) => server.close(r)) };
}

const answer = { choices: [{ message: { content: 'Abrimos de 8 a 14.' } }], usage: { prompt_tokens: 50, completion_tokens: 8 } };

test('la respuesta empieza con el pensamiento vacío, para que el modelo conteste sin pensar', async () => {
  const srv = await fakeServer([[200, answer]]);
  try {
    const out = await complete([{ role: 'user', content: '¿Abrís el domingo?' }], { numPredict: 160 });
    assert.equal(out.content, 'Abrimos de 8 a 14.');
    assert.equal(out.tokens_in, 50);
    assert.equal(out.tokens_out, 8);
    const sent = srv.seen[0];
    assert.equal(sent.url, '/v1/chat/completions');
    assert.match(sent.auth, /^Bearer /);
    assert.equal(sent.body.max_tokens, 160);
    assert.deepEqual(sent.body.messages.at(-1), { role: 'assistant', content: '<think>\n\n</think>\n\n' });
  } finally {
    await srv.close();
  }
});

test('con el contexto lleno lo intenta una vez más', async () => {
  const srv = await fakeServer([[400, { error: 'Context size has been exceeded.' }], [200, answer]]);
  try {
    const out = await complete([{ role: 'user', content: 'hola' }]);
    assert.equal(out.content, 'Abrimos de 8 a 14.');
    assert.equal(srv.seen.length, 2);
  } finally {
    await srv.close();
  }
});

test('si falla dos veces da un error claro, que el llamador cambia por el plan B', async () => {
  const srv = await fakeServer([[500, { error: 'busy' }], [500, { error: 'busy' }]]);
  try {
    await assert.rejects(complete([{ role: 'user', content: 'hola' }]), /modelo 500/);
    assert.equal(srv.seen.length, 2);
  } finally {
    await srv.close();
  }
});

test('un 400 que no es de contexto no se repite', async () => {
  const srv = await fakeServer([[400, { error: 'model not found' }]]);
  try {
    await assert.rejects(complete([{ role: 'user', content: 'hola' }]), /modelo 400/);
    assert.equal(srv.seen.length, 1);
  } finally {
    await srv.close();
  }
});

test('los embeddings se piden con el prefijo que manda quien llama', async () => {
  const srv = await fakeServer([[200, { data: [{ embedding: [0.1, 0.2, 0.3] }] }]]);
  try {
    const out = await embed('search_query: tarta de queso');
    assert.deepEqual(out.vector, [0.1, 0.2, 0.3]);
    assert.equal(srv.seen[0].url, '/v1/embeddings');
    assert.equal(srv.seen[0].body.input, 'search_query: tarta de queso');
  } finally {
    await srv.close();
  }
});
