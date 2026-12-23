import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  ClinicRole,
  ConsentSignerType,
  ResponsibleRelationship,
  SignatureRequestChannel,
  SignatureRequestType,
  SignedConsentPdfStatus,
  TreatmentPlanStatus,
} from '@prisma/client';
import {
  IsEnum,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  MaxLength,
} from 'class-validator';
import { SECOND_CURRENCY_FORMAT_MESSAGE } from '../../application/budget-presentation';
import { SIGNATURE_REQUEST_STATUSES } from '../../domain/signature-request-status';

const TYPE_PROPERTY = {
  enum: SignatureRequestType,
  enumName: 'SignatureRequestType',
  description:
    'CONSENT = consentimiento informado. BUDGET = presupuesto de un plan «Presentado» para que el paciente lo acepte a distancia (DX-415).',
};
const CHANNEL_PROPERTY = {
  enum: SignatureRequestChannel,
  enumName: 'SignatureRequestChannel',
};
const SIGNER_PROPERTY = {
  enum: ConsentSignerType,
  enumName: 'ConsentSignerType',
};

export class CreateSignatureRequestDto {
  @ApiProperty(TYPE_PROPERTY)
  @IsEnum(SignatureRequestType)
  type!: SignatureRequestType;

  @ApiProperty(CHANNEL_PROPERTY)
  @IsEnum(SignatureRequestChannel)
  channel!: SignatureRequestChannel;

  @ApiPropertyOptional({
    format: 'uuid',
    description: 'Plantilla del consentimiento (obligatoria en CONSENT).',
  })
  @IsOptional()
  @IsUUID()
  templateId?: string;

  @ApiPropertyOptional({
    format: 'uuid',
    description:
      'Plan del paciente. CONSENT: rellena {{tratamiento}} (opcional). BUDGET: el plan «Presentado» cuyo presupuesto se envía (obligatorio).',
  })
  @IsOptional()
  @IsUUID()
  treatmentPlanId?: string;

  @ApiPropertyOptional({
    format: 'uuid',
    description:
      'Profesional que nombra el texto y firmará después en la app. Por defecto, quien envía si tiene rol clínico (recepción debe elegirlo).',
  })
  @IsOptional()
  @IsUUID()
  professionalId?: string;

  @ApiPropertyOptional({
    pattern: '^[A-Z]{3}$',
    description:
      'DX-560 (solo BUDGET): segunda moneda orientativa del enlace (ISO 4217), que elige quien envía. Regla: (a) esta, si viene: distinta de la moneda del plan (400 «La segunda moneda debe ser distinta de la del presupuesto.») y del catálogo de monedas (400 «La segunda moneda no está en el catálogo de monedas.»); (b) sin ella, la moneda de la sede del envío si es distinta de la del plan; (c) si no, sin segunda moneda. La tasa es la que la clínica ya tiene guardada ese día en la zona de la sede (nunca el proveedor); sin tasa guardada, el enlace va sin segunda moneda. En CONSENT, 400. Los avisos del seguimiento automático (DX-561) solo usan (b)/(c).',
  })
  @IsOptional()
  @Matches(/^[A-Z]{3}$/, { message: SECOND_CURRENCY_FORMAT_MESSAGE })
  secondCurrency?: string;

  @ApiPropertyOptional({
    maxLength: 200,
    description:
      'DX-060-bis (CONSENT a un menor, firma su responsable): nombre del tutor que firma. Sin él, el del responsable en la ficha.',
  })
  @IsOptional()
  @IsString()
  @MaxLength(200)
  guardianName?: string;

  @ApiPropertyOptional({
    maxLength: 60,
    description:
      'DX-060-bis: documento del tutor. Sin él, el del responsable en la ficha; si tampoco consta, 400 «Si firma un tutor, su nombre y su documento son obligatorios».',
  })
  @IsOptional()
  @IsString()
  @MaxLength(60)
  guardianDocument?: string;

  @ApiPropertyOptional({
    enum: ResponsibleRelationship,
    enumName: 'ResponsibleRelationship',
    description:
      'DX-060-bis: relación del tutor con el paciente. Sin ella, la del responsable en la ficha. El texto congelado abre con la cláusula de representación (la misma que en la clínica).',
  })
  @IsOptional()
  @IsEnum(ResponsibleRelationship)
  guardianRelationship?: ResponsibleRelationship;
}

export class SignatureRequestDto {
  @ApiProperty({ format: 'uuid' }) id!: string;
  @ApiProperty({ format: 'uuid' }) patientId!: string;
  @ApiProperty({
    format: 'uuid',
    description: 'Sede desde la que se envió (sus horas, con su reloj)',
  })
  locationId!: string;
  @ApiProperty(TYPE_PROPERTY) type!: SignatureRequestType;
  @ApiProperty(CHANNEL_PROPERTY) channel!: SignatureRequestChannel;
  @ApiProperty({ type: String, format: 'uuid', nullable: true })
  templateId!: string | null;
  @ApiProperty({ type: Number, nullable: true })
  templateVersion!: number | null;
  @ApiProperty({
    type: String,
    format: 'uuid',
    nullable: true,
    description:
      'BUDGET: el plan cuyo presupuesto se envió. CONSENT: el plan de {{tratamiento}}, si lo hubo.',
  })
  treatmentPlanId!: string | null;
  @ApiProperty() title!: string;
  @ApiProperty({ description: 'Destino enmascarado (an***@dominio)' })
  destinationMasked!: string;
  @ApiProperty(SIGNER_PROPERTY) signerType!: ConsentSignerType;
  @ApiProperty({ description: 'Quien firma: el paciente o su responsable' })
  signerName!: string;
  @ApiProperty({ format: 'uuid' }) professionalUserId!: string;
  @ApiProperty() professionalName!: string;
  @ApiProperty({
    enum: SIGNATURE_REQUEST_STATUSES,
    enumName: 'SignatureRequestStatus',
    description:
      'SENT = enviado; OPENED = abierto (pidió el código); LOCKED = bloqueado tras 5 fallos; EXPIRED = caducado; REVOKED = anulado; SIGNED_BY_PATIENT = falta la firma del profesional; COMPLETE = completo.',
  })
  status!: (typeof SIGNATURE_REQUEST_STATUSES)[number];
  @ApiProperty({ format: 'date-time' }) sentAt!: Date;
  @ApiProperty({
    type: String,
    nullable: true,
    description:
      'Quién la envió; null en las del seguimiento automático (origin FOLLOW_UP)',
  })
  sentByName!: string | null;
  @ApiProperty({
    enum: ['STAFF', 'FOLLOW_UP'],
    enumName: 'SignatureRequestOrigin',
    description:
      'DX-561: STAFF = la envió la clínica; FOLLOW_UP = el seguimiento automático de presupuestos (sin usuario)',
  })
  origin!: 'STAFF' | 'FOLLOW_UP';
  @ApiProperty({ format: 'date-time' }) expiresAt!: Date;
  @ApiProperty({ type: String, format: 'date-time', nullable: true })
  openedAt!: Date | null;
  @ApiProperty({ type: String, format: 'date-time', nullable: true })
  verifiedAt!: Date | null;
  @ApiProperty({ type: String, format: 'date-time', nullable: true })
  lockedAt!: Date | null;
  @ApiProperty() failedAttempts!: number;
  @ApiProperty({ type: String, format: 'date-time', nullable: true })
  signedAt!: Date | null;
  @ApiProperty({ type: String, format: 'date-time', nullable: true })
  revokedAt!: Date | null;
  @ApiProperty({ type: String, format: 'uuid', nullable: true })
  consentId!: string | null;
  @ApiProperty({
    type: String,
    nullable: true,
    description: 'IP desde la que firmó el paciente (evidencia)',
  })
  signedIpAddress!: string | null;
  @ApiProperty({
    type: String,
    format: 'uuid',
    nullable: true,
    description:
      'BUDGET (DX-415): la aceptación del plan que produjo la firma del paciente',
  })
  budgetAcceptanceId!: string | null;
  @ApiProperty({
    type: String,
    format: 'date-time',
    nullable: true,
    description: 'Firma del profesional en la app (Completo)',
  })
  countersignedAt!: Date | null;
  @ApiProperty({
    enum: SignedConsentPdfStatus,
    enumName: 'SignedConsentPdfStatus',
    nullable: true,
    description:
      'DX-422: PDF firmado del consentimiento completo (PENDING generándose o reintentando, READY archivado en los documentos del paciente, FAILED)',
  })
  signedPdfStatus!: SignedConsentPdfStatus | null;
  @ApiProperty({
    type: String,
    format: 'uuid',
    nullable: true,
    description:
      'DX-422: documento del paciente con el PDF firmado (READY): se descarga con GET /patients/:patientId/documents/:id/url/download',
  })
  signedPdfDocumentId!: string | null;
  @ApiProperty({
    type: String,
    format: 'date-time',
    nullable: true,
    description:
      'DX-443: último envío de la copia del PDF firmado al paciente (o a su responsable) por email, con un enlace de un solo uso; null si aún no se envió (o es de antes de DX-443). Se reenvía con POST /patients/:patientId/consents/:consentId/signed-pdf/copy',
  })
  signedPdfCopySentAt!: Date | null;
}

export class SignatureRequestCreatedDto extends SignatureRequestDto {
  @ApiProperty({
    description:
      'false si el email no se pudo encolar: la solicitud queda registrada; anúlala y envía otra.',
  })
  emailQueued!: boolean;
}

class SignatureTemplateOptionDto {
  @ApiProperty({ format: 'uuid' }) id!: string;
  @ApiProperty() title!: string;
  @ApiProperty() version!: number;
  @ApiProperty({
    description:
      'El texto usa {{tratamiento}}: sin plan, el documento dirá «el tratamiento indicado por el profesional en la consulta» (DX-060)',
  })
  usesTreatment!: boolean;
  @ApiProperty({
    type: String,
    format: 'date-time',
    nullable: true,
    description:
      'Última vez que el paciente lo firmó y quedó completo (con la firma del profesional)',
  })
  lastCompletedAt!: Date | null;
  @ApiProperty({
    type: [String],
    example: ['Endodoncia'],
    description:
      'DX-421-bis: nombres de los procedimientos que la plantilla espera en el plan. Vacío = no espera ninguno',
  })
  expectedProcedures!: string[];
}

class SignatureProfessionalOptionDto {
  @ApiProperty({ format: 'uuid' }) id!: string;
  @ApiProperty() fullName!: string;
  @ApiProperty({ enum: ClinicRole, enumName: 'ClinicRole' }) role!: ClinicRole;
}

class SignaturePlanOptionDto {
  @ApiProperty({ format: 'uuid' }) id!: string;
  @ApiProperty({ enum: TreatmentPlanStatus, enumName: 'TreatmentPlanStatus' })
  status!: TreatmentPlanStatus;
  @ApiProperty({
    type: String,
    nullable: true,
    description: 'Nombre de la alternativa (DX-040)',
  })
  optionLabel!: string | null;
  @ApiProperty({ format: 'date-time' }) createdAt!: Date;
  @ApiProperty({
    type: [String],
    example: ['Endodoncia', 'Corona', 'Implante dental'],
    description:
      'DX-421: los primeros procedimientos del plan (hasta 3, en su orden; el nombre del catálogo, como en {{tratamiento}}). Vacío si no tiene',
  })
  procedures!: string[];
  @ApiProperty({
    type: 'integer',
    example: 5,
    description:
      'DX-421: cuántos procedimientos tiene el plan; «y N más» = procedureCount − procedures.length',
  })
  procedureCount!: number;
  @ApiProperty({
    type: Number,
    example: 1345.55,
    description:
      'DX-421: total del plan (Σ precio − descuento de sus ítems, como el detalle del plan y el presupuesto), en `currency`',
  })
  total!: number;
  @ApiProperty({
    description:
      'DX-421: ISO 4217 del plan (la de la sede donde se creó): la moneda de `total`',
  })
  currency!: string;
  @ApiProperty({
    type: [String],
    format: 'uuid',
    description:
      'DX-421-bis: plantillas activas que esperan procedimientos y este plan no trae ninguno de ellos: se avisa, sin bloquear',
  })
  mismatchedTemplateIds!: string[];
}

class SignatureRecipientOptionDto {
  @ApiProperty() allowed!: boolean;
  @ApiProperty({
    type: String,
    nullable: true,
    description: 'Por qué no se puede enviar (en español)',
  })
  reason!: string | null;
  @ApiProperty({ type: String, nullable: true })
  destinationMasked!: string | null;
  @ApiProperty({ ...SIGNER_PROPERTY, nullable: true })
  signerType!: ConsentSignerType | null;
  @ApiProperty({ type: String, nullable: true }) signerName!: string | null;
  @ApiProperty({
    type: String,
    nullable: true,
    description:
      'DX-060-bis: documento del responsable que firma (GUARDIAN), tal como lo pinta el texto; null si firma el paciente o no consta',
  })
  signerDocument!: string | null;
  @ApiProperty({
    enum: ResponsibleRelationship,
    enumName: 'ResponsibleRelationship',
    nullable: true,
    description:
      'DX-060-bis: relación del responsable que firma con el paciente (GUARDIAN); null si firma el paciente',
  })
  signerRelationship!: ResponsibleRelationship | null;
  @ApiProperty({
    description:
      'Menor según la mayoría de edad de la clínica: firma su responsable',
  })
  minor!: boolean;
}

export class SignatureRequestOptionsDto {
  @ApiProperty({ type: [SignatureTemplateOptionDto] })
  templates!: SignatureTemplateOptionDto[];
  @ApiProperty({
    type: [SignatureProfessionalOptionDto],
    description:
      'Quienes pueden firmar un consentimiento como profesional (DX-421, la misma regla que la firma en la clínica: odontólogo o administrador con membresía viva). Ni asistente ni recepción',
  })
  professionals!: SignatureProfessionalOptionDto[];
  @ApiProperty({
    type: String,
    format: 'uuid',
    nullable: true,
    description:
      'Quien envía, solo si está en `professionals` (DX-421: si no es null, también puede firmar como profesional en la clínica)',
  })
  defaultProfessionalId!: string | null;
  @ApiProperty({
    type: [SignaturePlanOptionDto],
    description:
      'Planes del paciente sin cancelar (para {{tratamiento}}), más recientes primero, con su etiqueta (DX-421: procedimientos y total). También sirve al selector de plan de la firma en la clínica',
  })
  plans!: SignaturePlanOptionDto[];
  @ApiProperty({ type: SignatureRecipientOptionDto })
  recipient!: SignatureRecipientOptionDto;
}
