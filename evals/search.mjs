// Calidad de la búsqueda en el conocimiento del obrador: para cada pregunta de search-*.jsonl, ¿sale arriba la
// sección que la contesta? Y para lo que no está en los documentos, ¿se queda sin respuesta?
//   node evals/search.mjs             por palabras (sin modelo ni Qdrant): lo mismo que comprueban los tests
//   node evals/search.mjs --hybrid    palabras + embeddings, como en una conversación (necesita el modelo local y Qdrant)
//   node evals/search.mjs -v          enseña cada fallo
// «tuning» se usó para ajustar sinónimos y raíces. «blind» no: mide si lo ajustado sirve para preguntas nuevas,
// así que no se arregla nada mirándolo; si hace falta, se escribe otro conjunto.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SLUG = 'pasteleria';
const args = process.argv.slice(2);
const hybrid = args.includes('--hybrid');
const verbose = args.includes('-v');
// La medida híbrida usa una colección de pruebas, no la de desarrollo.
if (hybrid) process.env.KB_PREFIX ||= 'lab_';
const {
  ANSWERABLE_LEXICAL, NO_DATA_SCORE, chunksOf, lexical, retrieve, syncBusiness,
} = await import('../engine/biz/kb.mjs');

if (hybrid) await syncBusiness(SLUG);
const chunks = chunksOf(SLUG);
for (const name of ['search-tuning', 'search-blind']) {
  const rows = fs.readFileSync(path.join(HERE, `${name}.jsonl`), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  const tally = { top1: 0, top3: 0, has: 0, none: 0, noneOk: 0 };
  const misses = [];
  for (const row of rows) {
    let ranked;
    if (hybrid) {
      const r = await retrieve(SLUG, row.q, { k: 4 });
      if (r.degraded) throw new Error(`la búsqueda híbrida no está disponible (${r.why ?? 'sin modelo o Qdrant'})`);
      ranked = r.hits.map((h) => [h.score, h.heading]);
    } else {
      const scores = lexical(SLUG, chunks, row.q);
      ranked = chunks.map((c, i) => [scores[i], c.heading]).sort((a, b) => b[0] - a[0]).slice(0, 4);
    }
    if (!row.h.length) {
      tally.none += 1;
      // Sin modelo que lo juzgue, por debajo de este listón no se contesta con el texto de una sección.
      if (ranked[0][0] < (hybrid ? NO_DATA_SCORE : ANSWERABLE_LEXICAL)) tally.noneOk += 1;
      else misses.push(`  sin respuesta, pero ${ranked[0][0].toFixed(2)} «${ranked[0][1]}» ← ${row.q}`);
      continue;
    }
    tally.has += 1;
    const at = ranked.findIndex(([, h]) => row.h.includes(h));
    if (at === 0) tally.top1 += 1;
    if (at >= 0 && at < 3) tally.top3 += 1;
    if (at !== 0) misses.push(`  ${at < 0 ? 'fuera' : `puesto ${at + 1}`}: ${ranked.slice(0, 3).map(([s, h]) => `${s.toFixed(2)} ${h}`).join(' | ')} ← ${row.q}`);
  }
  console.log(`${name} (${hybrid ? 'híbrida' : 'palabras'}): primera ${tally.top1}/${tally.has} · entre las tres ${tally.top3}/${tally.has} · sin respuesta bien ${tally.noneOk}/${tally.none}`);
  if (verbose) for (const m of misses) console.log(m);
}
