// Conocimiento de cada negocio: trozos del catálogo y de kb/*.md en Qdrant (colección
// kb_<slug>), búsqueda híbrida (embeddings + palabras) y respuesta con el modelo local
// sin salirse del contexto. Si el modelo falla, se pasa de contexto o inventa un precio o una
// hora, se responde con el texto del propio trozo: la respuesta nunca vale más que sus fuentes.
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { readEnv, root } from '../config.mjs';
import { complete as modelComplete, embed, embedModel } from '../llm.mjs';
import { withLock } from '../lock.mjs';
import { dayRanges, nowMinutes, rangesLabel, todayYmd } from './avail.mjs';
import { getBusiness } from './store.mjs';
import { normalize, searchStem, singular } from './text.mjs';

const QDRANT = () => (readEnv().QDRANT_URL || 'http://127.0.0.1:56333').replace(/\/$/, '');
// KB_PREFIX deja que un motor de pruebas use sus propias colecciones y no toque las de desarrollo.
const prefix = () => {
  const p = readEnv().KB_PREFIX || '';
  return /^[a-z0-9_]{1,40}$/.test(p) ? p : 'kb_';
};
export const collectionOf = (slug) => `${prefix()}${String(slug).replace(/-/g, '_')}`;

// Plazos dentro de una conversación. Sumados (embedding + Qdrant + respuesta) quedan por debajo de los 26 s que
// suele cortar un proxy público: si algo no llega a tiempo, la búsqueda sigue por palabras y la respuesta sale
// de la fuente.
const EMBED_MS = 6000;
const QDRANT_MS = 3000;
const ANSWER_MS = 14000;

// Cortacircuitos: tras un fallo, no se vuelve a esperar a ese servicio hasta pasado un rato. Con el modelo colgado,
// la primera pregunta paga el plazo; las siguientes contestan al momento con el plan B.
function breaker(coolMs) {
  let until = 0;
  return {
    open: () => Date.now() < until,
    trip: () => { until = Date.now() + coolMs; },
    reset: () => { until = 0; },
  };
}
const embedBreaker = breaker(30000);
const chatBreaker = breaker(45000);
export function resetBreakers() {
  embedBreaker.reset();
  chatBreaker.reset();
}
const DAY_ES = { mon: 'lunes', tue: 'martes', wed: 'miércoles', thu: 'jueves', fri: 'viernes', sat: 'sábado', sun: 'domingo' };
const ALLERGEN_ES = {
  gluten: 'gluten', crustaceos: 'crustáceos', huevos: 'huevo', pescado: 'pescado', cacahuetes: 'cacahuetes', soja: 'soja',
  lacteos: 'lácteos', frutos_secos: 'frutos secos', apio: 'apio', mostaza: 'mostaza', sesamo: 'sésamo', sulfitos: 'sulfitos',
  altramuces: 'altramuces', moluscos: 'moluscos',
};

const STOP = new Set(('de la el en y a los se del las un por con no una su para es al lo como mas pero sus le ya o este si '
  + 'porque esta entre cuando muy sin sobre ser tiene tambien me hasta hay donde quien desde todo nos durante todos uno les ni '
  + 'contra otros ese eso ante ellos e esto mi antes algunos unos yo otro otras otra tanto esa estos mucho quienes nada muchos '
  + 'cual poco ella estar estas algunas algo nosotros hola buenas gracias favor quiero queria puedo podeis teneis tienen vuestro '
  + 'vuestra que qué cuanto cuantos cuanta como donde cuando abris vale cuesta tenemos vuestros vuestras os vosotros ustedes '
  + 'podria podrian saber dime decirme digame ola grazas quero teñen'
  // «¿Se puede…?»: el verbo «poder» no dice de qué va la pregunta («puedo» ya estaba).
  + ' puede pueden puedes podemos').split(' '));

// Palabras que el cliente usa y el local no escribe: se añaden a la consulta para la búsqueda por palabras.
const SYNONYMS = {
  mascota: ['perro'], gato: ['perro', 'mascota'], animal: ['perro'], nino: ['trona', 'infantil'], bebe: ['trona'], pequeno: ['trona'],
  pagar: ['pago', 'tarjeta', 'bizum'], efectivo: ['pago'], movil: ['bizum', 'pago'], contactless: ['pago'],
  coche: ['aparcamiento', 'transporte'], aparcar: ['aparcamiento'], parking: ['aparcamiento'], estacionar: ['aparcamiento'], bus: ['autobus'],
  enchufe: ['wifi'], ordenador: ['portatil', 'trabajar'], portatil: ['trabajar', 'wifi'], internet: ['wifi'],
  cumple: ['cumpleanos', 'celebracion'], cumpleanos: ['celebracion'], celebrar: ['celebracion'], fiesta: ['celebracion', 'evento'],
  regalo: ['tarjeta', 'regalo'], bono: ['bono'], empresa: ['catering', 'factura'], oficina: ['catering'],
  silla: ['accesibilidad', 'trona'], minusvalido: ['accesibilidad'], discapacidad: ['accesibilidad'], rampa: ['accesibilidad'],
  vegetariano: ['vegano'], intolerancia: ['alergeno'], alergia: ['alergeno'], alergico: ['alergeno'], celiaco: ['gluten'],
  cancelar: ['cancelacion'], anular: ['cancelacion'], devolver: ['devolucion'], propina: ['propina'], trabajo: ['empleo'],
  curriculum: ['empleo'], cv: ['empleo'], domicilio: ['envio'], envio: ['domicilio'], llevar: ['recoger', 'traer'], encargo: ['encargos'],
  tarde: ['horario'], temprano: ['horario'], festivo: ['horario'], domingo: ['horario'], sabado: ['horario'],
  // Cómo lo dice quien pregunta → cómo lo escribe el local.
  tarjeta: ['pago'], aceptar: ['pago'], aceptais: ['pago'], cobrar: ['pago'], cobrais: ['pago'],
  dejado: ['perdido', 'olvidado'], olvidado: ['perdido'], olvide: ['perdido'], perdi: ['perdido'], deje: ['perdido', 'olvidado'],
  casa: ['domicilio'], hijo: ['menor', 'nino', 'infantil'], hija: ['menor', 'nino', 'infantil'], crio: ['nino', 'infantil'],
  traer: ['traer', 'llevar'], tardar: ['tiempo', 'preparacion', 'plazo'], tardais: ['tiempo', 'preparacion', 'plazo'],
  tiempo: ['plazo', 'antelacion'], antelacion: ['plazo'], faltar: ['cancelacion'],
};

// Los sinónimos también se encuentran por la raíz: «aceptan» llega a «aceptar».
const SYNONYM_BY_STEM = new Map();
for (const [word, list] of Object.entries(SYNONYMS)) {
  const key = searchStem(word);
  SYNONYM_BY_STEM.set(key, [...new Set([...(SYNONYM_BY_STEM.get(key) ?? []), ...list])]);
}

// Palabras con contenido, en singular (para los sinónimos) y su raíz (para comparar con los documentos).
const contentWords = (text) => normalize(text).replace(/[^a-z0-9 ]+/g, ' ').split(' ')
  .filter((w) => w.length > 1 && !STOP.has(w)).map(singular);
const contentTokens = (text) => contentWords(text).map(searchStem);

// Lo que el cliente dice con varias palabras y el documento con otra: se añade a la consulta.
const PHRASES = [
  [/\bno (?:puedo|podemos|podre|podremos|voy a poder|vamos a poder) (?:ir|venir|asistir|acudir)\b|\bno me presento\b|\bfalto a\b/, ['cancelacion', 'cancelar']],
  [/\b(?:llego|llegamos|llegar|llegue|voy|vamos) (?:\w+ ){0,3}tarde\b|\bme retraso\b|\bnos retrasamos\b/, ['tarde', 'retraso', 'tolerancia']],
  [/\bcon cuant[oa] (?:tiempo|antelacion)\b|\bcuant[oa] (?:tiempo|antelacion) (?:antes|hay que|tengo que|se necesita|hace falta)\b/, ['plazo', 'antelacion']],
];
// Todas las palabras de una consulta: las suyas, sus sinónimos y lo que añaden las frases hechas. Ya en raíz.
function queryTokens(query) {
  const words = [...new Set(contentWords(query))];
  const flat = normalize(query).replace(/[^a-z0-9 ]+/g, ' ');
  const extra = [
    ...words.flatMap((w) => SYNONYMS[w] ?? SYNONYM_BY_STEM.get(searchStem(w)) ?? []),
    ...PHRASES.filter(([re]) => re.test(flat)).flatMap(([, add]) => add),
  ];
  const base = [...new Set(words.map(searchStem))];
  return { base, all: [...new Set([...base, ...extra.flatMap(contentTokens)])] };
}

function pointId(slug, source, heading) {
  const hex = createHash('sha256').update(`${slug}:${source}:${heading}`).digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

export function factsText(business) {
  const week = Object.keys(DAY_ES).map((d) => {
    const label = rangesLabel((business.hours[d] ?? []).map(([a, b]) => [Number(a.slice(0, 2)) * 60 + Number(a.slice(3)), Number(b.slice(0, 2)) * 60 + Number(b.slice(3))]));
    return `${DAY_ES[d]}: ${label ?? 'cerrado'}`;
  }).join('; ');
  const where = business.address ? ` en ${business.address}` : '';
  const tel = business.phone ? ` Teléfono ${business.phone}.` : '';
  const mail = business.email ? ` Correo ${business.email}.` : '';
  const hours = Object.values(business.hours ?? {}).some((r) => r?.length) ? ` Horario: ${week}.` : '';
  return `${business.name} (${business.label})${where}.${tel}${mail}${hours}`;
}

// Huella de un trozo: cambia si cambia su texto o el modelo de embeddings, y entonces se vuelve a embeber.
const chunkHash = (model, c) => createHash('sha256').update(`${model}\n${c.title}\n${c.heading}\n${c.text}`).digest('hex').slice(0, 16);

// Lo calculado sobre los datos de un negocio dura lo que duren esos datos: cuando el motor recarga datasets/
// (alguien editó un documento), `business` es otro objeto y los trozos y su índice de palabras se rehacen.
const built = new WeakMap();

// Todos los trozos de un negocio: perfil, documentos (una sección = un trozo) y catálogo.
export function chunksOf(slug) {
  const found = getBusiness(slug);
  if (!found) return [];
  let chunks = built.get(found.business);
  if (!chunks) {
    const model = embedModel();
    chunks = buildChunks(slug, found).map((c) => ({ ...c, h: chunkHash(model, c) }));
    built.set(found.business, chunks);
  }
  return chunks;
}

function buildChunks(slug, found) {
  const { business, catalog } = found;
  const chunks = [{
    id: pointId(slug, 'perfil', 'Datos del local'),
    source: 'perfil.json',
    title: 'Datos del local',
    heading: 'Datos del local',
    kind: 'perfil',
    text: factsText(business),
  }];
  for (const doc of business.kb) {
    for (const section of doc.sections) {
      chunks.push({
        id: pointId(slug, doc.file, section.heading),
        source: doc.file,
        title: doc.title,
        heading: section.heading,
        kind: 'doc',
        text: section.text,
      });
    }
  }
  for (const item of catalog.items) {
    const cat = catalog.categories.find((c) => c.id === item.category)?.name ?? '';
    const bits = [
      `${item.name} (${cat}).`,
      item.description ?? '',
      `Precio: ${(item.price_cents / 100).toFixed(2).replace('.', ',')} euros${item.price_from ? ' (desde)' : ''}.`,
      item.duration ? `Duración: ${item.duration} minutos.` : '',
      item.tags.length ? `Apto: ${item.tags.map((t) => t.replace(/_/g, ' ')).join(', ')}.` : '',
      item.contains.length ? `Alérgenos: ${item.contains.map((a) => ALLERGEN_ES[a] ?? a).join(', ')}.` : 'Alérgenos: ninguno declarado.',
      item.note ?? '',
    ].filter(Boolean);
    chunks.push({
      id: pointId(slug, 'catalogo.json', item.id),
      source: 'catalogo.json',
      title: 'Carta y catálogo',
      heading: item.name,
      kind: 'item',
      text: bits.join(' '),
    });
  }
  return chunks;
}

// ------------------------------------------------------------------------------ ingesta

async function qdrant(method, urlPath, body, ms = QDRANT_MS) {
  const res = await fetch(`${QDRANT()}${urlPath}`, {
    method,
    headers: { 'content-type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(ms),
  });
  return res;
}

// -> true si la colección se ha creado (o recreado porque cambió el tamaño del vector).
async function ensureCollection(name, size) {
  const got = await qdrant('GET', `/collections/${name}`, null, 10000);
  if (got.ok) {
    const data = await got.json();
    const existing = data.result?.config?.params?.vectors?.size;
    if (existing === size) return false;
    if (existing) await qdrant('DELETE', `/collections/${name}`, null, 10000);
  }
  const res = await qdrant('PUT', `/collections/${name}`, { vectors: { size, distance: 'Cosine' } }, 10000);
  if (!res.ok) throw new Error(`qdrant create ${res.status}: ${(await res.text()).slice(0, 200)}`);
  return true;
}

// Lo que hay guardado: id del punto -> huella. null si la colección no existe.
async function storedHashes(name) {
  const got = await qdrant('GET', `/collections/${name}`, null, 10000);
  if (!got.ok) return null;
  const out = new Map();
  let offset = null;
  for (let page = 0; page < 50; page += 1) {
    const res = await qdrant('POST', `/collections/${name}/points/scroll`, { limit: 500, with_payload: ['h'], with_vector: false, ...(offset ? { offset } : {}) }, 10000);
    if (!res.ok) throw new Error(`qdrant scroll ${res.status}`);
    const data = (await res.json()).result ?? {};
    for (const p of data.points ?? []) out.set(p.id, p.payload?.h ?? null);
    offset = data.next_page_offset ?? null;
    if (!offset) break;
  }
  return out;
}

// Deja la colección de un negocio igual que sus datos: embebe solo los trozos nuevos o cambiados y borra los
// que ya no existen. Idempotente (ids estables); con `full` lo rehace todo. De uno en uno por negocio.
export function syncBusiness(slug, { full = false } = {}) {
  return withLock(`kb:${slug}`, async () => {
    const chunks = chunksOf(slug);
    if (!chunks.length) throw new Error(`negocio desconocido: ${slug}`);
    const name = collectionOf(slug);
    const stored = full ? null : await storedHashes(name);
    const embedAll = async (list) => {
      const points = [];
      for (const c of list) {
        const { vector } = await embed(`search_document: ${c.title} — ${c.heading}\n${c.text}`);
        points.push({ id: c.id, vector, payload: { slug, source: c.source, title: c.title, heading: c.heading, kind: c.kind, text: c.text, h: c.h } });
      }
      return points;
    };
    let stale = stored ? chunks.filter((c) => stored.get(c.id) !== c.h) : chunks;
    let points = await embedAll(stale);
    let dim = points[0]?.vector.length ?? null;
    if (points.length && await ensureCollection(name, dim) && stale.length < chunks.length) {
      // La colección era de otro tamaño de vector y se ha recreado vacía: hay que guardarlo todo.
      stale = chunks;
      points = await embedAll(chunks);
      dim = points[0].vector.length;
    }
    for (let i = 0; i < points.length; i += 100) {
      const res = await qdrant('PUT', `/collections/${name}/points?wait=true`, { points: points.slice(i, i + 100) }, 30000);
      if (!res.ok) throw new Error(`qdrant upsert ${res.status}: ${(await res.text()).slice(0, 200)}`);
    }
    const ids = new Set(chunks.map((c) => c.id));
    const orphans = stored ? [...stored.keys()].filter((id) => !ids.has(id)) : [];
    if (orphans.length) {
      const res = await qdrant('POST', `/collections/${name}/points/delete?wait=true`, { points: orphans }, 30000);
      if (!res.ok) throw new Error(`qdrant delete ${res.status}`);
    }
    return { slug, collection: name, chunks: chunks.length, embedded: points.length, removed: orphans.length, dim, model: embedModel() };
  });
}

// Embebe y guarda todos los trozos de un negocio, aunque ya estuvieran.
export const ingestBusiness = (slug) => syncBusiness(slug, { full: true });

const synced = new Map(); // slug -> { chunks, ready }
// La primera consulta tras arrancar, o tras cambiar los datos, pone la colección al día EN SEGUNDO PLANO: la
// conversación no espera a que termine. Mientras tanto se busca con lo que haya; si no hay nada, por palabras.
// -> true si la colección ya está al día con los datos cargados.
export function ensureIngested(slug) {
  const chunks = chunksOf(slug);
  if (!chunks.length) return false;
  const cur = synced.get(slug);
  if (cur?.chunks === chunks) return cur.ready;
  const entry = { chunks, ready: false };
  synced.set(slug, entry);
  syncBusiness(slug).then((out) => {
    entry.ready = true;
    if (out.embedded || out.removed) process.stdout.write(`${new Date().toISOString()} kb ${slug}: ${out.embedded} trozos embebidos, ${out.removed} retirados\n`);
  }).catch((err) => {
    process.stdout.write(`${new Date().toISOString()} kb ${slug}: no se pudo poner al día (${err instanceof Error ? err.message : err})\n`);
    // Se reintenta en la siguiente consulta, pasado un minuto.
    setTimeout(() => { if (synced.get(slug) === entry) synced.delete(slug); }, 60000).unref();
  });
  return false;
}

// ---------------------------------------------------------------------------- búsqueda

// Por conjunto de trozos, no por su número: si se edita un documento sin añadir secciones, el índice se rehace.
const idfCache = new WeakMap();
function idfFor(slug, chunks) {
  const key = chunks;
  if (idfCache.has(key)) return idfCache.get(key);
  const df = new Map();
  const docs = chunks.map((c) => new Set(contentTokens(`${c.title} ${c.heading} ${c.heading} ${c.text}`)));
  for (const set of docs) for (const t of set) df.set(t, (df.get(t) ?? 0) + 1);
  const n = chunks.length;
  const idf = (t) => Math.log(1 + n / (1 + (df.get(t) ?? 0)));
  const out = { idf, docs, max: Math.log(1 + n) };
  idfCache.set(key, out);
  return out;
}

export function lexical(slug, chunks, query) {
  const { base, all: q } = queryTokens(query);
  const { idf, docs, max } = idfFor(slug, chunks);
  const denom = base.reduce((s, t) => s + (docs.some((d) => d.has(t)) ? idf(t) : max), 0) || 1;
  return chunks.map((c, i) => {
    let hit = 0;
    for (const t of q) if (docs[i].has(t)) hit += idf(t);
    // Un token que aparece en el título de la sección pesa más.
    const head = new Set(contentTokens(c.heading));
    for (const t of q) if (head.has(t)) hit += idf(t) * 0.5;
    return Math.min(1, hit / denom);
  });
}

// El coseno de TODOS los trozos del negocio con la consulta (son pocos cientos): hace falta el conjunto entero
// para saber cuánto destaca cada uno.
async function vectorHits(slug, query, limit = 1000) {
  ensureIngested(slug);
  if (embedBreaker.open()) throw new Error('embeddings en pausa tras un fallo');
  let vector;
  try {
    ({ vector } = await embed(`search_query: ${query}`, { timeoutMs: EMBED_MS }));
    embedBreaker.reset();
  } catch (err) {
    embedBreaker.trip();
    throw err;
  }
  const name = collectionOf(slug);
  let res = await qdrant('POST', `/collections/${name}/points/query`, { query: vector, limit, with_payload: false });
  if (res.ok) return ((await res.json()).result?.points ?? []);
  res = await qdrant('POST', `/collections/${name}/points/search`, { vector, limit, with_payload: false });
  if (!res.ok) throw new Error(`qdrant search ${res.status}`);
  return ((await res.json()).result ?? []);
}

// Mezcla de palabras y embeddings. El coseno de nomic-embed-text con texto en castellano o gallego apenas se
// mueve (0,55–0,65 para casi cualquier trozo, y la media cambia con cada pregunta), así que su valor absoluto no
// dice nada: lo que cuenta es cuánto DESTACA un trozo sobre los demás para esa pregunta, en desviaciones típicas.
// Con z ≤ 1 no suma; con z ≥ 5 suma el máximo. Medido con evals/busqueda (scripts/eval-busqueda.mjs).
const W_LEXICAL = 0.6;
const W_VECTOR = 0.4;
const Z_FROM = 1;
const Z_SPAN = 4;

// -> { hits: [{ ...chunk, lexical, cosine, z, score }], degraded, why?, ms }
export async function retrieve(slug, query, { k = 4 } = {}) {
  const t0 = Date.now();
  const chunks = chunksOf(slug);
  const lex = lexical(slug, chunks, query);
  const cos = new Map();
  let degraded = false;
  let why = '';
  try {
    for (const p of await vectorHits(slug, query, Math.min(1000, Math.max(8, chunks.length)))) cos.set(p.id, Number(p.score || 0));
    // Una colección vacía o de otros datos no aporta nada: se cuenta como búsqueda por palabras.
    if (!chunks.some((c) => cos.has(c.id))) {
      degraded = true;
      why = 'la colección no tiene estos trozos todavía';
    }
  } catch (err) {
    degraded = true;
    why = err instanceof Error ? err.message : String(err);
  }
  const known = chunks.filter((c) => cos.has(c.id)).map((c) => cos.get(c.id));
  const mean = known.reduce((a, b) => a + b, 0) / (known.length || 1);
  const sd = Math.sqrt(known.reduce((a, b) => a + (b - mean) ** 2, 0) / (known.length || 1)) || 1;
  const hits = chunks.map((c, i) => {
    const cosine = cos.get(c.id) ?? 0;
    const z = cos.has(c.id) && known.length > 3 ? (cosine - mean) / sd : 0;
    const stands = Math.max(0, Math.min(1, (z - Z_FROM) / Z_SPAN));
    const score = degraded ? lex[i] : W_LEXICAL * lex[i] + W_VECTOR * stands;
    return { ...c, lexical: Number(lex[i].toFixed(3)), cosine: Number(cosine.toFixed(3)), z: Number(z.toFixed(2)), score: Number(score.toFixed(3)) };
  }).sort((a, b) => b.score - a.score).slice(0, k);
  return { hits, degraded, ...(why ? { why } : {}), ms: Date.now() - t0 };
}

// ---------------------------------------------------------------------------- respuesta

// Por debajo de esto, ningún trozo habla de lo que se pregunta: no se llama al modelo y pasa a una persona.
export const NO_DATA_SCORE = 0.25;
// Buscando solo por palabras (sin embeddings) y sin modelo que juzgue si el trozo contesta, hace falta más
// coincidencia para dar el texto de una sección por respuesta: por debajo, se pasa a una persona.
export const ANSWERABLE_LEXICAL = 0.45;

const PROMPT_FILE = 'negocio.md';
const PROMPT_LANG = { es: 'castellano', gl: 'gallego' };

function promptFor(biz, lang, now) {
  const tpl = fs.readFileSync(path.join(root, 'prompts', PROMPT_FILE), 'utf8');
  const ymd = todayYmd(now);
  const day = new Intl.DateTimeFormat('es-ES', { timeZone: 'Europe/Madrid', weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', hour: '2-digit', minute: '2-digit' }).format(now);
  const ranges = dayRanges(biz, ymd);
  const open = ranges.some(([a, b]) => nowMinutes(now) >= a && nowMinutes(now) < b);
  const hasHours = Object.values(biz.hours ?? {}).some((r) => r?.length);
  const today = !hasHours ? '' : ranges.length ? `Hoy el local abre ${rangesLabel(ranges)}${open ? ' y ahora está abierto' : ' y ahora está cerrado'}.` : 'Hoy el local está cerrado.';
  return tpl
    .replaceAll('{{NEGOCIO}}', biz.name)
    .replaceAll('{{TIPO}}', biz.label.toLowerCase())
    .replaceAll('{{TONO}}', biz.assistant?.tone ?? 'cercano y claro')
    .replaceAll('{{IDIOMA}}', PROMPT_LANG[lang] ?? 'castellano')
    .replaceAll('{{AHORA}}', `Ahora es ${day} (hora de Madrid). ${today}`.trim());
}

export function promptSha() {
  return createHash('sha256').update(fs.readFileSync(path.join(root, 'prompts', PROMPT_FILE), 'utf8')).digest('hex').slice(0, 12);
}

// Importes y horas de una respuesta que no estén en el contexto: señal de invención.
export function unsupportedFacts(answer, context) {
  const ctx = normalize(context).replace(/\s+/g, ' ');
  const bad = [];
  for (const m of String(answer).matchAll(/(\d+(?:[.,]\d{1,2})?)\s*(?:€|euros?)/gi)) {
    const n = m[1].replace(',', '.');
    const variants = [n, Number(n).toFixed(2), Number(n).toFixed(2).replace('.', ','), n.replace('.', ',')];
    const pattern = variants.map((v) => v.replace('.', '[.,]')).join('|');
    if (!new RegExp(`(?<![\\d.,])(?:${pattern})(?:\\s*(?:€|euros?|eur))?(?![\\d])`).test(ctx)) bad.push(m[0]);
  }
  // Plazos y duraciones («48 horas», «cuatro días», «75 minutos»): tienen que estar en el contexto.
  const WORDS = { un: 1, una: 1, dos: 2, tres: 3, cuatro: 4, cinco: 5, seis: 6, siete: 7, ocho: 8, nueve: 9, diez: 10, quince: 15, veinte: 20 };
  const unit = (u) => (u.startsWith('hora') ? 'hora' : u.startsWith('minuto') ? 'minuto' : u.startsWith('dia') ? 'dia' : u.startsWith('semana') ? 'semana' : 'mes');
  const asQty = (text) => {
    const out = new Set();
    for (const m of normalize(text).matchAll(/\b(\d{1,3}|un|una|dos|tres|cuatro|cinco|seis|siete|ocho|nueve|diez|quince|veinte)\s+(minutos?|horas?|dias?|semanas?|mes(?:es)?)\b/g)) {
      out.add(`${/^\d/.test(m[1]) ? Number(m[1]) : WORDS[m[1]]} ${unit(m[2])}`);
    }
    return out;
  };
  const known = asQty(context);
  for (const q of asQty(answer)) if (!known.has(q)) bad.push(q);
  for (const m of String(answer).matchAll(/\b(\d{1,2})[:.](\d{2})\b/g)) {
    const h = Number(m[1]);
    const mm = m[2];
    const re = new RegExp(`(?<![\\d])0?${h}[:.]${mm}(?![\\d])`);
    if (!re.test(ctx)) bad.push(m[0]);
  }
  return bad;
}

const cleanAnswer = (text) => String(text)
  .replace(/<think>[\s\S]*?<\/think>/g, '')
  .replace(/^\s*(?:respuesta|answer|asistente)\s*:\s*/i, '')
  .replace(/[*_`#>]+/g, '')
  .replace(/\s*\n+\s*/g, ' ')
  .trim();

// Respuesta de reserva (sin modelo, o si el modelo se sale de las fuentes): las frases del mejor trozo que
// hablan de lo que se pregunta, en su orden. Si ninguna comparte palabras con la pregunta, las primeras.
export function excerpt(text, query = '', max = 2) {
  const sentences = (String(text).replace(/\s+/g, ' ').match(/[^.!?]+[.!?]+/g) ?? [String(text)]).map((x) => x.trim()).filter(Boolean);
  if (sentences.length <= max) return sentences.join(' ');
  const wanted = new Set(queryTokens(query).all);
  // Los sinónimos valen en los dos sentidos: quien pregunta por «aparcar» quiere la frase que dice «parking».
  const tokensOf = (x) => new Set(contentWords(x).flatMap((w) => [searchStem(w), ...(SYNONYMS[w] ?? SYNONYM_BY_STEM.get(searchStem(w)) ?? []).flatMap(contentTokens)]));
  const scored = sentences.map((x, i) => ({ i, n: [...tokensOf(x)].filter((t) => wanted.has(t)).length }));
  if (!scored.some((x) => x.n > 0)) return sentences.slice(0, max).join(' ');
  const keep = scored.sort((a, b) => b.n - a.n || a.i - b.i).slice(0, max).filter((x) => x.n > 0).map((x) => x.i).sort((a, b) => a - b);
  return keep.map((i) => sentences[i]).join(' ');
}

// -> { text, no_data, fallback, model, tokens_in, tokens_out, ms, reason, unsupported }
export async function answerFromKb({ biz, slug, text, lang = 'es', hits, history = [], now = new Date(), complete = modelComplete }) {
  const best = hits[0];
  if (!best || best.score < NO_DATA_SCORE) return { text: '', no_data: true, fallback: false, reason: 'sin contexto suficiente', ms: 0 };
  const usable = hits.filter((h) => h.score >= Math.max(NO_DATA_SCORE, best.score * 0.45)).slice(0, 4);
  const context = usable.map((h, i) => `[${i + 1}] ${h.kind === 'doc' && h.title !== h.heading ? `${h.title} — ` : ''}${h.heading}: ${h.text}`).join('\n').slice(0, 3000);
  const messages = [
    { role: 'system', content: promptFor(biz, lang, now) },
    ...history.slice(-4).map((m) => ({ role: m.role === 'user' ? 'user' : 'assistant', content: String(m.text).slice(0, 400) })),
    { role: 'user', content: `CONTEXTO:\n${context}\n\nPREGUNTA DEL CLIENTE: ${String(text).slice(0, 500)}` },
  ];
  // Sin modelo no hay quien juzgue si el trozo contesta: su texto solo se da por respuesta si coincide de verdad
  // con la pregunta. Con menos, es mejor pasarla a una persona que contestar con una sección que no viene a cuento.
  const withoutModel = (reason) => ((best.lexical ?? best.score) >= ANSWERABLE_LEXICAL
    ? { text: excerpt(best.text, text), no_data: false, fallback: true, reason, ms: 0, used: usable }
    : { text: '', no_data: true, fallback: false, reason: `${reason}; sin modelo y con poca coincidencia, pasa a una persona`, ms: 0 });
  const local = complete === modelComplete;
  if (local && chatBreaker.open()) return withoutModel('modelo en pausa tras un fallo');
  let out;
  try {
    out = await complete(messages, { numPredict: 160, temperature: 0.1, timeoutMs: ANSWER_MS });
    if (local) chatBreaker.reset();
  } catch (err) {
    if (local) chatBreaker.trip();
    return withoutModel(err instanceof Error ? err.message : String(err));
  }
  const answer = cleanAnswer(out.content);
  const base = { model: out.model, tokens_in: out.tokens_in, tokens_out: out.tokens_out, ms: out.ms, used: usable };
  const refusalLike = /^(?:lo siento|disculpa|perdona|sorry)?[, ]*(?:solo puedo ayudarte|no tengo (?:datos|informaci[oó]n|ese dato)|no puedo ayudarte|no dispongo|i (?:do not|don't|cannot|can't) (?:have|help|find)|i can only help)/i.test(answer)
    || /\bno tengo (?:datos|informaci[oó]n) (?:en el contexto|sobre)/i.test(answer);
  if (!answer || /^NO_?DATA\b/i.test(answer) || refusalLike) return { ...base, text: '', no_data: true, fallback: false, reason: 'el modelo no encontró la respuesta en el contexto' };
  const unsupported = unsupportedFacts(answer, `${context}\n${factsText(biz)}`);
  if (unsupported.length) {
    return { ...base, text: excerpt(best.text, text), no_data: false, fallback: true, reason: `datos no respaldados por el contexto: ${unsupported.join(', ')}`, unsupported };
  }
  return { ...base, text: answer.slice(0, 700), no_data: false, fallback: false, reason: 'respuesta del modelo con contexto' };
}

