import { ISO3166_COUNTRIES } from '../../../../../prisma/reference/iso3166';
import {
  BadRequestException,
  ConflictException,
  GoneException,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import {
  REGISTRATION_EMAIL_TAKEN,
  REGISTRATION_IN_USE,
  REGISTRATION_LINK_INVALID,
  REGISTRATION_SUBDOMAIN_TAKEN,
  RegisterClinicUseCase,
} from './register-clinic.use-case';
import type { PasswordService } from '../../../../shared/crypto/password.service';
import { TestPasswordHasher } from '../../../../shared/testing/test-password-hasher';
import { AuthRepository } from '../../domain/ports/auth-repository.port';
import type {
  PendingRegistrationRecord,
  RegistrationRepository,
} from '../../domain/ports/registration-repository.port';
import type { RegistrationNotifier } from '../../domain/ports/registration-notifier.port';
import { hashRegistrationToken } from '../registration-token';
import { waitFor } from '../../../../../test/support/wait-for';

const createClinic = jest.fn();
const FAKE_TX = {} as Prisma.TransactionClient;
// DX-359: desde dónde se abre el enlace (va al evento del alta).
const REQ = { requestId: 'req-1', ip: '10.0.0.1', userAgent: 'jest' };

function makeRepo(overrides: Partial<AuthRepository> = {}): AuthRepository {
  createClinic.mockReset();
  // DX-149-bis: como la transacción real, el alta corre primero `claimPending`
  // (consumir el pendiente) y, si lanza, no crea nada.
  createClinic.mockImplementation(
    async (input: Parameters<AuthRepository['createClinicWithOwner']>[0]) => {
      await input.claimPending?.(FAKE_TX);
      return { tenantId: 't1', userId: 'u1' };
    },
  );
  return {
    findUserByEmail: () => Promise.resolve(null),
    findUserForAuth: () => Promise.resolve(null),
    findTenantBySubdomain: () => Promise.resolve(null),
    createClinicWithOwner: createClinic,
    findMembership: () => Promise.resolve(null),
    revokeToken: jest.fn(),
    findSessionState: jest.fn(),
    consumeRefreshToken: jest.fn(),
    rotateRefreshSession: jest.fn(),
    revokeRefreshSession: jest.fn(),
    ...overrides,
  };
}

/**
 * Pendientes en memoria, con la misma regla de «uno por email» y la de no
 * reemplazar uno vigente creado después de `replaceCreatedBefore` (DX-144).
 */
class InMemoryPending implements RegistrationRepository {
  readonly rows: (PendingRegistrationRecord & {
    tokenHash: string;
    createdAt: Date;
  })[] = [];

  savePending(
    input: Omit<PendingRegistrationRecord, 'id'> & {
      tokenHash: string;
      replaceCreatedBefore: Date;
    },
  ): Promise<boolean> {
    const { replaceCreatedBefore, ...data } = input;
    const i = this.rows.findIndex((r) => r.email === data.email);
    const row = {
      id: `p-${this.rows.length + 1}`,
      ...data,
      createdAt: new Date(),
    };
    if (i < 0) {
      this.rows.push(row);
      return Promise.resolve(true);
    }
    const current = this.rows[i];
    const replaceable =
      current.createdAt < replaceCreatedBefore ||
      current.expiresAt.getTime() <= Date.now();
    if (replaceable) this.rows[i] = row;
    return Promise.resolve(replaceable);
  }

  findPendingByTokenHash(
    tokenHash: string,
  ): Promise<PendingRegistrationRecord | null> {
    return Promise.resolve(
      this.rows.find((r) => r.tokenHash === tokenHash) ?? null,
    );
  }

  readonly consumedIn: (Prisma.TransactionClient | undefined)[] = [];

  consumePending(
    id: string,
    tokenHash: string,
    tx?: Prisma.TransactionClient,
  ): Promise<boolean> {
    this.consumedIn.push(tx);
    const i = this.rows.findIndex(
      (r) => r.id === id && r.tokenHash === tokenHash,
    );
    if (i < 0) return Promise.resolve(false);
    this.rows.splice(i, 1);
    return Promise.resolve(true);
  }
}

function makeNotifier(cooldownSeconds = 0) {
  return {
    recipientCooldownSeconds: cooldownSeconds,
    withinRecipientQuota: jest
      .fn<Promise<boolean>, [string]>()
      .mockResolvedValue(true),
    sendVerification: jest
      .fn<
        Promise<boolean>,
        Parameters<RegistrationNotifier['sendVerification']>
      >()
      .mockResolvedValue(true),
    sendExistingAccountNotice: jest
      .fn<
        Promise<boolean>,
        Parameters<RegistrationNotifier['sendExistingAccountNotice']>
      >()
      .mockResolvedValue(true),
  } satisfies RegistrationNotifier;
}

/** Países de la lista de referencia (el puerto real consulta `countries`). */
const COUNTRIES = {
  has: (code: string) =>
    Promise.resolve(ISO3166_COUNTRIES.some((c) => c.code === code)),
};

/** Monedas admitidas en estos tests (el puerto real consulta `currencies`). */
const CURRENCIES = {
  has: (code: string) => Promise.resolve(['USD', 'JPY'].includes(code)),
};

function newUseCase(
  repo: AuthRepository,
  pending: RegistrationRepository,
  notifier: RegistrationNotifier,
  password: PasswordService,
): RegisterClinicUseCase {
  return new RegisterClinicUseCase(
    repo,
    pending,
    notifier,
    password,
    CURRENCIES,
    COUNTRIES,
  );
}

// G1: la primera sede con sus cuatro valores (datos de test, no defaults).
const TOKYO_LOCATION = {
  locationCountry: 'VE',
  locationCurrency: 'JPY',
  locationTimeZone: 'Asia/Tokyo',
  locationLocale: 'ja-JP',
  locationHourCycle: 'h23',
};

const INPUT = {
  clinicName: 'Sonrisa',
  subdomain: 'Sonrisa',
  email: '  Owner@Clinic.COM ',
  password: 'S3cret!!x',
  fullName: 'Dr. Owner',
  linkBase: 'http://localhost:3001',
  ...TOKYO_LOCATION,
};

/** Forma legada: una web anterior a G1 no envía la sede (ya no se acepta, DX-312). */
const LEGACY_INPUT = {
  clinicName: 'Sonrisa',
  subdomain: 'Sonrisa',
  email: '  Owner@Clinic.COM ',
  password: 'S3cret!!x',
  fullName: 'Dr. Owner',
  linkBase: 'http://localhost:3001',
};

function tokenFrom(url: string): string {
  return url.split('/').pop() as string;
}

describe('RegisterClinicUseCase (DX-029)', () => {
  const realPassword = new TestPasswordHasher();

  it('email NUEVO: no crea nada aún; guarda el pendiente (hash, nunca la clave) y envía el enlace', async () => {
    const repo = makeRepo();
    const pending = new InMemoryPending();
    const notifier = makeNotifier();
    const uc = newUseCase(repo, pending, notifier, realPassword);

    const outcome = await uc.execute(INPUT);

    expect(outcome).toBe('VERIFICATION_SENT');
    expect(createClinic).not.toHaveBeenCalled();
    expect(pending.rows).toHaveLength(1);
    expect(pending.rows[0].email).toBe('owner@clinic.com');
    expect(pending.rows[0].subdomain).toBe('sonrisa');
    expect(pending.rows[0].passwordHash).toMatch(/^\$argon2id\$/);
    const { verifyUrl } = notifier.sendVerification.mock.calls[0][0];
    expect(verifyUrl).toMatch(
      /^http:\/\/localhost:3001\/register\/verificar\/[A-Za-z0-9_-]{43}$/,
    );
    // En la BD solo el hash del token.
    expect(pending.rows[0].tokenHash).toBe(
      hashRegistrationToken(tokenFrom(verifyUrl)),
    );
    expect(notifier.sendExistingAccountNotice).not.toHaveBeenCalled();
  });

  it('email YA registrado: no guarda nada, avisa al titular y hace el MISMO hash (sin enumeración por tiempo)', async () => {
    const repo = makeRepo({
      findUserByEmail: () =>
        Promise.resolve({ id: 'u0', fullName: 'Dra. Titular' }),
    });
    const pending = new InMemoryPending();
    const notifier = makeNotifier();
    const password = {
      hash: jest.fn().mockResolvedValue('H'),
      verify: jest.fn(),
    };
    const uc = newUseCase(repo, pending, notifier, password);

    const outcome = await uc.execute(INPUT);

    expect(outcome).toBe('EXISTING_ACCOUNT_NOTIFIED');
    expect(password.hash).toHaveBeenCalledTimes(1);
    expect(pending.rows).toHaveLength(0);
    expect(notifier.sendVerification).not.toHaveBeenCalled();
    expect(notifier.sendExistingAccountNotice).toHaveBeenCalledWith({
      to: 'owner@clinic.com',
      userName: 'Dra. Titular',
      loginUrl: 'http://localhost:3001/login',
    });
  });

  it('accept(): resuelve igual exista o no el email (el trabajo sigue en segundo plano)', async () => {
    const existing = makeRepo({
      findUserByEmail: () => Promise.resolve({ id: 'u0', fullName: 'X' }),
    });
    const fresh = makeRepo();
    const password = {
      hash: jest.fn().mockResolvedValue('H'),
      verify: jest.fn(),
    };
    for (const repo of [existing, fresh]) {
      const uc = newUseCase(
        repo,
        new InMemoryPending(),
        makeNotifier(),
        password,
      );
      await expect(uc.accept(INPUT)).resolves.toBeUndefined();
    }
    expect(password.hash).toHaveBeenCalledTimes(2);
  });

  describe('tope por destinatario y pendiente vigente (DX-144, SEC-034)', () => {
    it('el email de verificación no lleva nada escrito por el solicitante', async () => {
      const notifier = makeNotifier();
      const uc = newUseCase(
        makeRepo(),
        new InMemoryPending(),
        notifier,
        realPassword,
      );
      await uc.execute({
        ...INPUT,
        fullName: 'Tu banco bloqueó tu cuenta: llama al +58 412',
        clinicName: 'Entra en bit.ly/xxxx',
      });
      const [args] = notifier.sendVerification.mock.calls[0];
      expect(Object.keys(args).sort()).toEqual([
        'expiresInHours',
        'to',
        'verifyUrl',
      ]);
      expect(JSON.stringify(args)).not.toMatch(/banco|bit\.ly/);
    });

    it('tope del destinatario alcanzado: ni guarda el pendiente ni envía nada', async () => {
      const pending = new InMemoryPending();
      const notifier = makeNotifier();
      notifier.withinRecipientQuota.mockResolvedValue(false);
      const uc = newUseCase(makeRepo(), pending, notifier, realPassword);

      expect(await uc.execute(INPUT)).toBe('RECIPIENT_QUOTA_REACHED');
      expect(notifier.withinRecipientQuota).toHaveBeenCalledWith(
        'owner@clinic.com',
      );
      expect(pending.rows).toHaveLength(0);
      expect(notifier.sendVerification).not.toHaveBeenCalled();
    });

    it('tope alcanzado con un email ya registrado: tampoco le llega otro aviso', async () => {
      const notifier = makeNotifier();
      notifier.withinRecipientQuota.mockResolvedValue(false);
      const uc = newUseCase(
        makeRepo({
          findUserByEmail: () =>
            Promise.resolve({ id: 'u0', fullName: 'Dra. Titular' }),
        }),
        new InMemoryPending(),
        notifier,
        realPassword,
      );
      expect(await uc.execute(INPUT)).toBe('RECIPIENT_QUOTA_REACHED');
      expect(notifier.sendExistingAccountNotice).not.toHaveBeenCalled();
    });

    it('un segundo registro dentro del enfriamiento no reemplaza el pendiente: el primer enlace sigue valiendo', async () => {
      const pending = new InMemoryPending();
      const notifier = makeNotifier(600);
      const uc = newUseCase(makeRepo(), pending, notifier, realPassword);

      expect(await uc.execute(INPUT)).toBe('VERIFICATION_SENT');
      const firstToken = tokenFrom(
        notifier.sendVerification.mock.calls[0][0].verifyUrl,
      );
      expect(
        await uc.execute({
          ...INPUT,
          subdomain: 'otra',
          password: 'Otra-Clave-2026!',
        }),
      ).toBe('PENDING_KEPT');

      expect(notifier.sendVerification).toHaveBeenCalledTimes(1);
      expect(pending.rows).toHaveLength(1);
      expect(pending.rows[0].subdomain).toBe('sonrisa');
      await expect(
        uc.verify(firstToken, INPUT.password, REQ),
      ).resolves.toMatchObject({ subdomain: 'sonrisa' });
    });

    it('pasado el enfriamiento, un registro nuevo sí reemplaza al anterior', async () => {
      const pending = new InMemoryPending();
      const notifier = makeNotifier(600);
      const uc = newUseCase(makeRepo(), pending, notifier, realPassword);
      await uc.execute(INPUT);
      pending.rows[0].createdAt = new Date(Date.now() - 601_000);

      expect(await uc.execute({ ...INPUT, subdomain: 'otra' })).toBe(
        'VERIFICATION_SENT',
      );
      expect(pending.rows).toHaveLength(1);
      expect(pending.rows[0].subdomain).toBe('otra');
      expect(notifier.sendVerification).toHaveBeenCalledTimes(2);
    });

    it('si el tope lo frena al encolar (carrera entre réplicas), el resultado lo dice', async () => {
      const notifier = makeNotifier();
      notifier.sendVerification.mockResolvedValue(false);
      const uc = newUseCase(
        makeRepo(),
        new InMemoryPending(),
        notifier,
        realPassword,
      );
      expect(await uc.execute(INPUT)).toBe('RECIPIENT_QUOTA_REACHED');
    });

    it('accept() no espera al tope: resuelve aunque la comprobación no termine (ni el cuerpo ni el tiempo dependen de él)', async () => {
      const notifier = makeNotifier();
      notifier.withinRecipientQuota.mockReturnValue(new Promise(() => {}));
      const password = {
        hash: jest.fn().mockResolvedValue('H'),
        verify: jest.fn(),
      };
      const uc = newUseCase(
        makeRepo(),
        new InMemoryPending(),
        notifier,
        password,
      );
      await expect(uc.accept(INPUT)).resolves.toBeUndefined();
      expect(password.hash).toHaveBeenCalledTimes(1);
    });
  });

  describe('fallo del registro en segundo plano (DX-195, TST-023)', () => {
    const EMAIL = 'dra.rodriguez@clinica-altamira.test';
    const PRISMA_MESSAGE = `Unique constraint failed on the fields: (\`email\`) value ${EMAIL}`;

    afterEach(() => {
      jest.restoreAllMocks();
    });

    /** Lanza `accept` con un fallo en segundo plano y devuelve lo registrado. */
    async function failedLog(failure: unknown): Promise<unknown[]> {
      const warn = jest
        .spyOn(Logger.prototype, 'warn')
        .mockImplementation(() => undefined);
      const notifier = makeNotifier();
      notifier.withinRecipientQuota.mockRejectedValue(failure);
      const uc = newUseCase(
        makeRepo(),
        new InMemoryPending(),
        notifier,
        realPassword,
      );
      await expect(
        uc.accept({ ...INPUT, email: ` ${EMAIL.toUpperCase()} ` }),
      ).resolves.toBeUndefined();
      await waitFor(
        () => warn.mock.calls.length > 0,
        'el fallo en segundo plano llega al log',
      );
      expect(notifier.withinRecipientQuota).toHaveBeenCalledWith(EMAIL);
      return warn.mock.calls.map((call) => call[0] as unknown);
    }

    it('registra registration.request_failed solo con el tipo de error: ni el email ni el mensaje de Prisma', async () => {
      const logged = await failedLog(
        new Prisma.PrismaClientKnownRequestError(PRISMA_MESSAGE, {
          code: 'P2002',
          clientVersion: 'test',
          meta: { target: ['email'], value: EMAIL },
        }),
      );

      expect(logged).toEqual([
        {
          event: 'registration.request_failed',
          error: 'PrismaClientKnownRequestError',
        },
      ]);
      const serialized = JSON.stringify(logged).toLowerCase();
      expect(serialized).not.toContain(EMAIL);
      expect(serialized).not.toContain('clinica-altamira');
      expect(serialized).not.toContain('unique constraint');
      expect(serialized).not.toContain('p2002');
    });

    it('un rechazo que no es un Error registra solo su tipo (typeof), nunca su contenido', async () => {
      const logged = await failedLog(`fallo con ${EMAIL}`);

      expect(logged).toEqual([
        { event: 'registration.request_failed', error: 'string' },
      ]);
      expect(JSON.stringify(logged)).not.toContain(EMAIL);
    });
  });

  it('subdominio ocupado: 409 en español (el subdominio es público)', async () => {
    const repo = makeRepo({
      findTenantBySubdomain: () => Promise.resolve({ id: 't0' }),
    });
    const uc = newUseCase(
      repo,
      new InMemoryPending(),
      makeNotifier(),
      realPassword,
    );
    await expect(uc.accept(INPUT)).rejects.toThrow(
      'Ese subdominio ya está en uso. Elige otro.',
    );
  });

  it('DX-195: dirección de la plataforma (www): 409 SUBDOMAIN_RESERVED en accept y execute, sin hash ni pendiente', async () => {
    const password = {
      hash: jest.fn().mockResolvedValue('H'),
      verify: jest.fn(),
    };
    const pending = new InMemoryPending();
    const notifier = makeNotifier();
    const uc = newUseCase(makeRepo(), pending, notifier, password);
    for (const run of [
      () => uc.accept({ ...INPUT, subdomain: 'WWW' }),
      () => uc.execute({ ...INPUT, subdomain: 'www' }),
    ]) {
      await expect(run()).rejects.toMatchObject({
        status: 409,
        response: {
          code: 'SUBDOMAIN_RESERVED',
          message:
            'Esa dirección está reservada para la plataforma. Elige otra.',
        },
      });
    }
    expect(password.hash).not.toHaveBeenCalled();
    expect(notifier.withinRecipientQuota).not.toHaveBeenCalled();
    expect(pending.rows).toHaveLength(0);
  });

  describe('verify', () => {
    async function pendingWithToken() {
      const repo = makeRepo();
      const pending = new InMemoryPending();
      const notifier = makeNotifier();
      const uc = newUseCase(repo, pending, notifier, realPassword);
      await uc.execute(INPUT);
      const { verifyUrl } = notifier.sendVerification.mock.calls[0][0];
      return { repo, pending, uc, token: tokenFrom(verifyUrl) };
    }

    it('DX-359: pasa al alta desde dónde se verificó (el evento va en su transacción), nunca la contraseña', async () => {
      const { uc, token } = await pendingWithToken();
      await uc.verify(token, INPUT.password, REQ);
      expect(createClinic).toHaveBeenCalledWith(
        expect.objectContaining({ request: REQ }),
      );
    });

    it('crea la clínica con el email VERIFICADO y consume el enlace (un solo uso)', async () => {
      const { pending, uc, token } = await pendingWithToken();

      const result = await uc.verify(token, INPUT.password, REQ);

      expect(result).toEqual({
        tenantId: 't1',
        userId: 'u1',
        subdomain: 'sonrisa',
      });
      expect(createClinic).toHaveBeenCalledWith(
        expect.objectContaining({
          email: 'owner@clinic.com',
          subdomain: 'sonrisa',
          emailVerifiedAt: expect.any(Date) as Date,
        }),
      );
      expect(pending.rows).toHaveLength(0);
      await expect(
        uc.verify(token, INPUT.password, REQ),
      ).rejects.toBeInstanceOf(NotFoundException);
    });

    it('enlace con forma inválida o desconocido -> 404', async () => {
      const { uc } = await pendingWithToken();
      await expect(
        uc.verify('nope', INPUT.password, REQ),
      ).rejects.toBeInstanceOf(NotFoundException);
      await expect(
        uc.verify('A'.repeat(43), INPUT.password, REQ),
      ).rejects.toBeInstanceOf(NotFoundException);
    });

    it('DX-195: un pendiente cuya dirección pasó a ser de la plataforma -> 409 SUBDOMAIN_RESERVED, sin consumirlo ni crear nada', async () => {
      const { pending, uc, token } = await pendingWithToken();
      // Pendiente guardado antes de que la dirección se reservara.
      pending.rows[0].subdomain = 'api';

      await expect(uc.verify(token, INPUT.password, REQ)).rejects.toMatchObject(
        { status: 409, response: { code: 'SUBDOMAIN_RESERVED' } },
      );
      expect(createClinic).not.toHaveBeenCalled();
      expect(pending.rows).toHaveLength(1);
    });

    it('contraseña distinta de la del registro -> el MISMO 404 genérico que un enlace desconocido, y el enlace sigue sirviendo', async () => {
      const { pending, uc, token } = await pendingWithToken();

      const wrong = uc.verify(token, 'otra-clave-cualquiera', REQ);
      await expect(wrong).rejects.toBeInstanceOf(NotFoundException);
      await expect(wrong).rejects.toThrow(REGISTRATION_LINK_INVALID);
      await expect(
        uc.verify('A'.repeat(43), INPUT.password, REQ),
      ).rejects.toThrow(REGISTRATION_LINK_INVALID);
      expect(createClinic).not.toHaveBeenCalled();
      expect(pending.rows).toHaveLength(1);

      // Quien eligió la contraseña sí puede confirmar.
      await expect(
        uc.verify(token, INPUT.password, REQ),
      ).resolves.toMatchObject({
        subdomain: 'sonrisa',
      });
    });

    it('enlace desconocido: verifica igualmente contra un hash ficticio (sin atajo por tiempo)', async () => {
      const password = {
        hash: jest.fn(),
        verify: jest.fn().mockResolvedValue(false),
      };
      const uc = newUseCase(
        makeRepo(),
        new InMemoryPending(),
        makeNotifier(),
        password,
      );
      await expect(uc.verify('nope', 'x', REQ)).rejects.toThrow(
        REGISTRATION_LINK_INVALID,
      );
      await expect(uc.verify('A'.repeat(43), 'x', REQ)).rejects.toThrow(
        REGISTRATION_LINK_INVALID,
      );
      expect(password.verify).toHaveBeenCalledTimes(2);
    });

    it('enlace caducado con contraseña errónea -> 404 genérico (no confirma que el enlace existió)', async () => {
      const { pending, uc, token } = await pendingWithToken();
      pending.rows[0].expiresAt = new Date(Date.now() - 1000);
      await expect(uc.verify(token, 'mala', REQ)).rejects.toThrow(
        REGISTRATION_LINK_INVALID,
      );
    });

    it('enlace caducado -> 410', async () => {
      const { pending, uc, token } = await pendingWithToken();
      pending.rows[0].expiresAt = new Date(Date.now() - 1000);
      await expect(
        uc.verify(token, INPUT.password, REQ),
      ).rejects.toBeInstanceOf(GoneException);
    });

    it('el email ya tiene cuenta al verificar -> 409 en español', async () => {
      const { repo, uc, token } = await pendingWithToken();
      repo.findUserByEmail = () => Promise.resolve({ id: 'u9', fullName: 'X' });
      await expect(uc.verify(token, INPUT.password, REQ)).rejects.toThrow(
        REGISTRATION_EMAIL_TAKEN,
      );
    });

    it('DX-149-bis: consume el pendiente DENTRO de la transacción del alta, nunca antes', async () => {
      const { pending, uc, token } = await pendingWithToken();

      await uc.verify(token, INPUT.password, REQ);

      expect(pending.consumedIn).toEqual([FAKE_TX]);
      expect(pending.rows).toHaveLength(0);
    });

    it('DX-149-bis: si el alta falla, el pendiente sigue y el mismo enlace vuelve a servir', async () => {
      const { pending, uc, token } = await pendingWithToken();
      // Falla la transacción antes de llegar a consumir (rollback): en la BD
      // real el DELETE del pendiente se deshace con ella (int-spec).
      createClinic.mockRejectedValueOnce(new Error('fallo inyectado'));

      await expect(uc.verify(token, INPUT.password, REQ)).rejects.toThrow(
        'fallo inyectado',
      );
      expect(pending.rows).toHaveLength(1);

      await expect(
        uc.verify(token, INPUT.password, REQ),
      ).resolves.toMatchObject({ subdomain: 'sonrisa' });
      expect(pending.rows).toHaveLength(0);
    });

    it('DX-149-bis: el segundo uso del enlace que ya creó su clínica -> 404 de enlace usado, no 409', async () => {
      const { repo, pending, uc, token } = await pendingWithToken();
      // El otro uso confirma entre la lectura del pendiente y la comprobación
      // del subdominio: clínica y borrado del pendiente llegan en el mismo
      // COMMIT, así que ver la clínica implica que el pendiente ya no está.
      repo.findTenantBySubdomain = () => {
        pending.rows.splice(0, 1);
        return Promise.resolve({ id: 't1' });
      };

      const error = await uc
        .verify(token, INPUT.password, REQ)
        .catch((e: unknown) => e);
      expect(error).toBeInstanceOf(NotFoundException);
      expect((error as NotFoundException).message).toBe(
        REGISTRATION_LINK_INVALID,
      );
      expect(createClinic).not.toHaveBeenCalled();
    });

    it('DX-149-bis: el email lo dio de alta el otro uso del mismo enlace -> 404 de enlace usado', async () => {
      const { repo, pending, uc, token } = await pendingWithToken();
      repo.findUserByEmail = () => {
        pending.rows.splice(0, 1);
        return Promise.resolve({ id: 'u1', fullName: 'Dr. Owner' });
      };

      await expect(uc.verify(token, INPUT.password, REQ)).rejects.toThrow(
        REGISTRATION_LINK_INVALID,
      );
    });

    it('DX-149-bis: el pendiente lo consumió otro uso dentro de su transacción -> 404, sin crear nada', async () => {
      const { pending, uc, token } = await pendingWithToken();
      jest.spyOn(pending, 'consumePending').mockResolvedValueOnce(false);

      await expect(uc.verify(token, INPUT.password, REQ)).rejects.toThrow(
        REGISTRATION_LINK_INVALID,
      );
    });

    it('carrera de índices únicos (P2002) -> 409, no 500', async () => {
      const { uc, token } = await pendingWithToken();
      createClinic.mockRejectedValue(
        new Prisma.PrismaClientKnownRequestError('dup', {
          code: 'P2002',
          clientVersion: 'x',
        }),
      );
      await expect(
        uc.verify(token, INPUT.password, REQ),
      ).rejects.toBeInstanceOf(ConflictException);
    });

    describe('DX-195-bis: un conflicto definitivo consume el pendiente', () => {
      it('otra clínica tomó el subdominio -> 409 y el pendiente se borra; el enlace pasa a 404', async () => {
        const { repo, pending, uc, token } = await pendingWithToken();
        repo.findTenantBySubdomain = () => Promise.resolve({ id: 't9' });

        await expect(
          uc.verify(token, INPUT.password, REQ),
        ).rejects.toMatchObject({
          status: 409,
          message: REGISTRATION_SUBDOMAIN_TAKEN,
        });
        expect(pending.rows).toHaveLength(0);
        expect(pending.consumedIn).toEqual([undefined]);
        expect(createClinic).not.toHaveBeenCalled();

        await expect(uc.verify(token, INPUT.password, REQ)).rejects.toThrow(
          REGISTRATION_LINK_INVALID,
        );
      });

      it('tras el 409 se puede volver a registrar con otro subdominio dentro del enfriamiento', async () => {
        const pending = new InMemoryPending();
        const notifier = makeNotifier(600);
        const repo = makeRepo();
        const uc = newUseCase(repo, pending, notifier, realPassword);
        await uc.execute(INPUT);
        const token = tokenFrom(
          notifier.sendVerification.mock.calls[0][0].verifyUrl,
        );
        repo.findTenantBySubdomain = (subdomain: string) =>
          Promise.resolve(subdomain === 'sonrisa' ? { id: 't9' } : null);

        await expect(
          uc.verify(token, INPUT.password, REQ),
        ).rejects.toBeInstanceOf(ConflictException);
        expect(await uc.execute({ ...INPUT, subdomain: 'otra' })).toBe(
          'VERIFICATION_SENT',
        );

        const second = tokenFrom(
          notifier.sendVerification.mock.calls[1][0].verifyUrl,
        );
        await expect(
          uc.verify(second, INPUT.password, REQ),
        ).resolves.toMatchObject({ subdomain: 'otra' });
      });

      it('el email ya tiene cuenta -> 409 y el pendiente se borra', async () => {
        const { repo, pending, uc, token } = await pendingWithToken();
        repo.findUserByEmail = () =>
          Promise.resolve({ id: 'u9', fullName: 'X' });

        await expect(uc.verify(token, INPUT.password, REQ)).rejects.toThrow(
          REGISTRATION_EMAIL_TAKEN,
        );
        expect(pending.rows).toHaveLength(0);
      });

      it('carrera de índices únicos (P2002) -> 409 y el pendiente que dejó el rollback se borra', async () => {
        const { pending, uc, token } = await pendingWithToken();
        createClinic.mockRejectedValue(
          new Prisma.PrismaClientKnownRequestError('dup', {
            code: 'P2002',
            clientVersion: 'x',
          }),
        );

        await expect(
          uc.verify(token, INPUT.password, REQ),
        ).rejects.toMatchObject({ status: 409, message: REGISTRATION_IN_USE });
        expect(pending.rows).toHaveLength(0);
      });

      it('P2002 con el pendiente ya consumido por otro uso -> 404 de enlace usado', async () => {
        const { pending, uc, token } = await pendingWithToken();
        createClinic.mockImplementation(() => {
          pending.rows.splice(0, 1);
          return Promise.reject(
            new Prisma.PrismaClientKnownRequestError('dup', {
              code: 'P2002',
              clientVersion: 'x',
            }),
          );
        });

        await expect(uc.verify(token, INPUT.password, REQ)).rejects.toThrow(
          REGISTRATION_LINK_INVALID,
        );
      });

      it('contraseña errónea con el subdominio tomado -> 404 genérico y el pendiente NO se toca', async () => {
        const { repo, pending, uc, token } = await pendingWithToken();
        repo.findTenantBySubdomain = () => Promise.resolve({ id: 't9' });

        await expect(uc.verify(token, 'otra-clave', REQ)).rejects.toThrow(
          REGISTRATION_LINK_INVALID,
        );
        expect(pending.rows).toHaveLength(1);
      });
    });
  });

  describe('primera sede (G1, spec §3.5)', () => {
    it('guarda la sede canónica en el pendiente y verify crea la clínica con ella', async () => {
      const repo = makeRepo();
      const pending = new InMemoryPending();
      const notifier = makeNotifier();
      const uc = newUseCase(repo, pending, notifier, realPassword);

      await uc.execute({
        ...INPUT,
        locationCurrency: ' jpy ',
        locationLocale: 'JA-jp',
      });
      expect(pending.rows[0].location).toEqual({
        country: 'VE',
        currency: 'JPY',
        timeZone: 'Asia/Tokyo',
        locale: 'ja-JP',
        hourCycle: 'h23',
      });

      const { verifyUrl } = notifier.sendVerification.mock.calls[0][0];
      await uc.verify(tokenFrom(verifyUrl), INPUT.password, REQ);
      expect(createClinic).toHaveBeenCalledWith(
        expect.objectContaining({
          location: {
            country: 'VE',
            currency: 'JPY',
            timeZone: 'Asia/Tokyo',
            locale: 'ja-JP',
            hourCycle: 'h23',
          },
        }),
      );
    });

    it('G1-B: con los cinco guarda el reloj elegido (12 h)', async () => {
      const pending = new InMemoryPending();
      const uc = newUseCase(makeRepo(), pending, makeNotifier(), realPassword);
      await uc.execute({
        ...INPUT,
        locationCurrency: 'JPY',
        locationLocale: 'en-US',
        locationTimeZone: 'America/New_York',
        locationHourCycle: 'h12',
      });
      expect(pending.rows[0].location).toEqual({
        country: 'VE',
        currency: 'JPY',
        timeZone: 'America/New_York',
        locale: 'en-US',
        hourCycle: 'h12',
      });
    });

    it('DX-351: sin reloj (o con null) es 400 con field locationHourCycle y no guarda nada', async () => {
      const pending = new InMemoryPending();
      const uc = newUseCase(makeRepo(), pending, makeNotifier(), realPassword);
      for (const locationHourCycle of [undefined, null]) {
        const error = await uc
          .execute({ ...INPUT, locationHourCycle })
          .catch((e: unknown) => e);
        expect(error).toBeInstanceOf(BadRequestException);
        expect((error as BadRequestException).getResponse()).toMatchObject({
          message: 'Elige el reloj de la sede: 12 h o 24 h.',
          field: 'locationHourCycle',
        });
      }
      expect(pending.rows).toHaveLength(0);
    });

    it('G1-B: locationHourCycle solo es 400 con el primer campo que falta', async () => {
      const pending = new InMemoryPending();
      const uc = newUseCase(makeRepo(), pending, makeNotifier(), realPassword);
      const error = await uc
        .execute({ ...LEGACY_INPUT, locationHourCycle: 'h12' })
        .catch((e: unknown) => e);
      expect((error as BadRequestException).getResponse()).toMatchObject({
        message: 'Elige el país de la sede.',
        field: 'locationCountry',
      });
      const invalid = await uc
        .execute({ ...INPUT, locationHourCycle: 'h24' })
        .catch((e: unknown) => e);
      expect((invalid as BadRequestException).getResponse()).toMatchObject({
        message: 'El reloj «h24» no es válido: elige 12 h o 24 h.',
        field: 'locationHourCycle',
      });
      expect(pending.rows).toHaveLength(0);
    });

    it('registration checks locationCountry with the same messages', async () => {
      const pending = new InMemoryPending();
      const uc = newUseCase(makeRepo(), pending, makeNotifier(), realPassword);
      const cases: [unknown, string][] = [
        [null, 'Elige el país de la sede.'],
        ['xx', 'El país «XX» no está en la lista de países.'],
        ['x'.repeat(500), 'El país indicado no está en la lista de países.'],
      ];
      for (const [locationCountry, message] of cases) {
        for (const call of [uc.execute.bind(uc), uc.accept.bind(uc)]) {
          const error = await call({
            ...INPUT,
            locationCountry: locationCountry as string,
          }).catch((e: unknown) => e);
          expect((error as BadRequestException).getResponse()).toMatchObject({
            message,
            field: 'locationCountry',
          });
        }
      }
      expect(pending.rows).toHaveLength(0);
    });

    it('registration normalizes a listed country outside the old pair', async () => {
      const pending = new InMemoryPending();
      const uc = newUseCase(makeRepo(), pending, makeNotifier(), realPassword);
      await uc.execute({ ...INPUT, locationCountry: ' ve ' });
      expect(pending.rows[0].location?.country).toBe('VE');
    });

    it('legacy registration without location fields is 400 with field locationCountry', async () => {
      const pending = new InMemoryPending();
      const uc = newUseCase(makeRepo(), pending, makeNotifier(), realPassword);

      for (const call of [uc.execute.bind(uc), uc.accept.bind(uc)]) {
        const error = await call(LEGACY_INPUT).catch((e: unknown) => e);
        expect(error).toBeInstanceOf(BadRequestException);
        expect((error as BadRequestException).getResponse()).toMatchObject({
          message: 'Elige el país de la sede.',
          field: 'locationCountry',
        });
      }
      expect(pending.rows).toHaveLength(0);
    });

    it.each([
      ['locationCountry', 'Elige el país de la sede.'],
      ['locationCurrency', 'Elige la moneda de la sede.'],
      ['locationTimeZone', 'Elige la zona horaria de la sede.'],
      ['locationLocale', 'Elige el formato regional de la sede.'],
      ['locationHourCycle', 'Elige el reloj de la sede: 12 h o 24 h.'],
    ] as const)(
      'un subconjunto (falta %s) es 400 con su mensaje y no guarda nada',
      async (field, message) => {
        const pending = new InMemoryPending();
        const notifier = makeNotifier();
        const uc = newUseCase(makeRepo(), pending, notifier, realPassword);
        for (const call of [uc.execute.bind(uc), uc.accept.bind(uc)]) {
          const error = await call({ ...INPUT, [field]: undefined }).catch(
            (e: unknown) => e,
          );
          expect(error).toBeInstanceOf(BadRequestException);
          expect((error as BadRequestException).getResponse()).toMatchObject({
            message,
            field,
          });
        }
        expect(pending.rows).toHaveLength(0);
        expect(notifier.withinRecipientQuota).not.toHaveBeenCalled();
      },
    );

    it('moneda que no está en la lista, zona inexistente o formato inválido: 400', async () => {
      const uc = newUseCase(
        makeRepo(),
        new InMemoryPending(),
        makeNotifier(),
        realPassword,
      );
      const cases = [
        [
          { locationCurrency: 'XYZ' },
          'locationCurrency',
          'La moneda XYZ no está en la lista de monedas admitidas.',
        ],
        [
          { locationTimeZone: 'Mars/Olympus' },
          'locationTimeZone',
          'La zona horaria «Mars/Olympus» no existe.',
        ],
        [
          { locationLocale: 'not a locale' },
          'locationLocale',
          'El formato regional «not a locale» no es válido.',
        ],
      ] as const;
      for (const [patch, field, message] of cases) {
        const error = await uc
          .execute({ ...INPUT, ...patch })
          .catch((e: unknown) => e);
        expect((error as BadRequestException).getResponse()).toMatchObject({
          field,
          message,
        });
      }
    });
  });
});
