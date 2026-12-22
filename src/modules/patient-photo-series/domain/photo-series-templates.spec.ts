import { PHOTO_SERIES_TEMPLATES } from './photo-series-templates';

describe('PHOTO_SERIES_TEMPLATES (DX-444)', () => {
  // Las series guardadas solo llevan la posición: cambiar una de estas listas
  // renombraría las tomas de series antiguas.
  it('las tomas y su orden no cambian', () => {
    expect(
      Object.fromEntries(
        Object.entries(PHOTO_SERIES_TEMPLATES).map(([name, slots]) => [
          name,
          slots.map((s) => `${s.position}. ${s.label}`),
        ]),
      ),
    ).toEqual({
      ORTHODONTICS: [
        '1. Frontal en reposo',
        '2. Frontal sonriendo',
        '3. Perfil derecho',
        '4. Intraoral frontal',
        '5. Lateral derecha',
        '6. Lateral izquierda',
        '7. Oclusal superior',
        '8. Oclusal inferior',
      ],
      AESTHETIC_BEFORE_AFTER: [
        '1. Sonrisa, antes',
        '2. Sonrisa, después',
        '3. Intraoral frontal, antes',
        '4. Intraoral frontal, después',
      ],
    });
  });
});
