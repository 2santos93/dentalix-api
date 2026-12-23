import {
  parseWebhookEvents,
  webhookPhoneNumberIds,
} from './whatsapp-webhook-payload';

function body(
  value: Record<string, unknown>,
  phoneNumberId = '106540352242922',
) {
  return {
    object: 'whatsapp_business_account',
    entry: [
      {
        id: '102290129340398',
        changes: [
          {
            field: 'messages',
            value: {
              messaging_product: 'whatsapp',
              metadata: {
                display_phone_number: '584121112233',
                phone_number_id: phoneNumberId,
              },
              ...value,
            },
          },
        ],
      },
    ],
  };
}

describe('cuerpo del webhook de Meta (DX-126)', () => {
  it('lee los estados con su wamid, hora y código de error', () => {
    const events = parseWebhookEvents(
      body({
        statuses: [
          {
            id: 'wamid.A',
            status: 'delivered',
            timestamp: '1765900000',
            recipient_id: '584141234567',
          },
          {
            id: 'wamid.B',
            status: 'failed',
            timestamp: '1765900001',
            errors: [{ code: 131026, title: 'x' }],
          },
          { id: 'wamid.C', status: 'deleted' },
        ],
      }),
    );
    expect(events).toEqual([
      {
        kind: 'STATUS',
        phoneNumberId: '106540352242922',
        providerMessageId: 'wamid.A',
        status: 'delivered',
        at: new Date(1765900000 * 1000),
        errorCode: null,
        callbackId: null,
        recipientId: '584141234567',
      },
      {
        kind: 'STATUS',
        phoneNumberId: '106540352242922',
        providerMessageId: 'wamid.B',
        status: 'failed',
        at: new Date(1765900001 * 1000),
        errorCode: '131026',
        callbackId: null,
        recipientId: null,
      },
    ]);
  });

  it('DX-126-bis: lee biz_opaque_callback_data solo si es un UUID', () => {
    const id = '0F8FAD5B-D9CB-469F-A165-70867728950E';
    const events = parseWebhookEvents(
      body({
        statuses: [
          { id: 'wamid.A', status: 'sent', biz_opaque_callback_data: id },
          {
            id: 'wamid.B',
            status: 'sent',
            biz_opaque_callback_data: "x' OR 1=1",
          },
        ],
      }),
    );
    expect(events.map((e) => e.kind === 'STATUS' && e.callbackId)).toEqual([
      id.toLowerCase(),
      null,
    ]);
  });

  it('lee un botón quick-reply con su contexto (el wamid del recordatorio)', () => {
    expect(
      parseWebhookEvents(
        body({
          messages: [
            {
              from: '584141234567',
              id: 'wamid.IN1',
              timestamp: '1765900000',
              type: 'button',
              button: { payload: 'CONFIRM', text: 'Confirmar' },
              context: { from: '584121112233', id: 'wamid.OUT' },
            },
          ],
        }),
      ),
    ).toEqual([
      {
        kind: 'MESSAGE',
        phoneNumberId: '106540352242922',
        providerMessageId: 'wamid.IN1',
        from: '584141234567',
        contextId: 'wamid.OUT',
        content: { type: 'BUTTON', payload: 'CONFIRM', text: 'Confirmar' },
      },
    ]);
  });

  it('lee un botón interactivo, un texto y un tipo sin texto', () => {
    const events = parseWebhookEvents(
      body({
        messages: [
          {
            from: '584141234567',
            id: 'wamid.I',
            type: 'interactive',
            interactive: {
              type: 'button_reply',
              button_reply: { id: 'CALL_ME', title: 'Llamarme' },
            },
          },
          {
            // DX-575: una fila de una lista del asistente.
            from: '584141234567',
            id: 'wamid.L',
            type: 'interactive',
            interactive: {
              type: 'list_reply',
              list_reply: {
                id: 'dxa:reception',
                title: 'Hablar con recepción',
                description: 'x',
              },
            },
          },
          {
            from: '584141234567',
            id: 'wamid.T',
            type: 'text',
            text: { body: 'Llego tarde' },
          },
          {
            from: '584141234567',
            id: 'wamid.P',
            type: 'image',
            image: { id: 'x' },
          },
        ],
      }),
    );
    expect(
      events.map((e) => (e.kind === 'MESSAGE' ? e.content : null)),
    ).toEqual([
      { type: 'BUTTON', payload: 'CALL_ME', text: 'Llamarme' },
      {
        type: 'BUTTON',
        payload: 'dxa:reception',
        text: 'Hablar con recepción',
      },
      { type: 'TEXT', text: 'Llego tarde' },
      { type: 'OTHER', messageType: 'image' },
    ]);
    expect(
      events.every((e) => e.kind === 'MESSAGE' && e.contextId === null),
    ).toBe(true);
  });

  it('ignora lo que no es de WhatsApp o viene mal formado, sin lanzar', () => {
    expect(parseWebhookEvents(null)).toEqual([]);
    expect(parseWebhookEvents({ object: 'page', entry: [] })).toEqual([]);
    expect(
      parseWebhookEvents(
        body({
          messages: [
            { id: 'x' },
            'basura',
            { from: 'abc', id: 'y', type: 'text', text: { body: 'a' } },
          ],
        }),
      ),
    ).toEqual([]);
    expect(
      parseWebhookEvents(body({ statuses: [{ id: 'w' }] }, 'no-numero')),
    ).toEqual([]);
  });

  it('los números de destino, sin repetir, para elegir el app secret', () => {
    const b = body({}, '111111');
    b.entry.push(...body({}, '222222').entry, ...body({}, '111111').entry);
    expect(webhookPhoneNumberIds(b)).toEqual(['111111', '222222']);
    expect(webhookPhoneNumberIds({ object: 'x' })).toEqual([]);
  });
});
