import test from 'node:test';
import assert from 'node:assert/strict';
import {
  applyToCart, findItems, lineAllergens, mergeLines, optionLabel, pickChoice, priceLine, priceOrder, sizeAsked,
} from './orders.mjs';
import { getBusiness } from './store.mjs';

const { catalog } = getBusiness('pasteleria');
const ids = (text) => findItems(text, catalog).lines.map((l) => [l.item_id, l.qty]);

test('cantidades en cifra, en letra, por docenas y por pares', () => {
  assert.deepEqual(ids('dos palmeras'), [['palmera', 2]]);
  assert.deepEqual(ids('3 brownies'), [['brownie', 3]]);
  assert.deepEqual(ids('media docena de palmeras'), [['palmera', 6]]);
  assert.deepEqual(ids('una docena de palmeras'), [['palmera', 12]]);
  assert.deepEqual(ids('un par de milhojas'), [['milhojas', 2]]);
  assert.deepEqual(ids('palmera x3'), [['palmera', 3]]);
  // Cuarenta son cuarenta: una cantidad grande no se queda en una unidad sin avisar.
  assert.deepEqual(ids('quiero 40 palmeras'), [['palmera', 40]]);
  assert.deepEqual(ids('31 eclairs'), [['eclair', 31]]);
  assert.deepEqual(ids('dúas palmeiras'), [['palmera', 2]]);
});

test('el sabor sin repetir el nombre: «2 tartas de santiago y 1 de limón»', () => {
  assert.deepEqual(ids('quiero 2 tartas de santiago y 1 de limón para recoger mañana'), [['tarta-santiago', 2], ['tarta-limon', 1]]);
  assert.deepEqual(ids('una tarta de santiago y otra de limón'), [['tarta-santiago', 1], ['tarta-limon', 1]]);
  assert.deepEqual(ids('2 de santiago y 1 de limón'), [['tarta-santiago', 2], ['tarta-limon', 1]]);
  assert.deepEqual(ids('2 tartas de santiago, 1 de limón y 1 de queso'), [['tarta-santiago', 2], ['tarta-limon', 1], ['tarta-queso', 1]]);
  assert.deepEqual(ids('una tarta de santiago y una tarta de limón'), [['tarta-santiago', 1], ['tarta-limon', 1]]);
});

test('producto ambiguo: «una tarta» no se decide sola', () => {
  const found = findItems('una tarta', catalog);
  assert.equal(found.lines.length, 0);
  assert.equal(found.ambiguous[0].key, 'tarta');
  assert.equal(found.ambiguous[0].candidates.length, 6);
  // «Tarta» se entiende; «de manzana» no es ninguna de la carta, y se guarda para decirlo.
  assert.equal(findItems('una tarta de manzana', catalog).ambiguous[0].variant, 'manzana');
  assert.equal(findItems('una tarta de regalo', catalog).ambiguous[0].variant, undefined);
});

test('erratas en productos de una palabra', () => {
  assert.equal(findItems('una tartaletta', catalog).lines[0].item_id, 'tartaleta');
  assert.equal(findItems('una tartaletta', catalog).lines[0].fuzzy, true);
});

test('lo que no está en la carta se nombra', () => {
  assert.deepEqual(findItems('una pizza y una palmera', catalog).unknown, ['pizza']);
  // Un número que no cuenta productos no pide nada: ni la edad ni la gente, tampoco en gallego.
  assert.deepEqual(findItems('tengo 45 años y quiero una palmera', catalog).unknown, []);
  assert.deepEqual(findItems('Quero unha tarta de queixo para 12 persoas', catalog).unknown, []);
});

test('opciones: las raciones se leen del texto', () => {
  const [line] = findItems('una tarta de queso para 12 personas', catalog).lines;
  assert.equal(line.options.raciones, '12');
  assert.equal(optionLabel(catalog, line), '12 raciones');
  const sizes = (text) => findItems(text, catalog).lines.map((l) => [l.item_id, l.qty, l.options.raciones]);
  assert.deepEqual(sizes('la sacher de 12'), [['tarta-chocolate', 1, '12']]);
  assert.deepEqual(sizes('Quero unha tarta de queixo para 12 persoas'), [['tarta-queso', 1, '12']]);
  assert.deepEqual(sizes('unha torta de Santiago de vinte racións'), [['tarta-santiago', 1, '20']]);
  // La misma tarta en dos tamaños son dos líneas; quien se corrige se queda con lo último.
  assert.deepEqual(sizes('quiero dos tartas de queso, una de 8 y otra de 12'), [['tarta-queso', 1, '8'], ['tarta-queso', 1, '12']]);
  assert.deepEqual(sizes('cuatro tartas de queso, dos de 8 y dos de 12'), [['tarta-queso', 2, '8'], ['tarta-queso', 2, '12']]);
  assert.deepEqual(sizes('una tarta de queso de 8, no, mejor de 12'), [['tarta-queso', 1, '12']]);
});

test('una opción sin producto queda suelta para lo que ya esté en el pedido', () => {
  assert.deepEqual(findItems('12 raciones', catalog).strayOptions, [{ group: 'raciones', choice: '12' }]);
  // La respuesta a «¿Para cuántas raciones?» escrita a mano.
  const pick = (text) => pickChoice(catalog, 'raciones', text);
  for (const text of ['12', 'doce', 'la de 12', 'para 12 persoas', 'mejor de 12']) assert.deepEqual(pick(text), { choice: '12' }, text);
  assert.deepEqual(pick('la grande'), { choice: '20' });
  assert.deepEqual(pick('la pequeña'), { choice: '8' });
  assert.equal(pick('15').unknown, 15);
  // Una hora, una fecha o un teléfono no son un tamaño.
  for (const text of ['a las 5', 'el 12', '12:30', '666 123 456', 'Marcos']) assert.equal(pick(text), null, text);
  assert.equal(sizeAsked('una tarta para 30 personas'), 30);
  assert.equal(sizeAsked('para las 9'), null);
});

test('modos: añadir, fijar y quitar', () => {
  assert.equal(findItems('dos palmeras', catalog).mode, 'add');
  assert.equal(findItems('mejor tres palmeras', catalog).mode, 'set');
  assert.equal(findItems('quita la palmera', catalog).mode, 'remove');
});

test('el carrito fusiona lo igual y distingue opciones distintas', () => {
  const a = { item_id: 'tarta-queso', qty: 1, options: { raciones: '8' } };
  const b = { item_id: 'tarta-queso', qty: 2, options: { raciones: '8' } };
  const c = { item_id: 'tarta-queso', qty: 1, options: { raciones: '12' } };
  assert.deepEqual(mergeLines([a, b, c]).map((l) => l.qty), [3, 1]);
});

test('fijar cambia la cantidad y quitar elimina la línea', () => {
  const cart = applyToCart([], findItems('dos palmeras y un brownie', catalog)).lines;
  assert.equal(cart.reduce((n, l) => n + l.qty, 0), 3);
  const fixed = applyToCart(cart, findItems('mejor cinco palmeras', catalog));
  assert.equal(fixed.lines.find((l) => l.item_id === 'palmera').qty, 5);
  const removed = applyToCart(cart, findItems('quita el brownie', catalog));
  assert.deepEqual(removed.removed, ['brownie']);
  assert.equal(removed.lines.length, 1);
});

test('el precio lo calcula el motor, opciones incluidas, en céntimos', () => {
  assert.equal(priceLine(catalog, { item_id: 'tarta-queso', qty: 1, options: { raciones: '8' } }).total_cents, 2200);
  assert.equal(priceLine(catalog, { item_id: 'tarta-queso', qty: 1, options: { raciones: '12' } }).total_cents, 3000);
  assert.equal(priceLine(catalog, { item_id: 'tarta-queso', qty: 2, options: { raciones: '20' } }).total_cents, 8000);
  const order = priceOrder(catalog, applyToCart([], findItems('dos palmeras y una tarta de queso de 12 raciones', catalog)).lines);
  assert.equal(order.total_cents, 2 * 220 + 3000);
  assert.equal(order.count, 3);
});

test('los importes con decimales no acumulan error', () => {
  assert.equal(priceLine(catalog, { item_id: 'eclair', qty: 3, options: {} }).total_cents, 960);
});

test('un producto que ya no existe no entra en la cuenta', () => {
  assert.equal(priceOrder(catalog, [{ item_id: 'desaparecido', qty: 1, options: {} }]).total_cents, 0);
});

test('alérgenos de una línea', () => {
  assert.deepEqual(lineAllergens(catalog, { item_id: 'brownie', options: {} }).sort(), ['frutos_secos', 'huevos', 'lacteos']);
  assert.deepEqual(lineAllergens(catalog, { item_id: 'nada', options: {} }), []);
});
