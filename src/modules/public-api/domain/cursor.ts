/** DX-578: posición en una lista ordenada por instante e id. */
export interface Cursor {
  instant: Date;
  id: string;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function encodeCursor(cursor: Cursor): string {
  return Buffer.from(`${cursor.instant.getTime()}|${cursor.id}`).toString(
    'base64url',
  );
}

/** null si no lo escribió `encodeCursor`. */
export function decodeCursor(raw: string): Cursor | null {
  const [time, id, ...rest] = Buffer.from(raw, 'base64url')
    .toString('utf8')
    .split('|');
  if (rest.length > 0 || !/^-?\d{1,15}$/.test(time) || !UUID.test(id ?? '')) {
    return null;
  }
  return { instant: new Date(Number(time)), id };
}

/** Se pide una fila de más para saber si hay otra página. */
export function toPage<T>(
  rows: T[],
  limit: number,
  cursorOf: (row: T) => Cursor,
): { data: T[]; nextCursor: string | null } {
  const data = rows.slice(0, limit);
  const last = data.at(-1);
  return {
    data,
    nextCursor:
      rows.length > limit && last ? encodeCursor(cursorOf(last)) : null,
  };
}
