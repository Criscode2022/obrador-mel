// Del texto libre («2 tartas de santiago y 1 de limón») a líneas de pedido sobre la carta real,
// y el precio. Determinista: el modelo no interviene ni decide un importe.
import { normalize, similarity, singular, toNumber } from './text.mjs';

const CONNECTORS = new Set([
  'y', 'e', 'o', 'con', 'de', 'del', 'la', 'el', 'los', 'las', 'lo', 'al', 'a', 'para', 'por', 'sin', 'en',
  'mas', 'tambien', 'ademas', 'ponme', 'pon', 'dame', 'dadme', 'quiero', 'queria', 'quisiera', 'quero',
  'quereria', 'gustaria', 'me', 'te', 'nos', 'favor', 'porfa', 'gracias', 'ola', 'hola', 'otro', 'otra',
  'otros', 'otras', 'pedido', 'pedir', 'pido', 'pedirte', 'hacer', 'recoger', 'llevar', 'recoller', 'levar', 'que',
  'unos', 'unas', 'poner', 'ponedme', 'poneme', 'si', 'vale', 'ok', 'perfecto', 'ya', 'solo', 'sola', 'tambien',
]);
// Palabras que acompañan a un número sin ser un producto. Se guardan también en singular, que es como se comparan.
const NOT_PRODUCTS = new Set([
  'pedido', 'hora', 'horas', 'minuto', 'minutos', 'vez', 'veces', 'persona', 'personas', 'pregunta', 'duda', 'favor',
  'momento', 'cosa', 'algo', 'rato', 'poco', 'dia', 'dias', 'mesa', 'cita', 'reserva', 'tarde', 'manana',
  'noche', 'semana', 'mes', 'meses', 'euro', 'euros', 'ahora', 'consulta', 'pedirlo', 'recogida', 'nombre',
  // Gente, medidas y días, también en gallego: «12 persoas», «45 años» o «el 14 viernes» no piden un producto.
  'persoa', 'persoas', 'racion', 'raciones', 'racions', 'porcion', 'porciones', 'porcions', 'comensal', 'comensales',
  'invitado', 'invitados', 'adulto', 'adultos', 'nino', 'ninos', 'nina', 'ninas', 'neno', 'nenos', 'gente', 'xente',
  'ano', 'anos', 'gramo', 'gramos', 'kilo', 'kilos', 'quilo', 'quilos', 'kg', 'litro', 'litros', 'unidad', 'unidades',
  'cousa', 'cousas', 'noite', 'mana', 'lunes', 'martes', 'miercoles', 'jueves', 'viernes', 'sabado', 'sabados',
  'domingo', 'domingos', 'luns', 'mercores', 'xoves', 'venres',
].flatMap((w) => [w, singular(w)]));
const REMOVE_RE = /\b(?:quita|quitame|quitar|quitalo|borra|borrar|elimina|eliminar|saca|sacar|cancela|cancelar|retira|sin el|sin la|ya no quiero|no quiero|no pongas|olvida)\b/;
const SET_RE = /\b(?:mejor|cambia|cambiar|cambialo|que sean|que sea|nada mas|en vez de|modifica)\b/;

// Tras «tarta de…» no son un sabor: una ocasión, un momento o una forma de hablar.
const VARIANT_STOP = new Set([
  'encargo', 'regalo', 'temporada', 'casa', 'postre', 'cumpleanos', 'cumpleano', 'cumple', 'boda', 'comunion', 'bautizo',
  'aniversario', 'fiesta', 'celebracion', 'siempre', 'verdad', 'calidad', 'obrador', 'local', 'tamano', 'este', 'esta',
  'esas', 'esos', 'estas', 'estos', 'aqui', 'alli', 'vuestra', 'vuestro', 'vuestras', 'vuestros', 'todo', 'toda', 'todas',
  'todos', 'cual', 'cuales', 'tipo', 'clase', 'sabor', 'sabores', 'precio', 'navidad', 'reyes', 'diseno', 'fondant',
].flatMap((w) => [w, singular(w)]));

// «media docena de» → 6, «una docena de» → 12, «un par de» → 2, antes de trocear.
const prenumber = (text) => normalize(text)
  .replace(/\bmedia docena(?: de)?\b/g, ' 6 ')
  .replace(/\b(?:una )?docena(?: de)?\b/g, ' 12 ')
  .replace(/\b(?:un |unha )?par de\b/g, ' 2 ');
const tokenize = (text) => prenumber(text).replace(/[^a-z0-9+x ]+/g, ' ').split(/\s+/).filter(Boolean);

// «un par de» → 2, «media docena de» → 6, «dos», «2», «2x».
function quantityAt(tokens, i) {
  const t = tokens[i];
  if (t == null) return null;
  const x = t.match(/^(\d{1,2})x$/) ?? t.match(/^x(\d{1,2})$/);
  if (x) return { qty: Number(x[1]), len: 1 };
  if (t === 'media' && tokens[i + 1] === 'docena') return { qty: 6, len: tokens[i + 2] === 'de' ? 3 : 2 };
  if (t === 'docena' || (t === 'una' && tokens[i + 1] === 'docena')) {
    const skip = t === 'una' ? 2 : 1;
    return { qty: 12, len: skip + (tokens[i + skip] === 'de' ? 1 : 0) };
  }
  if ((t === 'un' || t === 'unha') && tokens[i + 1] === 'par') return { qty: 2, len: tokens[i + 2] === 'de' ? 3 : 2 };
  if (t === 'par' && tokens[i + 1] === 'de') return { qty: 2, len: 2 };
  // Hasta 999: «40 palmeras» son 40 y el máximo del negocio decide; antes un número mayor de 30 se perdía y quedaba 1.
  const n = toNumber(t);
  if (n && n <= 999) return { qty: n, len: 1 };
  return null;
}

function buildIndex(catalog) {
  const phrases = [];
  for (const item of catalog.items) {
    for (const phrase of item.phrases) {
      const weak = phrase.startsWith('^');
      phrases.push({ tokens: phrase.replace(/^\^/, '').split(' ').filter(Boolean), weak, itemId: item.id, ambiguous: null });
    }
  }
  for (const [key, amb] of Object.entries(catalog.ambiguous ?? {})) {
    for (const alias of amb.aliases ?? []) {
      const tokens = normalize(alias).replace(/[^a-z0-9 ]+/g, ' ').split(' ').filter(Boolean).map(singular);
      phrases.push({ tokens, weak: false, itemId: null, ambiguous: key });
    }
  }
  return phrases.sort((a, b) => b.tokens.length - a.tokens.length);
}

const indexCache = new WeakMap();
function indexOf(catalog) {
  if (!indexCache.has(catalog)) indexCache.set(catalog, buildIndex(catalog));
  return indexCache.get(catalog);
}

// Frases de opción («12 raciones», «para 8») ya normalizadas.
function optionPhrases(catalog) {
  const out = [];
  for (const [group, opt] of Object.entries(catalog.options ?? {})) {
    for (const choice of opt.choices) {
      for (const alias of choice.aliases ?? []) {
        const tokens = normalize(alias).replace(/[^a-z0-9 ]+/g, ' ').split(' ').filter(Boolean);
        if (tokens.length) out.push({ group, choice: choice.id, tokens });
      }
    }
  }
  return out.sort((a, b) => b.tokens.length - a.tokens.length);
}

const sameTokens = (tokens, i, phrase) => phrase.every((p, k) => tokens[i + k] != null && singular(tokens[i + k]) === singular(p));

const AND = new Set(['y', 'e']);
const OTHER = new Set(['otro', 'otra', 'otros', 'otras']);
// Tras estas palabras empieza un producto: «ponme con leche», «también con leche».
const ASKS = new Set(['ponme', 'pon', 'poneme', 'ponedme', 'dame', 'dadme', 'quiero', 'queria', 'quisiera', 'quero', 'tambien', 'ademas', 'mas']);

// «^con leche» nombra un café solo al empezar la frase, tras una cantidad («dos con leche») o tras pedir
// («ponme con leche»). En «dos capuchinos descafeinados con leche sin lactosa» es la leche del capuchino.
function weakAllowed(tokens, i) {
  if (i === 0) return true;
  const prev = tokens[i - 1];
  return Boolean(quantityAt(tokens, i - 1)) || OTHER.has(prev) || ASKS.has(prev);
}

function phraseTokens(phrase) {
  return String(phrase).replace(/^\^/, '').split(' ').filter(Boolean);
}

function seedOf(match, catalog) {
  if (match?.itemId) return catalog.byId.get(match.itemId) ?? null;
  const id = catalog.ambiguous?.[match?.ambiguous]?.candidates?.[0];
  return id ? catalog.byId.get(id) ?? null : null;
}

function headOf(item) {
  const fromName = normalize(item.name).split(/\s+/).map(singular).filter(Boolean)[0];
  return fromName || phraseTokens(item.phrases[0] ?? '')[0] || '';
}

// «1 de limón» tras «2 tartas de santiago»: el nombre (tarta) no se repite.
function itemFromFlavor(catalog, flavor, seed) {
  const flav = flavor.map(singular);
  if (!flav.length || !seed) return null;
  const same = [];
  const other = [];
  for (const it of catalog.items) (it.category === seed.category ? same : other).push(it);
  const head = headOf(seed);
  const attempts = [];
  if (head) {
    attempts.push([head, 'de', ...flav]);
    attempts.push([head, ...flav]);
  }
  attempts.push(flav);
  let best = null;
  for (const it of [...same, ...other]) {
    for (const ph of it.phrases) {
      const pt = phraseTokens(ph);
      for (const att of attempts) {
        if (pt.length !== att.length || pt.some((p, k) => p !== att[k])) continue;
        if (!best || att.length > best.len) best = { item: it, len: att.length };
      }
    }
  }
  return best?.item ?? null;
}

function continuationAt(tokens, used, i) {
  if (used[i]) return null;
  let j = i;
  let qty = null;
  let signal = false;
  if (AND.has(tokens[j])) {
    j += 1;
    signal = true;
  }
  if (j >= tokens.length || used[j]) return null;
  const q = quantityAt(tokens, j);
  if (q) {
    qty = q.qty;
    j += q.len;
    signal = true;
  } else if (OTHER.has(tokens[j])) {
    qty = 1;
    j += 1;
    signal = true;
  }
  let hadDe = false;
  if (j < tokens.length && !used[j] && tokens[j] === 'de') {
    j += 1;
    hadDe = true;
    signal = true;
  }
  if (!signal || (!hadDe && qty == null && !AND.has(tokens[i]))) return null;
  const flavorStart = j;
  const flavor = [];
  while (j < tokens.length && !used[j] && flavor.length < 3) {
    const w = tokens[j];
    if (AND.has(w) || w === 'de' || CONNECTORS.has(w) || NOT_PRODUCTS.has(singular(w)) || quantityAt(tokens, j)) break;
    flavor.push(w);
    j += 1;
  }
  if (!flavor.length) return null;
  return { from: i, flavorStart, flavorEnd: flavorStart + flavor.length, qty: qty ?? 1, flavor };
}

function fillEllipsis(tokens, used, matches, catalog) {
  let i = 0;
  while (i < tokens.length) {
    if (used[i]) {
      i += 1;
      continue;
    }
    const prev = matches.filter((m) => m.end <= i).at(-1);
    const seed = seedOf(prev, catalog);
    const span = seed ? continuationAt(tokens, used, i) : null;
    const item = span ? itemFromFlavor(catalog, span.flavor, seed) : null;
    if (!span || !item) {
      i += 1;
      continue;
    }
    matches.push({
      start: span.flavorStart,
      end: span.flavorEnd,
      itemId: item.id,
      ambiguous: null,
      hintQty: span.qty,
    });
    for (let k = span.from; k < span.flavorEnd; k += 1) used[k] = true;
    i = span.flavorEnd;
  }
  matches.sort((a, b) => a.start - b.start);
}

// -> { lines, ambiguous, unknown, mode }
//   lines:     [{ item_id, qty, options: { grupo: 'opcion' }, at }]
//   ambiguous: [{ key, name, qty, candidates, options, at }]   («una tarta»: ¿cuál?)
//   unknown:   ['pizza']                                        (pidió algo que no está en la carta)
//   mode:      'add' | 'set' | 'remove'
export function findItems(text, catalog) {
  const tokens = tokenize(text);
  const flat = prenumber(text);
  const used = new Array(tokens.length).fill(false);
  const matches = [];
  const index = indexOf(catalog);

  for (let i = 0; i < tokens.length; i += 1) {
    if (used[i]) continue;
    for (const p of index) {
      if (!sameTokens(tokens, i, p.tokens)) continue;
      if (p.weak && !weakAllowed(tokens, i)) continue;
      matches.push({ start: i, end: i + p.tokens.length, itemId: p.itemId, ambiguous: p.ambiguous });
      for (let k = i; k < i + p.tokens.length; k += 1) used[k] = true;
      break;
    }
  }

  // Errata: una palabra suelta parecida a un producto de una sola palabra («tartaletta», «macarrons»).
  const singles = catalog.items.flatMap((it) => it.phrases.filter((p) => !p.includes(' ') && p.length >= 6).map((p) => [p, it.id]));
  for (let i = 0; i < tokens.length; i += 1) {
    if (used[i] || tokens[i].length < 6 || CONNECTORS.has(tokens[i]) || NOT_PRODUCTS.has(tokens[i])) continue;
    let best = null;
    for (const [phrase, itemId] of singles) {
      const s = similarity(singular(tokens[i]), phrase);
      if (s >= 0.74 && (!best || s > best.s)) best = { s, itemId };
    }
    if (best) {
      matches.push({ start: i, end: i + 1, itemId: best.itemId, ambiguous: null, fuzzy: true });
      used[i] = true;
    }
  }
  matches.sort((a, b) => a.start - b.start);
  fillEllipsis(tokens, used, matches, catalog);

  // Cantidades: justo antes del producto («dos palmeras»), o con «x2» tras él.
  for (const m of matches) {
    let qty = m.hintQty ?? null;
    for (let back = 1; back <= 3 && qty == null; back += 1) {
      const j = m.start - back;
      if (j < 0 || matches.some((o) => o !== m && o.end > j && o.start <= j)) break;
      const q = quantityAt(tokens, j);
      if (q && j + q.len >= m.start - 1) qty = q.qty;
    }
    if (qty == null && m.end < tokens.length) {
      const q = quantityAt(tokens, m.end);
      if (q && /^(?:\d{1,2}x|x\d{1,2})$/.test(tokens[m.end])) qty = q.qty;
    }
    m.qty = qty ?? 1;
    m.qty_given = qty != null;
  }

  // Opciones: palabras sueltas que acompañan a un producto que las admite.
  const phrasesOpt = optionPhrases(catalog);
  const options = [];
  for (let i = 0; i < tokens.length; i += 1) {
    if (used[i]) continue;
    for (const p of phrasesOpt) {
      if (!p.tokens.every((w, k) => tokens[i + k] != null && !used[i + k] && singular(tokens[i + k]) === singular(w))) continue;
      // «dos de 12», «otra de 20»: cuántas llevan esa opción.
      const before = i > 0 && !used[i - 1] ? (OTHER.has(tokens[i - 1]) ? 1 : quantityAt(tokens, i - 1)?.qty ?? null) : null;
      options.push({ ...p, at: i, qty: before });
      for (let k = i; k < i + p.tokens.length; k += 1) used[k] = true;
      break;
    }
  }
  const lines = [];
  const ambiguous = [];
  // «Una tarta de manzana»: «tarta» se entiende, «de manzana» no es ninguna de la carta. Se guarda para decirlo.
  const categoryWords = new Set(catalog.categories.flatMap((c) => [c.id, c.name, ...(c.aliases ?? [])])
    .flatMap((x) => normalize(x).split(/[^a-z0-9]+/)).filter(Boolean).map(singular));
  const variantOf = (m) => {
    const w = tokens[m.end + 1];
    if (tokens[m.end] !== 'de' || !w || used[m.end + 1] || w.length < 4) return null;
    const stem = singular(w);
    if (CONNECTORS.has(w) || NOT_PRODUCTS.has(stem) || VARIANT_STOP.has(stem) || categoryWords.has(stem) || quantityAt(tokens, m.end + 1)) return null;
    return w;
  };
  for (const m of matches) {
    if (m.ambiguous) {
      const amb = catalog.ambiguous[m.ambiguous];
      const variant = variantOf(m);
      ambiguous.push({ key: m.ambiguous, name: amb.name, qty: m.qty, candidates: amb.candidates, options: {}, at: m.start, ...(variant ? { variant } : {}) });
    } else {
      lines.push({ item_id: m.itemId, qty: m.qty, options: {}, at: m.start, fuzzy: Boolean(m.fuzzy) });
    }
  }
  const target = (opt) => {
    const supports = (l) => catalog.byId.get(l.item_id)?.options.includes(opt.group);
    const cands = lines.filter(supports);
    if (cands.length) {
      const before = cands.filter((l) => l.at <= opt.at);
      return (before.length ? before[before.length - 1] : cands[0]);
    }
    return ambiguous.find((a) => a.key === opt.group) ?? ambiguous[ambiguous.length - 1] ?? null;
  };
  const strayOptions = [];
  // «Dos tartas de queso, una de 8 y otra de 12»: la segunda opción distinta se lleva su parte a una línea nueva.
  const split = (line, opt) => {
    const from = line.qty >= 2 ? line : lines.find((l) => l.item_id === line.item_id && l.qty >= 2 && l.options[opt.group]);
    if (!from) return false;
    const take = Math.min(opt.qty ?? 1, from.qty - 1);
    from.qty -= take;
    lines.splice(lines.indexOf(line) + 1, 0, { ...line, qty: take, options: { ...line.options, [opt.group]: opt.choice } });
    return true;
  };
  for (const opt of options) {
    const t = target(opt);
    const clash = t && 'item_id' in t && t.options[opt.group] && t.options[opt.group] !== opt.choice;
    if (clash && split(t, opt)) continue;
    if (t) t.options[opt.group] = opt.choice;
    else if (!catalog.ambiguous?.[opt.group]) strayOptions.push({ group: opt.group, choice: opt.choice });
    else if (catalog.ambiguous?.[opt.group]) {
      const amb = catalog.ambiguous[opt.group];
      ambiguous.push({ key: opt.group, name: amb.name, qty: 1, candidates: amb.candidates, options: { [opt.group]: opt.choice }, at: opt.at });
    }
  }

  // Lo que pidió y no está en la carta: «una pizza».
  const unknown = [];
  for (let i = 0; i < tokens.length - 1; i += 1) {
    if (used[i]) continue;
    const q = quantityAt(tokens, i);
    if (!q) continue;
    const start = i + q.len;
    if (start >= tokens.length || used[start]) continue;
    const words = [];
    for (let k = start; k < tokens.length && words.length < 3; k += 1) {
      if (used[k] || CONNECTORS.has(tokens[k])) break;
      words.push(tokens[k]);
    }
    if (words.length && !words.some((w) => NOT_PRODUCTS.has(singular(w)) || /^\d/.test(w) || quantityAt([w], 0))) unknown.push(words.join(' '));
  }

  let mode = 'add';
  if (REMOVE_RE.test(flat)) mode = 'remove';
  else if (SET_RE.test(flat) && (lines.length || ambiguous.length)) mode = 'set';
  return { lines, ambiguous, unknown, mode, strayOptions };
}

// Fusiona líneas iguales (mismo producto y opciones).
export function mergeLines(lines) {
  const out = [];
  for (const l of lines) {
    const key = `${l.item_id}|${JSON.stringify(Object.entries(l.options ?? {}).sort())}`;
    const hit = out.find((o) => o.key === key);
    if (hit) hit.qty += l.qty;
    else out.push({ key, item_id: l.item_id, qty: l.qty, options: { ...(l.options ?? {}) } });
  }
  return out.map(({ key, ...rest }) => rest);
}

// Aplica lo encontrado al pedido actual según el modo (añadir, fijar cantidad, quitar).
export function applyToCart(cart, found) {
  let lines = cart.map((l) => ({ ...l, options: { ...l.options } }));
  const touched = [];
  if (found.mode === 'remove') {
    for (const f of found.lines) {
      const before = lines.length;
      lines = lines.filter((l) => l.item_id !== f.item_id);
      if (lines.length !== before) touched.push(f.item_id);
    }
    return { lines, touched, removed: touched };
  }
  for (const f of found.lines) {
    if (found.mode === 'set') {
      const hit = lines.find((l) => l.item_id === f.item_id);
      if (hit) {
        hit.qty = f.qty;
        Object.assign(hit.options, f.options);
        touched.push(f.item_id);
        continue;
      }
    }
    lines.push({ item_id: f.item_id, qty: f.qty, options: { ...f.options } });
    touched.push(f.item_id);
  }
  return { lines: mergeLines(lines), touched, removed: [] };
}

// ---------------------------------------------------------------------------- precios y alérgenos

export function lineAllergens(catalog, line) {
  const item = catalog.byId.get(line.item_id);
  if (!item) return [];
  const set = new Set(item.contains);
  for (const [group, choiceId] of Object.entries(line.options ?? {})) {
    const choice = catalog.options?.[group]?.choices.find((c) => c.id === choiceId);
    for (const a of choice?.contains_remove ?? []) set.delete(a);
    for (const a of choice?.contains_add ?? []) set.add(a);
  }
  return [...set];
}

// ----------------------------------------------------------------- respuesta a «¿cuál?»

const leadingNumber = (text) => {
  const m = normalize(text).match(/^(\d{1,3})\b/);
  return m ? Number(m[1]) : null;
};
const SIZE_FILLER = new Set(['la', 'a', 'de', 'del', 'para', 'con', 'mejor', 'pues', 'si', 'vale', 'tarta', 'racion', 'racio', 'porcion', 'persona', 'persoa', 'comensal', 'unos', 'unas', 'uno', 'unha']);
const SMALL = /\b(?:pequen[ao]s?|peque|chic[ao]|menor|minim[ao]|mas pequen[ao])\b/;
const LARGE = /\b(?:grandes?|mayor|maxim[ao]|mas grande|a mais grande)\b/;
const MIDDLE = /\b(?:median[ao]|intermedi[ao]|la del medio|a do medio|normal)\b/;

// Lo que la persona contesta cuando se le pregunta por una opción («¿Para cuántas raciones?»): «12», «doce»,
// «la de 12», «la grande», o el nombre tal cual. -> { choice } | { unknown: 15 } (un número que no existe) | null
export function pickChoice(catalog, group, text) {
  const opt = catalog.options?.[group];
  if (!opt?.choices?.length) return null;
  const t = normalize(text).replace(/[^a-z0-9ñ ]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!t) return null;
  const words = t.split(' ');
  const byName = opt.choices.find((c) => [c.id, c.name, c.name_gl, ...(c.aliases ?? [])].filter(Boolean)
    .some((x) => normalize(x).replace(/[^a-z0-9ñ ]+/g, ' ').trim() === t));
  if (byName) return { choice: byName.id };
  const sizes = opt.choices.map((c) => leadingNumber(c.name) ?? leadingNumber(c.id));
  if (sizes.every((n) => n != null)) {
    // «una de 12»: el «una» no es el tamaño. Con cualquier otra palabra («a las 5», «el 12») no es una respuesta.
    const said = words.filter((w) => !['un', 'una', 'unha', 'uno'].includes(w)).map((w) => toNumber(w)).filter((n) => n != null);
    const plain = words.every((w) => toNumber(w) != null || SIZE_FILLER.has(singular(w)));
    if (said.length === 1 && plain) {
      const i = sizes.indexOf(said[0]);
      return i >= 0 ? { choice: opt.choices[i].id } : { unknown: said[0], sizes };
    }
    if (words.length <= 4) {
      const order = sizes.map((n, i) => [n, i]).sort((a, b) => a[0] - b[0]).map(([, i]) => i);
      if (SMALL.test(t)) return { choice: opt.choices[order[0]].id };
      if (LARGE.test(t)) return { choice: opt.choices[order.at(-1)].id };
      if (MIDDLE.test(t) && order.length === 3) return { choice: opt.choices[order[1]].id };
    }
  }
  return null;
}

// «para 15 personas», «de 30 raciones»: el tamaño que se pide, exista o no. -> número | null
export function sizeAsked(text) {
  const t = normalize(text);
  const m = t.match(/\b(\d{1,3}|[a-z]+)\s+(?:personas?|persoas?|raciones|racions|racion|porciones|porcions|comensales|invitados|adultos|ninos)\b/)
    ?? t.match(/\b(?:para|somos|seremos|seriamos)\s+(\d{1,3}|[a-z]+)\b(?!\s*(?::|h\b|horas|de (?:la|el) ))/);
  const n = m ? toNumber(m[1]) : null;
  return n && n > 1 ? n : null;
}

// Los tamaños de un grupo de opciones numérico («8, 12 o 20 raciones»), de menor a mayor. -> [8, 12, 20] | null
export function choiceSizes(catalog, group) {
  const sizes = (catalog.options?.[group]?.choices ?? []).map((c) => leadingNumber(c.name) ?? leadingNumber(c.id));
  return sizes.length && sizes.every((n) => n != null) ? [...sizes].sort((a, b) => a - b) : null;
}

// El nombre de una opción en el idioma de la conversación: «8 raciones», «8 racións».
export const choiceName = (choice, lang = 'es') => (lang === 'gl' && choice.name_gl) || choice.name;

export function optionLabel(catalog, line, lang = 'es') {
  const parts = [];
  for (const [group, choiceId] of Object.entries(line.options ?? {})) {
    const opt = catalog.options?.[group];
    if (!opt || (opt.default && choiceId === opt.default)) continue;
    const choice = opt.choices.find((c) => c.id === choiceId);
    if (choice) parts.push(opt.required ? choiceName(choice, lang) : choiceName(choice, lang).toLowerCase());
  }
  return parts.join(', ');
}

export function priceLine(catalog, line, lang = 'es') {
  const item = catalog.byId.get(line.item_id);
  if (!item) return null;
  let unit = item.price_cents;
  for (const [group, choiceId] of Object.entries(line.options ?? {})) {
    const choice = catalog.options?.[group]?.choices.find((c) => c.id === choiceId);
    unit += Math.round((choice?.delta ?? 0) * 100);
  }
  return {
    item_id: item.id,
    name: item.name,
    qty: line.qty,
    options: line.options ?? {},
    option_label: optionLabel(catalog, line, lang),
    unit_cents: unit,
    total_cents: unit * line.qty,
    allergens: lineAllergens(catalog, line),
    lead_hours: item.lead_hours ?? null,
  };
}

export function priceOrder(catalog, lines, lang = 'es') {
  const priced = lines.map((l) => priceLine(catalog, l, lang)).filter(Boolean);
  return {
    lines: priced,
    count: priced.reduce((n, l) => n + l.qty, 0),
    total_cents: priced.reduce((n, l) => n + l.total_cents, 0),
  };
}

