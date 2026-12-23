import { appendContactMessage } from './prisma-whatsapp-assistant.repository';

describe('mensajes para recepción (DX-575)', () => {
  it('uno por línea', () => {
    expect(appendContactMessage(null, 'Hola')).toBe('Hola');
    expect(appendContactMessage('Hola', 'Necesito cambiarla')).toBe(
      'Hola\nNecesito cambiarla',
    );
  });

  it('nunca pasa de 500 caracteres y conserva lo último', () => {
    const out = appendContactMessage('a'.repeat(499), 'el final');
    expect([...out]).toHaveLength(500);
    expect(out.startsWith('…')).toBe(true);
    expect(out.endsWith('\nel final')).toBe(true);
  });
});
