import {
  MAX_REPLY_TEXT,
  mapReply,
  replyTextForAppointment,
} from './whatsapp-reply';

describe('mapeo de respuestas de WhatsApp (DX-126)', () => {
  it.each([
    ['CONFIRM', 'Confirmar'],
    ['CANCEL', 'Cancelar'],
    ['CALL_ME', 'Llamarme'],
  ] as const)('el botón %s es su acción (DX-005)', (payload, text) => {
    expect(mapReply({ type: 'BUTTON', payload, text })).toEqual({
      kind: payload,
    });
  });

  it('un botón con un payload desconocido es texto (no cambia la cita)', () => {
    expect(
      mapReply({ type: 'BUTTON', payload: 'RESCHEDULE', text: 'Cambiar hora' }),
    ).toEqual({
      kind: 'TEXT',
      text: 'Cambiar hora',
    });
  });

  it('un texto libre no se pierde: queda tal cual para la cita', () => {
    expect(
      mapReply({
        type: 'TEXT',
        text: '  Llego 10 minutos tarde,\n¿hay problema?  ',
      }),
    ).toEqual({ kind: 'TEXT', text: 'Llego 10 minutos tarde, ¿hay problema?' });
  });

  it('«Confirmo» escrito a mano es texto: solo los botones cambian el estado', () => {
    expect(mapReply({ type: 'TEXT', text: 'Confirmo' })).toEqual({
      kind: 'TEXT',
      text: 'Confirmo',
    });
  });

  it.each(['BAJA', 'baja', 'STOP', 'No más'])(
    '«%s» es la baja de DX-128',
    (text) => {
      expect(mapReply({ type: 'TEXT', text })).toEqual({
        kind: 'OPT_OUT',
        text,
      });
    },
  );

  it('una foto o un audio se anotan sin su contenido', () => {
    expect(mapReply({ type: 'OTHER', messageType: 'image' })).toEqual({
      kind: 'TEXT',
      text: '(Envió una imagen)',
    });
    expect(mapReply({ type: 'OTHER', messageType: 'audio' })).toEqual({
      kind: 'TEXT',
      text: '(Envió un audio)',
    });
    expect(mapReply({ type: 'OTHER', messageType: 'unsupported' })).toEqual({
      kind: 'TEXT',
      text: '(Envió un mensaje sin texto)',
    });
  });

  it('el texto se recorta al tope de la BD con «…» y nunca queda vacío', () => {
    const long = replyTextForAppointment('a'.repeat(MAX_REPLY_TEXT + 50));
    expect([...long]).toHaveLength(MAX_REPLY_TEXT);
    expect(long.endsWith('…')).toBe(true);
    expect(replyTextForAppointment(' ​\n ')).toBe('(mensaje vacío)');
  });
});
