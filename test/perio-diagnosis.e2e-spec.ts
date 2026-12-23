import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import { App } from 'supertest/types';
import { ClinicRole, Prisma, PrismaClient, Sex } from '@prisma/client';
import {
  createE2eApp,
  loginAs,
  registerClinic,
  resetDatabase,
  seedMember,
  type Clinic,
} from './support/e2e-fixtures';
import type { PerioDiagnosisView } from '../src/modules/periodontal/domain/entities/perio-diagnosis.entity';
import { PERIO_DIAGNOSIS_MESSAGES } from '../src/modules/periodontal/application/use-cases/perio-diagnosis.use-cases';

const raw = new PrismaClient<Prisma.PrismaClientOptions>({
  datasources: { db: { url: process.env.DIRECT_URL } },
});

const NO_ANSWERS = {
  boneLossPercent: null,
  teethLostPerio: null,
  verticalBoneLoss: null,
  complexRehabilitation: null,
  smoking: null,
  diabetes: null,
};
const CONFIRM = {
  expectedVersion: 0,
  condition: 'PERIODONTITIS',
  stage: 'III',
  extent: 'LOCALIZED',
  grade: 'B',
  inputs: NO_ANSWERS,
};

describe('Diagnóstico periodontal — /patients/:id/perio-exams/:id/diagnosis (e2e, DX-573)', () => {
  let app: INestApplication<App>;
  let a: Clinic;
  let b: Clinic;
  let dentist: string;
  let dentistId: string;
  let reception: string;
  let patientA: string;

  function as(clinic: Clinic, token = clinic.adminToken) {
    const auth = (req: request.Test) =>
      req.set('X-Tenant-Host', clinic.host).auth(token, { type: 'bearer' });
    const http = () => request(app.getHttpServer());
    return {
      get: (path: string) => auth(http().get(`/api/v1${path}`)),
      post: (path: string, body: object = {}) =>
        auth(http().post(`/api/v1${path}`)).send(body),
      put: (path: string, body: object) =>
        auth(http().put(`/api/v1${path}`)).send(body),
    };
  }

  async function createPatient(clinic: Clinic, docNumber: string) {
    const res = await as(clinic)
      .post('/patients', {
        firstName: 'Ana',
        lastName: 'Perio',
        docType: 'NATIONAL_ID',
        docNumber,
        sex: Sex.F,
        birthDate: '1976-03-01',
      })
      .expect(201);
    return (res.body as { id: string }).id;
  }

  /** El caso del ticket: NIC interproximal de 5 mm y furca II, sin más datos. */
  async function exam(patientId: string, examDate: string, finalize = true) {
    const base = `/patients/${patientId}/perio-exams`;
    const res = await as(a).post(base, { examDate }).expect(201);
    const { id } = res.body as { id: string };
    await as(a)
      .put(`${base}/${id}/measures`, {
        sites: [
          { toothFdi: 16, site: 'MB', probingMm: 4, recessionMm: 1 },
          { toothFdi: 16, site: 'B', probingMm: 3, furcation: 2 },
          { toothFdi: 26, site: 'DB', probingMm: 3, recessionMm: 0 },
        ],
        teeth: [],
      })
      .expect(200);
    if (finalize) await as(a).post(`${base}/${id}/finalize`).expect(200);
    return `${base}/${id}/diagnosis`;
  }

  beforeAll(async () => {
    app = await createE2eApp();
    await resetDatabase(raw);
    a = await registerClinic(app, 'perio-dx-a');
    b = await registerClinic(app, 'perio-dx-b');
    const member = await seedMember(raw, a, ClinicRole.DENTIST);
    dentistId = member.userId;
    dentist = await loginAs(app, a.host, member.email);
    reception = await loginAs(
      app,
      a.host,
      (await seedMember(raw, a, ClinicRole.RECEPTION)).email,
    );
    patientA = await createPatient(a, 'DX573-A');
  });

  afterAll(async () => {
    await resetDatabase(raw);
    await app.close();
    await raw.$disconnect();
  });

  it('propone el estadio III y dice qué lo decide, sin guardar nada', async () => {
    const url = await exam(patientA, '2026-02-10');
    const res = await as(a, dentist).get(url).expect(200);
    const view = res.body as PerioDiagnosisView;
    expect(view).toMatchObject({
      current: null,
      history: [],
      inputs: NO_ANSWERS,
      suggestion: { outcome: 'SUGGESTED', stage: 'III', grade: 'B' },
    });
    expect(
      view.suggestion.stageCriteria
        .filter((c) => c.decisive)
        .map((c) => [c.code, c.value, c.teeth]),
    ).toEqual([
      ['CAL_INTERDENTAL', 5, [16]],
      ['FURCATION', 2, [16]],
    ]);
    expect(view.suggestion.missing).toEqual([
      'BONE_LOSS',
      'TEETH_LOST',
      'VERTICAL_BONE_LOSS',
      'COMPLEX_REHABILITATION',
      'SMOKING',
      'DIABETES',
    ]);
    const recalculated = await as(a, dentist)
      .post(`${url}/suggestion`, {
        inputs: { ...NO_ANSWERS, teethLostPerio: 6, boneLossPercent: 60 },
      })
      .expect(200);
    expect(recalculated.body).toMatchObject({
      current: null,
      suggestion: { stage: 'IV', grade: 'C' },
    });
    expect(
      await raw.perioDiagnosis.count({ where: { tenantId: a.tenantId } }),
    ).toBe(0);
  });

  it('confirma lo que decide el profesional; cambiarlo exige una adenda con motivo', async () => {
    const url = await exam(patientA, '2026-03-10');
    const me = as(a, dentist);
    // Lo confirmado no tiene por qué ser lo sugerido.
    const first = await me.post(url, { ...CONFIRM, grade: 'C' }).expect(201);
    expect((first.body as PerioDiagnosisView).current).toMatchObject({
      version: 1,
      stage: 'III',
      grade: 'C',
      reason: null,
      authorId: dentistId,
      suggestion: { stage: 'III', grade: 'B' },
    });
    const change = {
      ...CONFIRM,
      expectedVersion: 1,
      stage: 'IV',
      inputs: { ...NO_ANSWERS, teethLostPerio: 6 },
    };
    for (const reason of [undefined, 'corto', ' '.repeat(20)]) {
      const res = await me.post(url, { ...change, reason }).expect(400);
      expect((res.body as { message: string }).message).toBe(
        PERIO_DIAGNOSIS_MESSAGES.reasonRequired,
      );
    }
    const reason = 'La historia previa confirma seis dientes perdidos';
    const second = await me.post(url, { ...change, reason }).expect(201);
    const view = second.body as PerioDiagnosisView;
    expect(view.current).toMatchObject({ version: 2, stage: 'IV', reason });
    expect(view.history.map((h) => [h.version, h.stage])).toEqual([[1, 'III']]);
    // La sugerencia parte de los datos del vigente.
    expect(view.inputs.teethLostPerio).toBe(6);
    // Quien tenía delante la versión 1 no pisa la 2.
    const stale = await me.post(url, { ...change, reason }).expect(409);
    expect((stale.body as { message: string }).message).toBe(
      PERIO_DIAGNOSIS_MESSAGES.conflict,
    );

    // Un examen posterior avisa de que antes hubo un estadio mayor.
    const later = await exam(patientA, '2026-04-10');
    const next = await me.get(later).expect(200);
    expect((next.body as PerioDiagnosisView).suggestion.cautions).toContain(
      'PREVIOUS_STAGE_HIGHER',
    );
  });

  it('dos confirmaciones a la vez: solo una entra', async () => {
    const url = await exam(patientA, '2026-05-10');
    const codes = await Promise.all(
      [1, 2].map(async () => (await as(a, dentist).post(url, CONFIRM)).status),
    );
    expect(codes.sort()).toEqual([201, 409]);
  });

  it('valida la decisión y los datos de entrada', async () => {
    const url = await exam(patientA, '2026-05-20');
    const me = as(a, dentist);
    const bad: [object, RegExp][] = [
      [{ ...CONFIRM, grade: null }, /estadio, la extensión y el grado/],
      [{ ...CONFIRM, condition: 'NO_PERIODONTITIS' }, /Sin periodontitis/],
      [{ ...CONFIRM, reason: 'Un motivo que no toca' }, /solo se escribe/],
      [{ ...CONFIRM, stage: 'V' }, /estadio debe ser/],
      [
        { ...CONFIRM, inputs: { ...NO_ANSWERS, boneLossPercent: 101 } },
        /pérdida ósea/,
      ],
      // Un dato sin contestar se manda como null, no se calla.
      [{ ...CONFIRM, inputs: { ...NO_ANSWERS, smoking: undefined } }, /tabaco/],
    ];
    for (const [body, message] of bad) {
      const res = await me.post(url, body).expect(400);
      expect(JSON.stringify(res.body)).toMatch(message);
    }
    await me
      .post(url, {
        ...CONFIRM,
        condition: 'NO_PERIODONTITIS',
        stage: null,
        extent: null,
        grade: null,
      })
      .expect(201);
  });

  it('un borrador no se diagnostica', async () => {
    const url = await exam(patientA, '2026-06-10', false);
    for (const res of [
      await as(a, dentist).get(url),
      await as(a, dentist).post(`${url}/suggestion`, { inputs: NO_ANSWERS }),
      await as(a, dentist).post(url, CONFIRM),
    ]) {
      expect(res.status).toBe(409);
      expect((res.body as { message: string }).message).toBe(
        PERIO_DIAGNOSIS_MESSAGES.draft,
      );
    }
  });

  it('parte de lo que la anamnesis deja claro, y pregunta el resto', async () => {
    const patient = await createPatient(a, 'DX573-ANAM');
    await as(a, dentist)
      .put(`/patients/${patient}/medical-history`, {
        habits: { tabaquismo: { estado: 'SI', porDia: 15 } },
        conditions: [
          {
            codigo: 'DIABETES',
            etiqueta: 'Diabetes',
            estado: 'SI',
            esAlerta: true,
          },
        ],
      })
      .expect(200);
    const res = await as(a, dentist)
      .get(await exam(patient, '2026-06-20'))
      .expect(200);
    const view = res.body as PerioDiagnosisView;
    expect(view.anamnesis).toEqual({
      smoking: 'SI',
      cigarettesPerDay: 15,
      diabetes: 'SI',
    });
    // Tiene diabetes, pero su HbA1c no está en la anamnesis.
    expect(view.inputs).toMatchObject({
      smoking: 'TEN_OR_MORE',
      diabetes: null,
    });
    expect(view.suggestion.grade).toBe('C');
    expect(view.suggestion.missing).toContain('DIABETES');
  });

  // ISOLATION_COVERS: GET /patients/:patientId/perio-exams/:id/diagnosis
  // ISOLATION_COVERS: POST /patients/:patientId/perio-exams/:id/diagnosis/suggestion
  // ISOLATION_COVERS: POST /patients/:patientId/perio-exams/:id/diagnosis
  it('recepción no entra; B recibe 404 y no guarda nada; queda auditado', async () => {
    const url = await exam(patientA, '2026-07-10');
    const own = await createPatient(b, 'DX573-B');
    const crossed = url.replace(patientA, own);
    const calls = (who: ReturnType<typeof as>, path: string) => [
      who.get(path),
      who.post(`${path}/suggestion`, { inputs: NO_ANSWERS }),
      who.post(path, CONFIRM),
    ];
    for (const call of calls(as(a, reception), url)) await call.expect(403);
    for (const path of [url, crossed]) {
      for (const call of calls(as(b), path)) await call.expect(404);
    }
    // El examen de un paciente tampoco sale por la ruta de otro de A.
    const other = await createPatient(a, 'DX573-A2');
    await as(a).get(url.replace(patientA, other)).expect(404);
    expect(
      await raw.perioDiagnosis.count({ where: { tenantId: b.tenantId } }),
    ).toBe(0);

    await as(a, dentist).post(url, CONFIRM).expect(201);
    const events = await raw.auditEvent.findMany({
      where: { tenantId: a.tenantId, resourceId: url.split('/')[4] },
    });
    expect(
      events.filter(
        (e) =>
          e.action === 'UPDATE' &&
          (e.metadata as { reason?: string }).reason === 'PERIO_DIAGNOSIS',
      ),
    ).toHaveLength(1);
  });
});
