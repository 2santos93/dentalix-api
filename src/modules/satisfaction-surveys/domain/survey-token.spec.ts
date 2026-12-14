import {
  buildSurveyUrl,
  deriveSurveyTokenKey,
  hashSurveyToken,
  isWellFormedSurveyToken,
  surveyToken,
  surveyTokenMatches,
} from './survey-token';

const KEY = deriveSurveyTokenKey('x'.repeat(48));
const OTHER = deriveSurveyTokenKey('y'.repeat(48));
const ID = '0190f3c2-1234-7abc-8def-0123456789ab';

describe('DX-171 · token firmado de la encuesta', () => {
  it('es determinista por envío (wa.me se puede reabrir) y tiene la forma de 43 caracteres', () => {
    const token = surveyToken(KEY, ID);
    expect(token).toBe(surveyToken(KEY, ID));
    expect(isWellFormedSurveyToken(token)).toBe(true);
    expect(token).toHaveLength(43);
  });

  it('otro envío u otra clave dan otro token', () => {
    expect(surveyToken(KEY, ID)).not.toBe(
      surveyToken(KEY, '0190f3c2-1234-7abc-8def-0123456789ac'),
    );
    expect(surveyToken(KEY, ID)).not.toBe(surveyToken(OTHER, ID));
  });

  it('un token alterado no casa con su envío', () => {
    const token = surveyToken(KEY, ID);
    const altered = `${token.slice(0, -1)}${token.endsWith('A') ? 'B' : 'A'}`;
    expect(surveyTokenMatches(KEY, ID, token)).toBe(true);
    expect(surveyTokenMatches(KEY, ID, altered)).toBe(false);
    expect(surveyTokenMatches(OTHER, ID, token)).toBe(false);
    expect(surveyTokenMatches(KEY, ID, 'corto')).toBe(false);
  });

  it('la BD solo guarda el hash (64 hex), nunca el token', () => {
    const token = surveyToken(KEY, ID);
    expect(hashSurveyToken(token)).toMatch(/^[0-9a-f]{64}$/);
    expect(hashSurveyToken(token)).not.toContain(token);
  });

  it('descarta lo que no puede ser un token sin consultar la BD', () => {
    expect(isWellFormedSurveyToken('')).toBe(false);
    expect(isWellFormedSurveyToken('a'.repeat(42))).toBe(false);
    expect(isWellFormedSurveyToken(`${'a'.repeat(42)}/`)).toBe(false);
  });

  it('la URL pública es /s/<token>', () => {
    expect(buildSurveyUrl('https://altamira.dentalix.app', 'tok')).toBe(
      'https://altamira.dentalix.app/s/tok',
    );
  });
});
