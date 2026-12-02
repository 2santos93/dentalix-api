/**
 * Stacks aptos para el log (DX-023). `error.stack` empieza por
 * "Nombre: mensaje", y el mensaje puede llevar datos: los de Prisma imprimen
 * la query con sus argumentos (el nombre del paciente, su documento...) y un
 * `new Error(\`... ${dato}\`)` lleva lo que el código interpoló. Solo los
 * marcos "at ..." son seguros, así que es lo único que se conserva.
 */
export function stackFrames(error: Error): string[] {
  return (error.stack ?? '').split('\n').filter((line) => /^\s+at /.test(line));
}

/** `header` (por defecto el nombre del error) seguido de los marcos. */
export function stackWithoutMessage(
  error: Error,
  header: string = error.name,
): string {
  return [header, ...stackFrames(error)].join('\n');
}

/**
 * Un marco real de V8: termina en `:línea:columna` (con o sin paréntesis),
 * o es `native` / `<anonymous>`. Una línea del mensaje que empiece por «at»
 * («at Juan Pérez (V-12345678)») no lo cumple.
 */
const REAL_FRAME = /^\s+at (?:.+ \()?(?:.+:\d+:\d+|native|<anonymous>)\)?$/;

/**
 * DX-087: stack apto para el servicio de errores. Más estricto que
 * `stackWithoutMessage`: primero quita la cabecera entera («Nombre:
 * mensaje», con TODAS las líneas del mensaje, aunque alguna empiece por
 * «at»), y después se queda solo con las líneas con forma de marco real.
 */
export function reportableStack(error: Error): string {
  let lines = (error.stack ?? '').split('\n');
  const header = (
    error.message ? `${error.name}: ${error.message}` : error.name
  ).split('\n');
  if (header.every((line, i) => lines[i] === line)) {
    lines = lines.slice(header.length);
  }
  return [error.name, ...lines.filter((line) => REAL_FRAME.test(line))].join(
    '\n',
  );
}

/**
 * Copia del error para el servicio de errores (DX-087): mismo nombre, SIN
 * mensaje, con `reportableStack` y la cadena `cause` tratada igual (hasta 5
 * niveles). El SDK no ve nunca el mensaje ni sus líneas.
 */
export function reportableError(error: unknown, depth = 0): Error {
  const copy = new Error('');
  if (!(error instanceof Error)) {
    copy.name = 'NonError';
    copy.stack = copy.name;
    return copy;
  }
  copy.name = error.name;
  copy.stack = reportableStack(error);
  if (error.cause !== undefined && depth < 5) {
    copy.cause = reportableError(error.cause, depth + 1);
  }
  return copy;
}
