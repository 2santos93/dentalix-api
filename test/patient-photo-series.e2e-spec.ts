import { INestApplication } from '@nestjs/common';
import { ClinicRole, Prisma, PrismaClient } from '@prisma/client';
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import request from 'supertest';
import { App } from 'supertest/types';
import { createE2eApp } from './support/create-e2e-app';
import { pdfFixture } from './support/document-fixtures';
import {
  Clinic,
  loginAs,
  registerClinic,
  resetDatabase,
  seedMember,
} from './support/e2e-fixtures';
import { signaturePng } from './support/png-fixtures';

// DX-444 · Series fotográficas: alta, fotos por toma, reemplazo, anulación,
// permisos, aislamiento entre clínicas y auditoría. Todo por la API; `raw`
// (DIRECT_URL) solo lee filas y auditoría y limpia.
const raw = new PrismaClient<Prisma.PrismaClientOptions>({
  datasources: { db: { url: process.env.DIRECT_URL } },
});
const STORAGE_ROOT = process.env.STORAGE_DIR ?? './storage-test';

interface SeriesBody {
  id: string;
  template: string;
  takenOn: string;
  label: string | null;
  createdByName: string;
  voidedAt: string | null;
  voidReason: string | null;
  completed: number;
  slots: {
    position: number;
    label: string;
    photo: { documentId: string; documentVoided: boolean } | null;
  }[];
}

describe('Series fotográficas — /patients/:patientId/photo-series (DX-444, e2e)', () => {
  let app: INestApplication<App>;
  let a: Clinic;
  let b: Clinic;
  let dentist: string;
  let assistant: string;
  let reception: string;
  let patient: string;
  let otherPatient: string;
  let patientB: string;
  let width = 8;

  const call = (
    clinic: Clinic,
    token: string,
    verb: 'get' | 'post' | 'put',
    url: string,
    body?: object,
  ) => {
    const req = request(app.getHttpServer())
      [verb](`/api/v1${url}`)
      .set('X-Tenant-Host', clinic.host)
      .set('Authorization', `Bearer ${token}`);
    return body ? req.send(body) : req;
  };

  const newPatient = async (clinic: Clinic, docNumber: string) =>
    (
      (
        await call(clinic, clinic.adminToken, 'post', '/patients', {
          firstName: 'Lucía',
          lastName: 'Series',
          docType: 'NATIONAL_ID',
          docNumber,
          sex: 'F',
        }).expect(201)
      ).body as { id: string }
    ).id;

  /** Sube una imagen distinta cada vez (el contenido repetido da 409). */
  const upload = async (
    clinic: Clinic,
    patientId: string,
    category = 'PHOTO',
    file: { bytes: Buffer; name: string; type: string } = {
      bytes: signaturePng((width += 1), 8),
      name: 'foto.png',
      type: 'image/png',
    },
  ) =>
    (
      (
        await request(app.getHttpServer())
          .post(`/api/v1/patients/${patientId}/documents`)
          .set('X-Tenant-Host', clinic.host)
          .set('Authorization', `Bearer ${clinic.adminToken}`)
          .field('category', category)
          .attach('file', file.bytes, {
            filename: file.name,
            contentType: file.type,
          })
          .expect(201)
      ).body as { id: string }
    ).id;

  const newSeries = async (
    token = dentist,
    body: object = { template: 'ORTHODONTICS', takenOn: '2026-03-02' },
  ) =>
    (
      await call(
        a,
        token,
        'post',
        `/patients/${patient}/photo-series`,
        body,
      ).expect(201)
    ).body as SeriesBody;

  const link = (seriesId: string, position: number | string, doc: string) =>
    call(
      a,
      dentist,
      'put',
      `/patients/${patient}/photo-series/${seriesId}/slots/${position}`,
      { documentId: doc },
    );

  const audits = (resourceId: string) =>
    raw.auditEvent.findMany({
      where: { resourceType: 'PATIENT_PHOTO_SERIES', resourceId },
      orderBy: { occurredAt: 'asc' },
    });

  beforeAll(async () => {
    app = await createE2eApp();
    await resetDatabase(raw);
    a = await registerClinic(app, 'series-a');
    b = await registerClinic(app, 'series-b');
    const as = async (role: ClinicRole) =>
      loginAs(app, a.host, (await seedMember(raw, a, role)).email);
    dentist = await as(ClinicRole.DENTIST);
    assistant = await as(ClinicRole.ASSISTANT);
    reception = await as(ClinicRole.RECEPTION);
    patient = await newPatient(a, '54000001');
    otherPatient = await newPatient(a, '54000002');
    patientB = await newPatient(b, '54000003');
  });

  afterAll(async () => {
    await fs.rm(path.join(STORAGE_ROOT, 'patient-documents'), {
      recursive: true,
      force: true,
    });
    await resetDatabase(raw);
    await app.close();
    await raw.$disconnect();
  });

  it('una serie nueva trae todas sus tomas vacías; al subir 5 fotos, 5 de 8', async () => {
    const series = await newSeries(dentist, {
      template: 'ORTHODONTICS',
      takenOn: '2026-03-01',
      label: '  Inicio  ',
    });
    expect(series).toMatchObject({
      template: 'ORTHODONTICS',
      takenOn: '2026-03-01',
      label: 'Inicio',
      completed: 0,
      voidedAt: null,
    });
    expect(series.slots).toHaveLength(8);
    expect(series.slots.every((s) => s.photo === null)).toBe(true);

    for (const position of [1, 2, 3, 4, 5]) {
      await link(series.id, position, await upload(a, patient)).expect(200);
    }
    const list = (
      await call(
        a,
        reception,
        'get',
        `/patients/${patient}/photo-series`,
      ).expect(200)
    ).body as SeriesBody[];
    const found = list.find((s) => s.id === series.id)!;
    expect(found.completed).toBe(5);
    expect(found.slots.filter((s) => !s.photo).map((s) => s.position)).toEqual([
      6, 7, 8,
    ]);
  });

  it('reemplazar una toma conserva el documento anterior, quién y cuándo, y se audita', async () => {
    const series = await newSeries();
    const first = await upload(a, patient);
    const second = await upload(a, patient);
    await link(series.id, 1, first).expect(200);
    const res = await link(series.id, 1, second).expect(200);
    const body = res.body as SeriesBody;
    expect(body.completed).toBe(1);
    expect(body.slots[0].photo?.documentId).toBe(second);

    await call(
      a,
      dentist,
      'get',
      `/patients/${patient}/documents/${first}`,
    ).expect(200);
    const items = await raw.patientPhotoSeriesItem.findMany({
      where: { seriesId: series.id },
      orderBy: { linkedAt: 'asc' },
    });
    expect(items.map((i) => [i.documentId, i.replacedAt !== null])).toEqual([
      [first, true],
      [second, false],
    ]);
    expect(items[0].replacedById).toBe(items[1].linkedById);

    // Repetir la misma foto no cambia nada ni deja otro evento.
    await link(series.id, 1, second).expect(200);
    const events = await audits(series.id);
    expect(events.map((e) => e.action)).toEqual(['CREATE', 'UPDATE', 'UPDATE']);
    expect(events.every((e) => e.patientId === patient)).toBe(true);
  });

  it('una foto anulada deja la toma pendiente y se puede reemplazar', async () => {
    const series = await newSeries();
    const doc = await upload(a, patient);
    await link(series.id, 1, doc).expect(200);
    await call(
      a,
      a.adminToken,
      'post',
      `/patients/${patient}/documents/${doc}/void`,
      { reason: 'Movida' },
    ).expect(200);
    const list = (
      await call(a, dentist, 'get', `/patients/${patient}/photo-series`)
    ).body as SeriesBody[];
    const found = list.find((s) => s.id === series.id)!;
    expect(found.completed).toBe(0);
    expect(found.slots[0].photo).toMatchObject({ documentVoided: true });
    await link(series.id, 2, doc).expect(409);
    const again = await link(series.id, 1, await upload(a, patient));
    expect((again.body as SeriesBody).completed).toBe(1);
  });

  it('rechaza lo que no es una foto vigente de este paciente, y tomas que no existen', async () => {
    const series = await newSeries();
    const photo = await upload(a, patient);
    await link(series.id, 1, photo).expect(200);
    await link(series.id, 2, photo).expect(409);
    await link(series.id, 9, await upload(a, patient)).expect(404);
    await link(series.id, 'x', photo).expect(400);
    await link(series.id, 2, await upload(a, patient, 'XRAY')).expect(400);
    await link(
      series.id,
      2,
      await upload(a, patient, 'PHOTO', {
        bytes: pdfFixture(),
        name: 'foto.pdf',
        type: 'application/pdf',
      }),
    ).expect(400);
    await link(series.id, 2, await upload(a, otherPatient)).expect(404);
  });

  it('valida plantilla, fecha y etiqueta', async () => {
    const url = `/patients/${patient}/photo-series`;
    const ok = { template: 'ORTHODONTICS', takenOn: '2026-03-02' };
    for (const patch of [
      { template: 'OTRA' },
      { takenOn: '2026-02-30' },
      { takenOn: '2999-01-01' },
      { takenOn: '' },
      { label: 'x'.repeat(81) },
    ]) {
      await call(a, dentist, 'post', url, { ...ok, ...patch }).expect(400);
    }
  });

  it('anula quien la creó o un ADMIN, con motivo y una sola vez; las fotos siguen', async () => {
    const series = await newSeries(assistant);
    const doc = await upload(a, patient);
    await link(series.id, 1, doc).expect(200);
    const url = `/patients/${patient}/photo-series/${series.id}/void`;
    await call(a, dentist, 'post', url, { reason: 'Error' }).expect(403);
    await call(a, assistant, 'post', url, { reason: ' ' }).expect(400);
    const res = await call(a, assistant, 'post', url, {
      reason: 'Paciente equivocado',
    }).expect(200);
    expect(res.body).toMatchObject({
      voidReason: 'Paciente equivocado',
      completed: 1,
    });
    await call(a, a.adminToken, 'post', url, { reason: 'Otra vez' }).expect(
      409,
    );
    await link(series.id, 2, await upload(a, patient)).expect(409);
    await call(
      a,
      dentist,
      'get',
      `/patients/${patient}/documents/${doc}`,
    ).expect(200);
    expect((await audits(series.id)).at(-1)?.action).toBe('VOID');
  });

  it('recepción lee pero no crea', async () => {
    await call(a, reception, 'post', `/patients/${patient}/photo-series`, {
      template: 'ORTHODONTICS',
      takenOn: '2026-03-02',
    }).expect(403);
  });

  // ISOLATION_COVERS: GET /patients/:patientId/photo-series
  // ISOLATION_COVERS: POST /patients/:patientId/photo-series
  // ISOLATION_COVERS: PUT /patients/:patientId/photo-series/:id/slots/:position
  // ISOLATION_COVERS: POST /patients/:patientId/photo-series/:id/void
  it('otra clínica recibe 404 en todo, también con una foto ajena en una serie suya', async () => {
    const series = await newSeries();
    const doc = await upload(a, patient);
    const base = `/patients/${patient}/photo-series`;
    const body = { template: 'ORTHODONTICS', takenOn: '2026-03-02' };
    const asB = (verb: 'get' | 'post' | 'put', url: string, data?: object) =>
      call(b, b.adminToken, verb, url, data);
    await asB('get', base).expect(404);
    await asB('post', base, body).expect(404);
    await asB('put', `${base}/${series.id}/slots/1`, {
      documentId: doc,
    }).expect(404);
    await asB('post', `${base}/${series.id}/void`, {
      reason: 'Intruso',
    }).expect(404);

    const ownBase = `/patients/${patientB}/photo-series`;
    await asB('post', `${ownBase}/${series.id}/void`, {
      reason: 'Intruso',
    }).expect(404);
    const own = (await asB('post', ownBase, body).expect(201))
      .body as SeriesBody;
    await asB('put', `${ownBase}/${own.id}/slots/1`, {
      documentId: doc,
    }).expect(404);

    const row = await raw.patientPhotoSeries.findUniqueOrThrow({
      where: { id: series.id },
      include: { items: true },
    });
    expect(row.voidedAt).toBeNull();
    expect(row.items).toHaveLength(0);
  });
});
