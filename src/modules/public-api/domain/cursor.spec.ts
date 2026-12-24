import { decodeCursor, encodeCursor, toPage } from './cursor';

const id = 'b3f1c9d2-1111-4222-8333-444455556666';

describe('cursor de la API pública (DX-578)', () => {
  it('ida y vuelta', () => {
    const cursor = { at: new Date('2027-01-10T12:00:00.123Z'), id };
    expect(decodeCursor(encodeCursor(cursor))).toEqual(cursor);
  });

  it.each(['', 'x', Buffer.from('12|no-uuid').toString('base64url')])(
    'rechaza %p',
    (raw) => expect(decodeCursor(raw)).toBeNull(),
  );

  it('solo hay página siguiente si sobra una fila', () => {
    const at = new Date(0);
    const row = { at, id };
    expect(toPage([row, row], 2, (r) => r).nextCursor).toBeNull();
    const page = toPage([row, row, row], 2, (r) => r);
    expect(page.data).toHaveLength(2);
    expect(page.nextCursor).toBe(encodeCursor(row));
    expect(toPage([], 2, (r: typeof row) => r)).toEqual({
      data: [],
      nextCursor: null,
    });
  });
});
