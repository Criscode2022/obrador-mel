// Cliente del modelo local (API compatible con OpenAI, por defecto Model Guard en 127.0.0.1:18090):
// chat con Pack of Pups (exact) y embeddings para la búsqueda. Ningún dato sale de la máquina.
// Si el modelo no responde, quien llama tiene su plan B: la búsqueda sigue por palabras y la
// respuesta se da con el texto de la fuente.
import { readEnv } from './config.mjs';

export function llmBase() {
  return (readEnv().LLM_BASE_URL || 'http://127.0.0.1:18090/v1').replace(/\/$/, '');
}

export function chatModel() {
  return readEnv().LLM_CHAT_MODEL || 'pack-of-pups-exact';
}

export function embedModel() {
  return readEnv().LLM_EMBED_MODEL || 'text-embedding-nomic-embed-text-v1.5';
}

function headers() {
  // Model Guard y los servidores locales compatibles con OpenAI aceptan cualquier token;
  // en /v1/* no se envían cabeceras de control ni Origin.
  return { 'content-type': 'application/json', authorization: `Bearer ${readEnv().LLM_API_KEY || 'local'}` };
}

// El servidor local comparte el contexto (32k) y encola peticiones de una en una (-np 1). Si está
// ocupado o el contexto se llena, contesta 400, 429, 500 o 503: vale la pena un segundo intento, no más.
function retryable(status, detail) {
  return status === 429 || status >= 500 || (status === 400 && /context (?:size|length)|exceed/i.test(detail));
}

async function post(urlPath, body, { signal, what }) {
  for (let attempt = 1; ; attempt++) {
    const res = await fetch(`${llmBase()}${urlPath}`, { method: 'POST', headers: headers(), body: JSON.stringify(body), signal });
    if (res.ok) return res.json();
    const detail = (await res.text()).slice(0, 240);
    if (attempt === 1 && retryable(res.status, detail)) {
      await new Promise((r) => setTimeout(r, 500));
      continue;
    }
    throw new Error(`${what} ${res.status}: ${detail}`);
  }
}

export async function embed(text, { timeoutMs = 20000 } = {}) {
  const model = embedModel();
  try {
    const data = await post('/embeddings', { model, input: text }, { signal: AbortSignal.timeout(timeoutMs), what: 'embeddings' });
    const vector = data.data?.[0]?.embedding;
    if (!Array.isArray(vector) || !vector.length) throw new Error('embeddings: el modelo no devolvió ningún vector');
    return { model, vector };
  } catch (err) {
    if (err?.name === 'TimeoutError' || err?.name === 'AbortError') throw new Error(`embeddings: sin respuesta en ${timeoutMs} ms`);
    throw err;
  }
}

// Respuesta de varias frases. Desactiva el razonamiento con `chat_template_kwargs` para contestar rápido
// sin consumir `max_tokens` en pensamiento; el plazo por defecto (60 s) deja margen para la cola (-np 1),
// y quien llama puede acortarlo si tiene una respuesta determinista de reserva.
// -> { model, content, tokens_in, tokens_out, ms }
export async function complete(messages, { numPredict = 220, temperature = 0.2, timeoutMs = 60000 } = {}) {
  const model = chatModel();
  const t0 = Date.now();
  try {
    const data = await post('/chat/completions', {
      model,
      stream: false,
      messages,
      temperature,
      top_p: 0.9,
      max_tokens: numPredict,
      chat_template_kwargs: { enable_thinking: false },
    }, { signal: AbortSignal.timeout(timeoutMs), what: 'modelo' });
    return {
      model,
      content: String(data.choices?.[0]?.message?.content || '').trim(),
      tokens_in: Number(data.usage?.prompt_tokens || 0),
      tokens_out: Number(data.usage?.completion_tokens || 0),
      ms: Date.now() - t0,
    };
  } catch (err) {
    if (err?.name === 'TimeoutError' || err?.name === 'AbortError') throw new Error(`modelo: sin respuesta en ${timeoutMs} ms`);
    throw err;
  }
}

// El modelo del chat está siempre cargado en Model Guard; el de los embeddings se carga en su primer
// uso. Pedir un embedding mientras la persona escribe hace que la primera pregunta no lo espere.
export async function warmModels() {
  await embed('x', { timeoutMs: 120_000 }).catch(() => {});
}
