import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { chatModel, complete, embed, embedModel, llmBase } from './llm.mjs';

function withEnv(overrides, fn) {
  const saved = {};
  for (const [k, v] of Object.entries(overrides)) {
    saved[k] = Object.hasOwn(process.env, k) ? process.env[k] : undefined;
    process.env[k] = v;
  }
  const restore = () => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  };
  return Promise.resolve().then(fn).finally(restore);
}

// Un servidor compatible con OpenAI de mentira: cada petición recibe la siguiente respuesta de la lista.
async function fakeServer(replies) {
  const seen = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      seen.push({ url: req.url, auth: req.headers.authorization, headers: req.headers, body: JSON.parse(body) });
      const entry = replies.shift() ?? [500, { error: 'sin más respuestas' }];
      const [status, payload, delayMs = 0] = entry;
      const send = () => {
        if (res.writableEnded || res.destroyed) return;
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(payload));
      };
      if (delayMs > 0) setTimeout(send, delayMs).unref();
      else send();
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${server.address().port}/v1`;
  return { baseUrl, seen, close: () => new Promise((r) => server.close(r)) };
}

const answer = { choices: [{ message: { content: 'Abrimos de 8 a 14.' } }], usage: { prompt_tokens: 50, completion_tokens: 8 } };

test('por defecto apunta a Model Guard con pack-of-pups-exact y nomic-embed-text v1.5', async () => {
  await withEnv({ LLM_BASE_URL: '', LLM_CHAT_MODEL: '', LLM_EMBED_MODEL: '' }, () => {
    assert.equal(llmBase(), 'http://127.0.0.1:18090/v1');
    assert.equal(chatModel(), 'pack-of-pups-exact');
    assert.equal(embedModel(), 'text-embedding-nomic-embed-text-v1.5');
  });
});

test('desactiva el pensamiento con chat_template_kwargs y no envía cabeceras de control ni prefill', async () => {
  const srv = await fakeServer([[200, answer]]);
  try {
    await withEnv({ LLM_BASE_URL: srv.baseUrl, LLM_CHAT_MODEL: '' }, async () => {
      const out = await complete([{ role: 'user', content: '¿Abrís el domingo?' }], { numPredict: 160 });
      assert.equal(out.model, 'pack-of-pups-exact');
      assert.equal(out.content, 'Abrimos de 8 a 14.');
      assert.equal(out.tokens_in, 50);
      assert.equal(out.tokens_out, 8);
      const sent = srv.seen[0];
      assert.equal(sent.url, '/v1/chat/completions');
      assert.match(sent.auth, /^Bearer /);
      assert.equal(sent.headers['x-model-guard'], undefined);
      assert.equal(sent.headers.origin, undefined);
      assert.equal(sent.body.model, 'pack-of-pups-exact');
      assert.equal(sent.body.max_tokens, 160);
      assert.deepEqual(sent.body.chat_template_kwargs, { enable_thinking: false });
      assert.deepEqual(sent.body.messages, [{ role: 'user', content: '¿Abrís el domingo?' }]);
    });
  } finally {
    await srv.close();
  }
});

test('con el contexto lleno lo intenta una vez más', async () => {
  const srv = await fakeServer([[400, { error: 'Context size has been exceeded.' }], [200, answer]]);
  try {
    await withEnv({ LLM_BASE_URL: srv.baseUrl }, async () => {
      const out = await complete([{ role: 'user', content: 'hola' }]);
      assert.equal(out.content, 'Abrimos de 8 a 14.');
      assert.equal(srv.seen.length, 2);
    });
  } finally {
    await srv.close();
  }
});

test('si falla dos veces da un error claro, que el llamador cambia por el plan B', async () => {
  const srv = await fakeServer([[500, { error: 'busy' }], [500, { error: 'busy' }]]);
  try {
    await withEnv({ LLM_BASE_URL: srv.baseUrl }, async () => {
      await assert.rejects(complete([{ role: 'user', content: 'hola' }]), /modelo 500/);
      assert.equal(srv.seen.length, 2);
    });
  } finally {
    await srv.close();
  }
});

test('un 400 que no es de contexto no se repite', async () => {
  const srv = await fakeServer([[400, { error: 'model not found' }]]);
  try {
    await withEnv({ LLM_BASE_URL: srv.baseUrl }, async () => {
      await assert.rejects(complete([{ role: 'user', content: 'hola' }]), /modelo 400/);
      assert.equal(srv.seen.length, 1);
    });
  } finally {
    await srv.close();
  }
});

test('si el servidor tarda más que el límite corta con un error claro', async () => {
  const srv = await fakeServer([[200, answer, 200]]);
  try {
    await withEnv({ LLM_BASE_URL: srv.baseUrl }, async () => {
      await assert.rejects(complete([{ role: 'user', content: 'hola' }], { timeoutMs: 40 }), /modelo: sin respuesta en 40 ms/);
    });
  } finally {
    await srv.close();
  }
});

test('los embeddings se piden con el prefijo que manda quien llama', async () => {
  const srv = await fakeServer([[200, { data: [{ embedding: [0.1, 0.2, 0.3] }] }]]);
  try {
    await withEnv({ LLM_BASE_URL: srv.baseUrl }, async () => {
      const out = await embed('search_query: tarta de queso');
      assert.deepEqual(out.vector, [0.1, 0.2, 0.3]);
      assert.equal(srv.seen[0].url, '/v1/embeddings');
      assert.equal(srv.seen[0].body.input, 'search_query: tarta de queso');
    });
  } finally {
    await srv.close();
  }
});
