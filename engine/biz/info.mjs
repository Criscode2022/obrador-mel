// Respuestas de información que el motor calcula con los datos del negocio (horario, precios,
// carta, alérgenos), sin modelo: son datos que tienen que ser exactos. Lo demás va por kb.mjs.
import {
  dayRanges, fmtTime, isClosedDate, isOpenAt, nextOpening, nowMinutes, todayYmd,
} from './avail.mjs';
import { L, dayRel, listJoin, money, weekRows } from './format.mjs';
import { choiceName, findItems, lineAllergens, priceOrder } from './orders.mjs';
import { toMin } from './store.mjs';
import { asksContains } from './nlu.mjs';
import { normalize, singular } from './text.mjs';

export const ALLERGEN_NAMES = {
  es: {
    gluten: 'gluten', crustaceos: 'crustáceos', huevos: 'huevo', pescado: 'pescado', cacahuetes: 'cacahuetes', soja: 'soja',
    lacteos: 'lácteos', frutos_secos: 'frutos secos', apio: 'apio', mostaza: 'mostaza', sesamo: 'sésamo', sulfitos: 'sulfitos',
    altramuces: 'altramuces', moluscos: 'moluscos',
  },
  gl: {
    gluten: 'gluten', crustaceos: 'crustáceos', huevos: 'ovo', pescado: 'peixe', cacahuetes: 'cacahuetes', soja: 'soia',
    lacteos: 'lácteos', frutos_secos: 'froitos secos', apio: 'apio', mostaza: 'mostaza', sesamo: 'sésamo', sulfitos: 'sulfitos',
    altramuces: 'chícharos', moluscos: 'moluscos',
  },
};
const TAG_NAMES = {
  es: { vegano: 'veganos', vegetariano: 'vegetarianos', sin_gluten: 'sin gluten', sin_lactosa: 'sin lactosa', sin_azucar: 'sin azúcar' },
  gl: { vegano: 'veganos', vegetariano: 'vegetarianos', sin_gluten: 'sen gluten', sin_lactosa: 'sen lactosa', sin_azucar: 'sen azucre' },
};
const SAFETY = {
  es: 'Si es una alergia o intolerancia grave, una persona del local lo confirma con cocina antes de preparar nada.',
  gl: 'Se é unha alerxia ou intolerancia grave, unha persoa do local confírmao coa cociña antes de preparar nada.',
};

// Etiquetas en singular, para hablar de un producto: «no es un producto vegano».
const TAG_ONE = {
  es: { vegano: 'vegano', vegetariano: 'vegetariano', sin_gluten: 'sin gluten', sin_lactosa: 'sin lactosa', sin_azucar: 'sin azúcar' },
  gl: { vegano: 'vegano', vegetariano: 'vexetariano', sin_gluten: 'sen gluten', sin_lactosa: 'sen lactosa', sin_azucar: 'sen azucre' },
};
// Lo que cada local advierte de sus alérgenos (trazas, obrador compartido) va delante del aviso común.
const safetyNote = (biz, lang) => {
  const key = lang === 'gl' ? 'gl' : 'es';
  const own = biz?.allergen_note?.[key];
  return `${own ? `${own} ` : ''}${SAFETY[key]}`;
};

const cite = (title, source, quote) => ({ title, source, ...(quote ? { quote } : {}) });
export const hasAllergenData = (catalog) => catalog.items.some((i) => i.contains.length || i.tags.length);

// ------------------------------------------------------------------------------------- horario

function dayTail(biz, ymd, lang, now) {
  const ranges = dayRanges(biz, ymd);
  const closedByHoliday = isClosedDate(biz, ymd);
  if (!ranges.length) {
    return closedByHoliday
      ? L(lang, `${dayRel(ymd, lang, now)} cerramos por festivo`, `${dayRel(ymd, lang, now)} pechamos por festivo`)
      : L(lang, `${dayRel(ymd, lang, now)} no abrimos`, `${dayRel(ymd, lang, now)} non abrimos`);
  }
  return L(
    lang,
    `${dayRel(ymd, lang, now)} abrimos ${ranges.map(([a, b]) => `de ${fmtTime(a)} a ${fmtTime(b)}`).join(' y ')}`,
    `${dayRel(ymd, lang, now)} abrimos ${ranges.map(([a, b]) => `de ${fmtTime(a)} a ${fmtTime(b)}`).join(' e ')}`,
  );
}

const DAY_KEYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];
const DAY_NAME = {
  es: { mon: 'lunes', tue: 'martes', wed: 'miércoles', thu: 'jueves', fri: 'viernes', sat: 'sábado', sun: 'domingo' },
  gl: { mon: 'luns', tue: 'martes', wed: 'mércores', thu: 'xoves', fri: 'venres', sat: 'sábado', sun: 'domingo' },
};

// «martes a sábado» o «lunes, miércoles y viernes» a partir de una lista de días.
function dayList(keys, lang) {
  const names = DAY_NAME[lang === 'gl' ? 'gl' : 'es'];
  const idx = keys.map((k) => DAY_KEYS.indexOf(k));
  const runs = [];
  for (const i of idx) {
    const last = runs[runs.length - 1];
    if (last && last[last.length - 1] === i - 1) last.push(i);
    else runs.push([i]);
  }
  const parts = runs.map((r) => (r.length >= 3 ? L(lang, `de ${names[DAY_KEYS[r[0]]]} a ${names[DAY_KEYS[r[r.length - 1]]]}`, `de ${names[DAY_KEYS[r[0]]]} a ${names[DAY_KEYS[r[r.length - 1]]]}`) : r.map((i) => names[DAY_KEYS[i]]).join(L(lang, ' y ', ' e '))));
  return listJoin(parts, lang);
}

const lastClose = (ranges) => ranges[ranges.length - 1][1];

// «Los domingos», «cada lunes», «os venres», «sábados y domingos»: el día de la semana en general, no una fecha.
const WEEKDAY_KEY = {
  lunes: 'mon', luns: 'mon', martes: 'tue', miercoles: 'wed', mercores: 'wed', jueves: 'thu', xoves: 'thu',
  viernes: 'fri', venres: 'fri', sabado: 'sat', sabados: 'sat', domingo: 'sun', domingos: 'sun',
};
const WEEKDAY_WORDS = Object.keys(WEEKDAY_KEY).join('|');
const ONE_WEEKDAY = 'lunes|luns|martes|miercoles|mercores|jueves|xoves|viernes|venres|sabado|domingo';
const GENERIC_DAY = new RegExp(`\\b(?:todos los|todos os|los|os|cada)\\s+(?:${WEEKDAY_WORDS})\\b|\\b(?:sabados|domingos)\\b`);
export function genericWeekdays(norm) {
  if (!GENERIC_DAY.test(norm)) return [];
  // «el domingo 15», «este domingo» o «el próximo lunes» ya son una fecha.
  if (new RegExp(`\\b(?:este|esta|proximo|proxima|el|o)\\s+(?:${ONE_WEEKDAY})\\b|\\b(?:${WEEKDAY_WORDS})\\s+(?:que viene|\\d{1,2})\\b`).test(norm)) return [];
  const out = [];
  for (const m of norm.matchAll(new RegExp(`\\b(${WEEKDAY_WORDS})\\b`, 'g'))) {
    const key = WEEKDAY_KEY[m[1]];
    if (!out.includes(key)) out.push(key);
  }
  return out.slice(0, 4);
}

// Festivos con nombre: se contestan con el horario y los cierres del negocio, como cualquier otra fecha.
const NAMED_DAYS = [
  [/\bnochebuena\b|\bnoiteboa\b/, '12-24'],
  [/\b(?:dia de )?navidad\b|\bnadal\b/, '12-25'],
  [/\bnochevieja\b|\bfin de ano\b|\bnoitevella\b/, '12-31'],
  [/\bano nuevo\b|\baninovo\b|\bano novo\b/, '01-01'],
  [/\b(?:dia de )?reyes\b|\b(?:dia de )?reis\b/, '01-06'],
];
// -> 'YYYY-MM-DD' de la próxima vez que cae ese día, o null.
export function namedDay(norm, now = new Date()) {
  const hit = NAMED_DAYS.find(([re]) => re.test(norm));
  if (!hit) return null;
  const today = todayYmd(now);
  const year = Number(today.slice(0, 4));
  const thisYear = `${year}-${hit[1]}`;
  return thisYear >= today ? thisYear : `${year + 1}-${hit[1]}`;
}

// Una pregunta de horario, se formule como se formule: ¿cuándo abrís?, ¿hasta qué hora?, ¿el lunes
// estáis abiertos?, ¿qué días abrís?... Se contesta con el horario del negocio, sin modelo.
export function answerHours({ biz, lang, signals, now }) {
  const today = todayYmd(now);
  const t = signals.norm;
  // «¿Abrís en Navidad?» es una fecha: se contesta con los cierres. «Los festivos» o «el puente», en general,
  // los explica el documento del local.
  const named = namedDay(t, now);
  if (!named && /\b(?:festiv\w*|puente|navidades|fiestas)\b/.test(t)) return null;
  const source = cite(L(lang, 'Horario del local', 'Horario do local'), 'business.json');
  const evidence = [{ step: 'hours', ok: true, detail: 'horario y cierres del negocio' }];
  const rows = weekRows(biz, lang).map((r) => ({ label: r.day, value: r.value, days: r.days }));
  const todayKey = DAY_KEYS[(new Date(`${today}T12:00:00Z`).getUTCDay() + 6) % 7];
  for (const r of rows) if (r.days.includes(todayKey)) r.today = true;
  const card = { type: 'hours', title: L(lang, 'Horario', 'Horario'), rows: rows.map(({ label, value, today: td }) => ({ label, value, ...(td ? { today: true } : {}) })) };
  const reply = (text, withCard = false) => ({ text, cites: [source], evidence, ...(withCard ? { cards: [card] } : {}) });
  const rel = (ymd) => dayRel(ymd, lang, now);
  const cap = (x) => x.charAt(0).toUpperCase() + x.slice(1);

  // «¿A qué hora abrís?» pide una hora; «¿abrís el domingo?» pregunta si se abre.
  const timeAsk = /\b(?:a que hora|cuando|cando|desde que hora|dende que hora|a partir de que hora|hasta que hora|ata que hora|hasta cuando|ata cando|hora de (?:apertura|cierre)|que hora|desde cuando)\b/.test(t);
  const wantsClose = timeAsk && /\b(?:cerr\w*|cierr\w*|pech\w*|termin\w*|acab\w*|hasta que hora|hasta cuando|hora de cierre|cierre)\b/.test(t);
  const wantsOpen = timeAsk && /\b(?:abri\w*|abre\w*|abren|empiez\w*|comienz\w*|a partir de que hora|desde que hora|hora de apertura|apertura)\b/.test(t);
  const midday = /\b(?:a )?medio ?dia\b|\bhora de comer\b|\bsiesta\b|\bde corrido\b|\bsin parar\b/.test(t);
  const wantsDays = /\bque dias\b|\bdias? de (?:apertura|cierre|descanso|servicio)\b|\bcuantos dias\b|\bdescans\w*/.test(t);
  const nowAsk = /\b(?:ahora|ya|ahorita|agora)\b|\besta\w* (?:abiert|cerrad|aberto|pechad)\w*/.test(t);
  const weekend = signals.when?.ambiguous === 'weekend' || /\bfin(?:es)? de semana\b|\bfinde\b/.test(t);
  const asked = named ?? signals.when?.ymd ?? null;

  // «¿Abrís los lunes?», «¿a qué hora cerráis los domingos?»: el día en general, sin fecha.
  const generic = named ? [] : genericWeekdays(t);
  if (generic.length) {
    const names = DAY_NAME[lang === 'gl' ? 'gl' : 'es'];
    const plural = (k) => L(lang, `los ${names[k]}${['sat', 'sun'].includes(k) ? 's' : ''}`, `os ${names[k]}${['sat', 'sun'].includes(k) ? 's' : ''}`);
    const parts = generic.map((k) => {
      const rs = (biz.hours[k] ?? []).map(([a, b]) => [toMin(a), toMin(b)]);
      if (!rs.length) return L(lang, `${plural(k)} cerramos`, `${plural(k)} pechamos`);
      const full = rs.map(([a, b]) => `de ${fmtTime(a)} a ${fmtTime(b)}`).join(L(lang, ' y ', ' e '));
      if (generic.length === 1 && wantsClose && !wantsOpen) return L(lang, `${plural(k)} cerramos a las ${fmtTime(lastClose(rs))}${rs.length > 1 ? ` (abrimos ${full})` : ''}`, `${plural(k)} pechamos ás ${fmtTime(lastClose(rs))}${rs.length > 1 ? ` (abrimos ${full})` : ''}`);
      if (generic.length === 1 && wantsOpen && !wantsClose && rs.length === 1) return L(lang, `${plural(k)} abrimos a las ${fmtTime(rs[0][0])}`, `${plural(k)} abrimos ás ${fmtTime(rs[0][0])}`);
      return L(lang, `${plural(k)} abrimos ${full}`, `${plural(k)} abrimos ${full}`);
    });
    return reply(`${cap(parts.join('. ').replace(/\. (.)/g, (_, x) => `. ${x.toUpperCase()}`))}.`);
  }

  if (weekend) {
    const sat = rows.find((r) => r.days.includes('sat'));
    const sun = rows.find((r) => r.days.includes('sun'));
    return reply(L(lang, `Los sábados: ${sat.value.toLowerCase()}. Los domingos: ${sun.value.toLowerCase()}.`, `Os sábados: ${sat.value.toLowerCase()}. Os domingos: ${sun.value.toLowerCase()}.`));
  }
  if (midday && !asked) {
    const rs = dayRanges(biz, today);
    const open = rs.length ? rs : dayRanges(biz, nextOpening(biz, now)?.ymd ?? today);
    if (open.length === 1) return reply(L(lang, `No cerramos a mediodía: abrimos de corrido, de ${fmtTime(open[0][0])} a ${fmtTime(open[0][1])}.`, `Non pechamos ao mediodía: abrimos de contado, de ${fmtTime(open[0][0])} a ${fmtTime(open[0][1])}.`));
    if (open.length > 1) return reply(L(lang, `Sí, hay pausa a mediodía: abrimos ${open.map(([a, b]) => `de ${fmtTime(a)} a ${fmtTime(b)}`).join(' y ')}.`, `Si, hai pausa ao mediodía: abrimos ${open.map(([a, b]) => `de ${fmtTime(a)} a ${fmtTime(b)}`).join(' e ')}.`));
  }
  if (wantsDays && !asked) {
    const open = DAY_KEYS.filter((k) => (biz.hours[k] ?? []).length);
    const closed = DAY_KEYS.filter((k) => !(biz.hours[k] ?? []).length);
    const text = closed.length
      ? L(lang, `Abrimos ${dayList(open, lang)}. Cerramos ${closed.map((k) => `el ${DAY_NAME.es[k]}`).join(' y ')}.`, `Abrimos ${dayList(open, lang)}. Pechamos ${closed.map((k) => `o ${DAY_NAME.gl[k]}`).join(' e ')}.`)
      : L(lang, 'Abrimos todos los días de la semana.', 'Abrimos todos os días da semana.');
    return reply(text, true);
  }

  if (asked) {
    const ranges = dayRanges(biz, asked);
    const holiday = isClosedDate(biz, asked);
    const name = rel(asked);
    if (!ranges.length) {
      return reply(cap(L(lang, `${holiday ? `${name} es festivo y cerramos` : `no, ${name} cerramos`}.`, `${holiday ? `${name} é festivo e pechamos` : `non, ${name} pechamos`}.`)));
    }
    const full = ranges.map(([a, b]) => L(lang, `de ${fmtTime(a)} a ${fmtTime(b)}`, `de ${fmtTime(a)} a ${fmtTime(b)}`)).join(L(lang, ' y ', ' e '));
    if (wantsClose && !wantsOpen) return reply(cap(L(lang, `${name} cerramos a las ${fmtTime(lastClose(ranges))}.`, `${name} pechamos ás ${fmtTime(lastClose(ranges))}.`)));
    if (wantsOpen && !wantsClose && ranges.length === 1) return reply(cap(L(lang, `${name} abrimos a las ${fmtTime(ranges[0][0])}.`, `${name} abrimos ás ${fmtTime(ranges[0][0])}.`)));
    if (timeAsk) return reply(cap(L(lang, `${name} abrimos ${full}.`, `${name} abrimos ${full}.`)));
    return reply(cap(L(lang, `sí, ${name} abrimos ${full}.`, `si, ${name} abrimos ${full}.`)));
  }

  if (nowAsk && !wantsClose && !wantsOpen) {
    const ranges = dayRanges(biz, today);
    const cur = ranges.find(([a, b]) => nowMinutes(now) >= a && nowMinutes(now) < b);
    if (cur) return reply(L(lang, `Sí, ahora estamos abiertos y cerramos a las ${fmtTime(cur[1])}.`, `Si, agora estamos abertos e pechamos ás ${fmtTime(cur[1])}.`));
    const next = nextOpening(biz, now);
    const when = next ? L(lang, `${rel(next.ymd)} a las ${fmtTime(next.min)}`, `${rel(next.ymd)} ás ${fmtTime(next.min)}`) : '';
    return reply(L(lang, `No, ahora estamos cerrados. Volvemos a abrir ${when}.`, `Non, agora estamos pechados. Volvemos abrir ${when}.`), true);
  }

  if (wantsClose || wantsOpen) {
    // Hoy si todavía queda algo abierto; si no, el próximo día con horario.
    const ranges = dayRanges(biz, today);
    const stillToday = ranges.some(([, b]) => nowMinutes(now) < b);
    const ymd = stillToday ? today : (nextOpening(biz, now)?.ymd ?? today);
    const rs = dayRanges(biz, ymd);
    if (!rs.length) return reply(L(lang, 'Ahora mismo no tengo un día de apertura próximo.', 'Agora mesmo non teño un día de apertura próximo.'), true);
    const name = rel(ymd);
    const full = rs.map(([a, b]) => `de ${fmtTime(a)} a ${fmtTime(b)}`).join(L(lang, ' y ', ' e '));
    if (wantsClose && !wantsOpen) return reply(cap(L(lang, `${name} cerramos a las ${fmtTime(lastClose(rs))}${rs.length > 1 ? ` (con pausa: ${full})` : ''}.`, `${name} pechamos ás ${fmtTime(lastClose(rs))}${rs.length > 1 ? ` (con pausa: ${full})` : ''}.`)));
    if (rs.length === 1) {
      const open = isOpenAt(biz, ymd, nowMinutes(now)) && ymd === today;
      return reply(cap(L(lang, `${name} abrimos a las ${fmtTime(rs[0][0])}${open ? ' y ya estamos abiertos' : ''}${wantsClose ? ` y cerramos a las ${fmtTime(rs[0][1])}` : ''}.`, `${name} abrimos ás ${fmtTime(rs[0][0])}${open ? ' e xa estamos abertos' : ''}${wantsClose ? ` e pechamos ás ${fmtTime(rs[0][1])}` : ''}.`)));
    }
    return reply(cap(L(lang, `${name} abrimos ${full}.`, `${name} abrimos ${full}.`)));
  }

  return reply(L(lang, 'Este es nuestro horario.', 'Este é o noso horario.'), true);
}

export function answerAddress({ biz, lang }) {
  return {
    text: L(lang, `Estamos en ${biz.address}. Teléfono: ${biz.phone}.`, `Estamos en ${biz.address}. Teléfono: ${biz.phone}.`),
    cites: [cite(L(lang, 'Datos del local', 'Datos do local'), 'business.json')],
    evidence: [{ step: 'profile', ok: true, detail: 'dirección del negocio' }],
  };
}

export function answerPhone({ biz, lang }) {
  return {
    text: L(lang, `Puedes llamar al ${biz.phone} o escribir a ${biz.email}.`, `Podes chamar ao ${biz.phone} ou escribir a ${biz.email}.`),
    cites: [cite(L(lang, 'Datos de contacto', 'Datos de contacto'), 'business.json')],
    evidence: [{ step: 'profile', ok: true, detail: 'contacto del negocio' }],
  };
}

// ------------------------------------------------------------------------------ carta y precios

const CATEGORY_STOP = new Set(['para', 'con', 'del', 'las', 'los', 'una', 'uno', 'que', 'por', 'sin', 'mas', 'tipo']);

function categoryOf(text, catalog) {
  const t = ` ${normalize(text).replace(/[^a-z0-9 ]+/g, ' ')} `;
  const stem = (w) => singular(w);
  let best = null;
  for (const c of catalog.categories) {
    const words = [c.id, c.name, ...(c.aliases ?? [])].flatMap((x) => normalize(x).replace(/[^a-z0-9 ]+/g, ' ').split(' ')).filter((w) => w.length > 2 && !CATEGORY_STOP.has(w));
    const phrases = [...new Set(words.map(stem))];
    const hit = phrases.find((p) => t.split(' ').some((w) => stem(w) === p));
    if (hit && (!best || hit.length > best.hit.length)) best = { cat: c, hit };
  }
  return best?.cat ?? null;
}

const deltaCents = (choice) => Math.round((choice?.delta ?? 0) * 100);
const orderChip = (lang) => ({ label: L(lang, 'Hacer un pedido', 'Facer un pedido'), text: L(lang, 'Quiero hacer un pedido', 'Quero facer un pedido') });

// «8 raciones, 12 raciones o 20 raciones» → «8, 12 o 20 raciones».
function orJoin(names, lang) {
  const parts = names.map((n) => n.match(/^(\d+) (.+)$/));
  const unit = parts.length > 1 && parts.every((p) => p && p[2] === parts[0][2]) ? parts[0][2] : null;
  const xs = unit ? parts.map((p) => p[1]) : names;
  const joined = xs.length > 1 ? `${xs.slice(0, -1).join(', ')} ${L(lang, 'o', 'ou')} ${xs.at(-1)}` : xs.join('');
  return unit ? `${joined} ${unit}` : joined;
}

// Las opciones que la pregunta ya elige («de 12 raciones», «con avena»), cada una con su grupo.
function pickedOptions(catalog, options) {
  return Object.entries(options ?? {}).flatMap(([id, choiceId]) => {
    const group = catalog.options?.[id];
    const choice = group?.choices?.find((c) => c.id === choiceId);
    return choice ? [{ id, group, choice }] : [];
  });
}

// El grupo obligatorio que cambia el precio (las raciones de una tarta), si el producto lo tiene.
const sizeGroup = (item, catalog) => (item.options ?? []).map((id) => catalog.options?.[id]).find((g) => g?.required && g.choices?.some((c) => c.delta));
const pickedSizes = (catalog, options) => pickedOptions(catalog, options).filter((p) => p.group.required);
const sizesCents = (sizes) => sizes.reduce((n, p) => n + deltaCents(p.choice), 0);
const withSizes = (name, sizes, lang) => (sizes.length ? `${name} (${sizes.map((p) => choiceName(p.choice, lang)).join(', ')})` : name);

// «Tarta de queso: 8 raciones, 22,00 €; 12 raciones, 30,00 €; 20 raciones, 40,00 €.»
function optionPrices(item, group, lang) {
  const from = item.price_from ? 'desde ' : '';
  return `${item.name}: ${group.choices.map((c) => `${choiceName(c, lang)}, ${from}${money(item.price_cents + deltaCents(c), lang)}`).join('; ')}.`;
}

function menuRows(items, lang) {
  return items.map((i) => ({
    id: i.id,
    name: i.name,
    price_cents: i.price_cents,
    price_from: Boolean(i.price_from),
    note: [i.duration ? `${i.duration} min` : '', ...i.tags.filter((t) => t !== 'vegetariano' || !i.tags.includes('vegano')).slice(0, 2).map((t) => TAG_NAMES[lang === 'gl' ? 'gl' : 'es'][t])].filter(Boolean).join(' · '),
  }));
}

export function answerMenu({ biz, catalog, lang, signals }) {
  const cat = categoryOf(signals.text, catalog);
  const evidence = [{ step: 'catalog', ok: true, detail: cat ? `categoría «${cat.name}»` : `${catalog.categories.length} categorías` }];
  const source = [cite(L(lang, 'Carta y catálogo', 'Carta e catálogo'), 'catalog.json')];
  const staff = biz.booking?.mode === 'staff';
  if (cat) {
    const items = catalog.items.filter((i) => i.category === cat.id);
    return {
      text: L(lang, `${cat.name}: ${items.length} opciones. ${cat.note ?? ''}`.trim(), `${cat.name}: ${items.length} opcións. ${cat.note ?? ''}`.trim()),
      cards: [{ type: 'menu', title: cat.name, rows: menuRows(items, lang) }],
      cites: source,
      evidence,
      chips: biz.capabilities.includes('order')
        ? [orderChip(lang)]
        : staff ? [{ label: L(lang, 'Reservar cita', 'Reservar cita'), text: L(lang, 'Quiero reservar una cita', 'Quero reservar unha cita') }] : [],
    };
  }
  return {
    text: L(
      lang,
      staff ? 'Esto es lo que hacemos. Dime una categoría y te enseño los precios.' : 'Esto es lo que tenemos. Dime una categoría y te enseño la carta con precios.',
      staff ? 'Isto é o que facemos. Dime unha categoría e ensínoche os prezos.' : 'Isto é o que temos. Dime unha categoría e ensínoche a carta con prezos.',
    ),
    chips: catalog.categories.slice(0, 6).map((c) => ({ label: c.name, text: c.name })),
    cites: source,
    evidence,
  };
}

export function answerPrice({ biz, catalog, lang, signals }) {
  const found = findItems(signals.text, catalog);
  const source = [cite(L(lang, 'Carta y catálogo', 'Carta e catálogo'), 'catalog.json')];
  const evidence = [{ step: 'catalog', ok: true, detail: 'precios del catálogo' }];
  const ids = [...new Set(found.lines.map((l) => l.item_id))];
  if (ids.length === 1 && !found.ambiguous.length) {
    const item = catalog.byId.get(ids[0]);
    const picked = pickedOptions(catalog, found.lines[0].options);
    // El tamaño elegido cambia el precio que se dice («Tarta de queso (12 raciones): 30,00 €»). Sin tamaño,
    // el precio de la carta es solo el del más pequeño: van todos. Lo opcional («avena») se suma aparte.
    const sizes = picked.filter((p) => p.group.required);
    const group = sizeGroup(item, catalog);
    if (group && !sizes.length) return { text: optionPrices(item, group, lang), cites: source, evidence };
    const extra = picked.filter((p) => !p.group.required && p.choice.delta).map((p) => `${choiceName(p.choice, lang).toLowerCase()} +${money(deltaCents(p.choice), lang)}`);
    // «¿Cuánto es media docena?»: el precio de una y el de las que se piden, calculado aquí.
    const qty = found.lines[0].qty ?? 1;
    const unit = item.price_cents + sizesCents(sizes) + picked.filter((p) => !p.group.required).reduce((n, p) => n + deltaCents(p.choice), 0);
    const many = qty > 1 ? L(lang, ` ${qty} son ${item.price_from ? 'desde ' : ''}${money(unit * qty, lang)}.`, ` ${qty} son ${item.price_from ? 'desde ' : ''}${money(unit * qty, lang)}.`) : '';
    return {
      text: `${withSizes(item.name, sizes, lang)}: ${item.price_from ? 'desde ' : ''}${money(item.price_cents + sizesCents(sizes), lang)}${item.duration ? ` (${item.duration} min)` : ''}${extra.length ? `; ${extra.join(', ')}` : ''}.${many}`,
      cites: source,
      evidence,
    };
  }
  const group = found.ambiguous[0];
  const cand = group ? group.candidates.map((id) => catalog.byId.get(id)) : ids.map((id) => catalog.byId.get(id));
  if (cand.length) {
    const text = L(lang, 'Estos son los precios.', 'Estes son os prezos.');
    const title = group?.name ? group.name[0].toUpperCase() + group.name.slice(1) : L(lang, 'Precios', 'Prezos');
    if (group) {
      // «Una tarta de 12 raciones»: los precios de ese tamaño, de lo que se hace en ese tamaño.
      const sizes = pickedSizes(catalog, group.options);
      const sized = sizes.length ? cand.filter((i) => sizes.every((p) => i.options?.includes(p.id))) : [];
      const rows = sized.length ? menuRows(sized, lang).map((r) => ({ ...r, price_cents: r.price_cents + sizesCents(sizes) })) : menuRows(cand, lang);
      return { text, cards: [{ type: 'menu', title: sized.length ? withSizes(title, sizes, lang) : title, rows }], cites: source, evidence };
    }
    // «La de queso de 12 raciones y la de Santiago»: cada una con el tamaño que se dijo.
    const rows = menuRows(cand, lang).map((r) => {
      const sizes = pickedSizes(catalog, found.lines.find((l) => l.item_id === r.id)?.options);
      return sizes.length ? { ...r, name: withSizes(r.name, sizes, lang), price_cents: r.price_cents + sizesCents(sizes) } : r;
    });
    // «¿Cuánto son dos palmeras y un éclair?»: además de cada precio, la suma. Sin tamaño elegido no hay suma que dar.
    const sizeMissing = found.lines.some((l) => (catalog.byId.get(l.item_id)?.options ?? []).some((g) => catalog.options?.[g]?.required && !l.options?.[g]));
    const asksTotal = found.lines.some((l) => l.qty > 1) || /\b(?:cuanto (?:son|es|seria|serian|sale|salen)|en total|todo junto|total)\b/.test(signals.norm ?? '');
    const total = !sizeMissing && asksTotal && !cand.some((i) => i.price_from) ? priceOrder(catalog, found.lines, lang) : null;
    const sum = total ? L(lang, ` ${total.lines.map((l) => `${l.qty} × ${l.name}`).join(' + ')}: ${money(total.total_cents, lang)} en total.`, ` ${total.lines.map((l) => `${l.qty} × ${l.name}`).join(' + ')}: ${money(total.total_cents, lang)} en total.`) : '';
    return { text: `${text}${sum}`, cards: [{ type: 'menu', title, rows }], cites: source, evidence };
  }
  const cat = categoryOf(signals.text, catalog);
  if (cat) return answerMenu({ biz, catalog, lang, signals });
  return {
    text: L(lang, '¿De qué producto quieres saber el precio? Te enseño la carta con todos.', '¿De que produto queres saber o prezo? Ensínoche a carta con todos.'),
    chips: catalog.categories.slice(0, 5).map((c) => ({ label: c.name, text: c.name })),
    cites: source,
    evidence,
  };
}

// --------------------------------------------------------------------------- alérgenos y dietas

export function safeItems(catalog, avoid, tags) {
  const skip = new Set(catalog.categories.filter((c) => c.skip_diet).map((c) => c.id));
  return catalog.items.filter((item) => {
    if (item.no_diet || skip.has(item.category)) return false;
    if (avoid.some((a) => item.contains.includes(a))) return false;
    if (tags.some((t) => !(item.tags.includes(t) || (t === 'vegetariano' && item.tags.includes('vegano'))))) return false;
    return true;
  });
}

export function answerDiet({ biz, catalog, lang, signals }) {
  const { avoid, tags } = signals.diet;
  const key = lang === 'gl' ? 'gl' : 'es';
  const names = ALLERGEN_NAMES[key];
  const free = avoid.map((a) => L(lang, `sin ${names[a]}`, `sen ${names[a]}`));
  const label = [...free, ...tags.map((t) => TAG_NAMES[key][t])];
  const one = [...free, ...tags.map((t) => TAG_ONE[key][t])];
  const list = safeItems(catalog, avoid, tags);
  const source = [cite(L(lang, 'Carta y alérgenos', 'Carta e alérxenos'), 'catalog.json')];
  const evidence = [{ step: 'allergens', ok: true, detail: `${list.length} de ${catalog.items.length} productos cumplen: ${label.join(', ')}` }];
  const note = safetyNote(biz, lang);
  if (!list.length) {
    return {
      text: L(lang, `Ahora mismo no tenemos productos ${listJoin(label, lang)} en la carta. ${note}`, `Agora mesmo non temos produtos ${listJoin(label, lang)} na carta. ${note}`),
      cites: source,
      evidence,
    };
  }
  const some = (items, max = 5) => {
    const shown = items.slice(0, max).map((i) => i.name);
    const more = items.length - shown.length;
    return more > 0 ? `${shown.join(', ')} ${L(lang, 'y', 'e')} ${more} ${L(lang, 'más', 'máis')}` : listJoin(shown, lang);
  };
  const count = (n) => (n === 1
    ? L(lang, `1 producto ${listJoin(one, lang)}`, `1 produto ${listJoin(one, lang)}`)
    : L(lang, `${n} productos ${listJoin(label, lang)}`, `${n} produtos ${listJoin(label, lang)}`));
  const card = (items) => [{
    type: 'menu',
    title: L(lang, `Productos ${listJoin(label, lang)}`, `Produtos ${listJoin(label, lang)}`),
    rows: menuRows(items, lang),
  }];
  // «¿Hacéis tartas veganas?» pregunta por las tartas: se contesta de esa categoría y después del resto.
  const cat = categoryOf(signals.text, catalog);
  if (cat) {
    const inCat = list.filter((i) => i.category === cat.id);
    const rest = list.filter((i) => i.category !== cat.id);
    if (!inCat.length) {
      return {
        text: L(
          lang,
          `En «${cat.name}» no tenemos nada ${listJoin(one, lang)}. Sí lo ${rest.length > 1 ? 'son' : 'es'}: ${some(rest)}. ${note}`,
          `En «${cat.name}» non temos nada ${listJoin(one, lang)}. Si o ${rest.length > 1 ? 'son' : 'é'}: ${some(rest)}. ${note}`,
        ),
        cards: card(rest),
        cites: source,
        evidence: [{ step: 'allergens', ok: true, detail: `ninguno de «${cat.name}» cumple: ${label.join(', ')}; ${rest.length} del resto sí` }],
      };
    }
    if (rest.length) {
      return {
        text: L(
          lang,
          `En «${cat.name}» tenemos ${count(inCat.length)}: ${some(inCat)}. En el resto de la carta: ${some(rest)}. ${note}`,
          `En «${cat.name}» temos ${count(inCat.length)}: ${some(inCat)}. No resto da carta: ${some(rest)}. ${note}`,
        ),
        cards: card([...inCat, ...rest]),
        cites: source,
        evidence,
      };
    }
  }
  return {
    text: L(lang, `Tenemos ${count(list.length)}: ${some(list)}. ${note}`, `Temos ${count(list.length)}: ${some(list)}. ${note}`),
    cards: card(list),
    cites: source,
    evidence,
  };
}

// «¿El brownie lleva gluten?», «¿qué lleva la tarta de queso?»
export function answerContains({ biz, catalog, lang, signals }) {
  const found = findItems(signals.text, catalog);
  const ids = [...new Set(found.lines.map((l) => l.item_id))];
  if (ids.length !== 1) return null;
  const item = catalog.byId.get(ids[0]);
  const names = ALLERGEN_NAMES[lang === 'gl' ? 'gl' : 'es'];
  const has = lineAllergens(catalog, { item_id: item.id, options: found.lines[0].options });
  const asked = signals.diet.avoid;
  const source = [cite(L(lang, 'Carta y alérgenos', 'Carta e alérxenos'), 'catalog.json', item.description)];
  const evidence = [{ step: 'allergens', ok: true, detail: `${item.name}: ${has.length ? has.join(', ') : 'sin alérgenos declarados'}` }];
  const note = safetyNote(biz, lang);
  let text;
  if (asked.length) {
    const yes = asked.filter((a) => has.includes(a));
    const no = asked.filter((a) => !has.includes(a));
    const parts = [];
    if (yes.length) parts.push(L(lang, `${item.name} contiene ${listJoin(yes.map((a) => names[a]), lang)}.`, `${item.name} contén ${listJoin(yes.map((a) => names[a]), lang)}.`));
    if (no.length) {
      const list = no.map((a) => names[a]);
      const plural = list.length > 1 || /s$/.test(list[0]);
      // Sin un «sí» delante, se nombra el producto: «el pan» puede ser la barra o los bollos de leche.
      const lead = yes.length ? L(lang, 'En cambio, no', 'En cambio, non') : L(lang, `${item.name}: no`, `${item.name}: non`);
      parts.push(L(lang, `${lead} ${plural ? 'constan' : 'consta'} ${listJoin(list, lang)} entre sus alérgenos declarados.`, `${lead} ${plural ? 'constan' : 'consta'} ${listJoin(list, lang)} entre os seus alérxenos declarados.`));
    }
    text = `${parts.join(' ')} ${note}`;
  } else {
    text = has.length
      ? L(lang, `${item.name} contiene ${listJoin(has.map((a) => names[a]), lang)}. ${note}`, `${item.name} contén ${listJoin(has.map((a) => names[a]), lang)}. ${note}`)
      : L(lang, `${item.name} no tiene alérgenos declarados. ${note}`, `${item.name} non ten alérxenos declarados. ${note}`);
  }
  return { text, cites: source, evidence };
}

// «¿El croissant es vegano?», «¿tenéis brownie sin gluten?»: se pregunta por un producto, no por la lista entera.
export function answerSuits({ biz, catalog, lang, signals }) {
  const ids = [...new Set(signals.items.lines.map((l) => l.item_id))];
  if (ids.length !== 1 || signals.items.ambiguous.length) return null;
  const item = catalog.byId.get(ids[0]);
  const { avoid, tags } = signals.diet;
  if (!tags.length) return avoid.length ? answerContains({ biz, catalog, lang, signals }) : null;
  const key = lang === 'gl' ? 'gl' : 'es';
  const names = ALLERGEN_NAMES[key];
  const has = lineAllergens(catalog, { item_id: item.id, options: signals.items.lines[0].options });
  const fits = (t) => item.tags.includes(t) || (t === 'vegetariano' && item.tags.includes('vegano'));
  const yes = tags.filter(fits).map((t) => TAG_ONE[key][t]);
  const no = tags.filter((t) => !fits(t)).map((t) => TAG_ONE[key][t]);
  const parts = [];
  if (yes.length) parts.push(L(lang, `Sí: ${item.name} es un producto ${listJoin(yes, lang)}.`, `Si: ${item.name} é un produto ${listJoin(yes, lang)}.`));
  if (no.length) parts.push(L(lang, `${yes.length ? 'Pero no' : `No: ${item.name} no`} figura como ${listJoin(no, lang)} en la carta.`, `${yes.length ? 'Pero non' : `Non: ${item.name} non`} figura como ${listJoin(no, lang)} na carta.`));
  parts.push(has.length
    ? L(lang, `Contiene ${listJoin(has.map((a) => names[a]), lang)}.`, `Contén ${listJoin(has.map((a) => names[a]), lang)}.`)
    : L(lang, 'No tiene alérgenos declarados.', 'Non ten alérxenos declarados.'));
  return {
    text: `${parts.join(' ')} ${safetyNote(biz, lang)}`,
    cites: [cite(L(lang, 'Carta y alérgenos', 'Carta e alérxenos'), 'catalog.json', item.description)],
    evidence: [{ step: 'allergens', ok: true, detail: `${item.name}: etiquetas ${item.tags.join(', ') || 'ninguna'}; alérgenos ${has.join(', ') || 'ninguno'}` }],
  };
}

// «¿Cuánto tarda un balayage?»: la duración de un servicio sale del catálogo.
export function answerDuration({ catalog, lang, signals }) {
  if (!/\b(?:cuanto (?:tarda|tardais|tardan|dura|duran|se tarda|tiempo)|que duracion|duracion de|canto (?:tarda|dura))\b/.test(signals.norm ?? '')) return null;
  const ids = [...new Set(signals.items.lines.map((l) => l.item_id))];
  if (ids.length !== 1 || signals.items.ambiguous.length) return null;
  const item = catalog.byId.get(ids[0]);
  if (!item?.duration) return null;
  return {
    text: L(
      lang,
      `${item.name}: unos ${item.duration} minutos (${item.price_from ? 'desde ' : ''}${money(item.price_cents, lang)}).`,
      `${item.name}: uns ${item.duration} minutos (${item.price_from ? 'desde ' : ''}${money(item.price_cents, lang)}).`,
    ),
    cites: [cite(L(lang, 'Carta y catálogo', 'Carta e catálogo'), 'catalog.json')],
    evidence: [{ step: 'catalog', ok: true, detail: `${item.name}: ${item.duration} min` }],
  };
}

// «¿Cuántas raciones tiene la tarta de queso?», «¿para cuántas personas hacéis las tartas?»: las opciones
// de un producto, o las de una categoría, con su precio. Salen del catálogo, como el resto de precios.
const OPTION_WORDS = {
  raciones: ['racion', 'raciones', 'porcion', 'porciones', 'persona', 'personas', 'tamano', 'tamanos', 'racions', 'porcions', 'persoas'],
};

function askedOptionGroup(ids, catalog, norm) {
  for (const id of ids) {
    const group = catalog.options?.[id];
    if (!group?.choices?.length) continue;
    // Solo letras y números: el nombre del grupo acaba dentro de una expresión regular.
    const words = [...new Set([id, ...normalize(group.name ?? '').split(' '), ...(OPTION_WORDS[id] ?? [])].map((w) => normalize(w).replace(/[^a-z0-9]+/g, '')))].filter((w) => w.length > 2);
    if (new RegExp(`\\b(?:cuantas|cuantos|cantas|cantos|cuales|cales|que) (?:\\w+ )?(?:${words.join('|')})\\b`).test(norm)) return { id, group };
  }
  return null;
}

export function answerOptions({ biz, catalog, lang, signals }) {
  const ids = [...new Set(signals.items.lines.map((l) => l.item_id))];
  if (ids.length > 1) return null;
  const source = [cite(L(lang, 'Carta y catálogo', 'Carta e catálogo'), 'catalog.json')];
  if (ids.length === 1) {
    const item = catalog.byId.get(ids[0]);
    const asked = item?.price_cents != null ? askedOptionGroup(item.options ?? [], catalog, signals.norm) : null;
    if (!asked) return null;
    return {
      text: optionPrices(item, asked.group, lang),
      cites: source,
      evidence: [{ step: 'catalog', ok: true, detail: `${item.name}: ${asked.group.choices.length} opciones de ${normalize(asked.group.name ?? '')}` }],
    };
  }
  // Sin un producto concreto («las tartas»): los tamaños de la categoría, sus opciones obligatorias, y lo que
  // suma cada uno. Las opcionales («¿qué leche tenéis para el café?») no: no son un tamaño.
  const cat = categoryOf(signals.text, catalog);
  const items = cat ? catalog.items.filter((i) => i.category === cat.id && i.price_cents != null) : [];
  const required = [...new Set(items.flatMap((i) => i.options ?? []))].filter((id) => catalog.options?.[id]?.required);
  const asked = askedOptionGroup(required, catalog, signals.norm);
  if (!asked) return null;
  const { group } = asked;
  const base = group.choices.filter((c) => !c.delta).map((c) => choiceName(c, lang));
  const more = group.choices.filter((c) => c.delta).map((c) => `${choiceName(c, lang)}, +${money(deltaCents(c), lang)}`);
  let note = '';
  if (more.length && base.length) note = L(lang, ` Los precios de la carta son para ${listJoin(base, lang)}; ${more.join('; ')}.`, ` Os prezos da carta son para ${listJoin(base, lang)}; ${more.join('; ')}.`);
  else if (more.length) note = L(lang, ` Sobre el precio de la carta: ${more.join('; ')}.`, ` Sobre o prezo da carta: ${more.join('; ')}.`);
  return {
    text: `${cat.name}: ${orJoin(group.choices.map((c) => choiceName(c, lang)), lang)}.${note}`,
    cards: [{
      type: 'menu',
      title: base.length && more.length ? `${cat.name} (${listJoin(base, lang)})` : cat.name,
      rows: menuRows(items.filter((i) => i.options?.includes(asked.id)), lang),
    }],
    cites: source,
    evidence: [{ step: 'catalog', ok: true, detail: `categoría «${cat.name}»: ${group.choices.length} opciones de ${normalize(group.name ?? '')}` }],
    chips: biz?.capabilities?.includes('order') ? [orderChip(lang)] : [],
  };
}

function byTopic(topic, { biz, catalog, lang, signals, now }) {
  const hasHours = Object.values(biz.hours ?? {}).some((r) => r?.length);
  const hasCatalog = catalog.items.length > 0;
  if (topic === 'price') return hasCatalog ? answerPrice({ biz, catalog, lang, signals }) : null;
  if (topic === 'hours') return hasHours ? answerHours({ biz, lang, signals, now }) : null;
  if (topic === 'phone') return answerPhone({ biz, lang });
  if (topic === 'address') {
    if (!biz.address) return null;
    // «aparcamiento», «cómo llegar» tienen más detalle en el documento: que lo cuente la búsqueda.
    if (/\b(?:aparcamiento|aparcar|parking|llegar|autobus|bus|metro|estacionar|estacionamiento|transporte|cerca de)\b/.test(signals.norm)) return null;
    return answerAddress({ biz, lang });
  }
  if (topic === 'menu') return hasCatalog ? answerMenu({ biz, catalog, lang, signals }) : null;
  return null;
}

// -> Reply | null (null: que responda la búsqueda con el modelo)
export function infoReply({ biz, catalog, lang, signals, now }) {
  const topic = signals.topic;
  const catalogHasData = hasAllergenData(catalog);
  const dietCue = signals.diet.free || asksContains(signals.text) || /\b(?:alerg\w*|intoleran\w*|celiac\w*|vegan\w*|vegetarian\w*|puedo (?:comer|pedir|tomar))\b/.test(signals.norm);
  const dietAsked = dietCue && (signals.diet.avoid.length > 0 || signals.diet.tags.length > 0);
  if (dietAsked && catalogHasData) {
    if (asksContains(signals.text) && signals.items.lines.length) {
      const r = answerContains({ biz, catalog, lang, signals });
      if (r) return r;
    }
    // Con un producto nombrado y sin pedir la lista («qué», «algo», «opciones»), se contesta de ese producto.
    const aboutOne = signals.items.lines.length && !signals.asks_options && topic !== 'menu'
      && !/\b(?:que|algo|algun[ao]?s?|opciones|cuales|aparte|ademas|otr[ao]s?)\b/.test(signals.norm);
    if (aboutOne) {
      const r = answerSuits({ biz, catalog, lang, signals });
      if (r) return r;
    }
    if (signals.diet.free || signals.diet.tags.length || signals.asks_options || topic === 'menu') return answerDiet({ biz, catalog, lang, signals });
    if (signals.items.lines.length) {
      const r = answerContains({ biz, catalog, lang, signals });
      if (r) return r;
    }
    // «No puedo tomar gluten ni lactosa», sin más: quiere saber qué sí puede.
    if (!signals.items.lines.length) return answerDiet({ biz, catalog, lang, signals });
  }
  if (asksContains(signals.text) && signals.items.lines.length && catalogHasData) {
    const r = answerContains({ biz, catalog, lang, signals });
    if (r) return r;
  }
  const duration = answerDuration({ catalog, lang, signals });
  if (duration) return duration;
  const options = answerOptions({ biz, catalog, lang, signals });
  if (options) return options;
  if (topic) {
    const r = byTopic(topic, { biz, catalog, lang, signals, now });
    if (r || topic !== 'menu') return r;
  }
  if (signals.items.lines.length && !signals.process_question && /(?:^|\s)(?:tenei?s|teneis|tienen|haceis|hacen)\b|^hay\b|\bque hay\b/.test(signals.norm)) {
    return answerPrice({ biz, catalog, lang, signals });
  }
  // «¿Qué tartas hay?» enseña la carta; «¿con cuánta antelación hay que encargar…?» no pregunta qué hay.
  if (categoryOf(signals.text, catalog) && /\b(?:tenei?s|teneis|hay(?! que)|tienen|haceis|hacen|ofreceis|tedes|tendes|facedes)\b/.test(signals.norm)) {
    const r = answerMenu({ biz, catalog, lang, signals });
    // «¿Tenéis tarta de manzana?»: de eso no hay, y se dice antes de enseñar lo que sí.
    const amb = signals.items.ambiguous.find((a) => a.variant);
    if (amb && !signals.items.lines.length) r.text = `${L(lang, `No tenemos ${amb.name} de ${amb.variant}.`, `Non temos ${amb.name} de ${amb.variant}.`)} ${r.text}`;
    return r;
  }
  return null;
}

// Varias respuestas calculadas para un mensaje con varias preguntas («¿dónde estáis y a qué hora abrís?»,
// «¿cuánto cuesta el brownie y lleva frutos secos?»). Vacío si hay que recurrir a la búsqueda.
export function infoReplies(ctx) {
  const { signals } = ctx;
  const out = [];
  const add = (r) => {
    if (r && !out.some((o) => o.text === r.text)) out.push(r);
  };
  // El precio primero: infoReply contesta de alérgenos en cuanto oye «lleva» y se lo saltaría.
  if (signals.topic === 'price' && asksContains(signals.text) && signals.items.lines.length) add(byTopic('price', ctx));
  add(infoReply(ctx));
  for (const t of (signals.topics ?? []).slice(0, 3)) {
    if (t !== signals.topic) add(byTopic(t, ctx));
  }
  return out;
}

