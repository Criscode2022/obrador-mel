// Cliente del modelo local (Bionic, la app de LM Studio, con su API compatible con OpenAI):
// embeddings para la búsqueda y respuestas con contexto. Ningún dato sale de la máquina.
// Si el modelo no responde, quien llama tiene su plan B: la búsqueda sigue por palabras y la
// respuesta se da con el texto de la fuente.
import { readEnv } from './config.mjs';

function llmBase() {
  return (readEnv().LLM_BASE_URL || 'http://127.0.0.1:1235/v1').replace(/\/$/, '');
}

export function chatModel() {
  return readEnv().LLM_CHAT_MODEL || 'qwen4-35b-a3b-gsq-rco';
}

export function embedModel() {
  return readEnv().LLM_EMBED_MODEL || 'text-embedding-nomic-embed-text-v1.5';
}

function headers() {
  // Bionic acepta cualquier token; la cabecera solo tiene que estar.
  return { 'content-type': 'application/json', authorization: `Bearer ${readEnv().LLM_API_KEY || 'lm-studio'}` };
}

// El modelo de Bionic piensa antes de contestar y no hace caso de `enable_thinking` ni de
// `reasoning_effort`. Una respuesta que ya empieza con el pensamiento vacío hace que conteste
// enseguida: quien encarga una tarta no tiene que esperar a que el modelo piense.
const EMPTY_THOUGHT = { role: 'assistant', content: '<think>\n\n</think>\n\n' };

// Bionic comparte un contexto de 64k entre todas las peticiones a la vez. Si está lleno u
// ocupado, contesta 400, 429, 500 o 503: vale la pena un segundo intento, no más.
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
  const data = await post('/embeddings', { model, input: text }, { signal: AbortSignal.timeout(timeoutMs), what: 'embeddings' });
  const vector = data.data?.[0]?.embedding;
  if (!Array.isArray(vector) || !vector.length) throw new Error('embeddings: el modelo no devolvió ningún vector');
  return { model, vector };
}

// Respuesta de varias frases. Falla rápido: el llamador tiene una respuesta determinista de reserva.
// -> { model, content, tokens_in, tokens_out, ms }
export async function complete(messages, { numPredict = 220, temperature = 0.2, timeoutMs = 14000 } = {}) {
  const model = chatModel();
  const t0 = Date.now();
  try {
    const data = await post('/chat/completions', {
      model,
      stream: false,
      messages: [...messages, EMPTY_THOUGHT],
      temperature,
      top_p: 0.9,
      max_tokens: numPredict,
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

// El modelo del chat está siempre cargado en Bionic; el de los embeddings se carga en su primer
// uso. Pedir un embedding mientras la persona escribe hace que la primera pregunta no lo espere.
export async function warmModels() {
  await embed('x', { timeoutMs: 120_000 }).catch(() => {});
}
