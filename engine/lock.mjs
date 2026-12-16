// Cerrojo por clave dentro del proceso: lo que comparte clave se ejecuta de uno en uno y en orden de llegada.
// El motor es un solo proceso, así que basta para que dos peticiones a la vez sobre lo mismo (dos pulsaciones de
// «Confirmar», un reintento que llega mientras la primera sigue en marcha) no lean el mismo estado y escriban
// las dos. No sustituye a una transacción entre procesos: no hay otro proceso que escriba estos datos.
const tails = new Map();

export async function withLock(key, fn) {
  const prev = tails.get(key) ?? Promise.resolve();
  let release;
  const mine = new Promise((resolve) => { release = resolve; });
  const tail = prev.then(() => mine);
  tails.set(key, tail);
  await prev;
  try {
    return await fn();
  } finally {
    release();
    // Si nadie más se puso a la cola, la clave no se queda guardada para siempre.
    if (tails.get(key) === tail) tails.delete(key);
  }
}

export const lockCount = () => tails.size;
