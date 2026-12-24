import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { PaymentAdjustmentLineDto } from './payment-adjustment-line.dto';
import { PaymentMethod, type DocumentType } from '@prisma/client';
import { DOCUMENT_TYPES } from '../../../patients/domain/document-type';
import {
  DOC_TYPE_LABEL_PROPERTY,
  DOC_TYPE_NAME_DESCRIPTION,
} from '../../../patients/presentation/dto/doc-type-input';
import {
  FrozenExchangeRateDto,
  PaymentRateUsedDto,
  RATE_USED_DESCRIPTION,
} from './frozen-exchange-rate.dto';
import { EXCHANGE_RATE_SOURCES } from '../../../exchange/domain/exchange-rate-source';

// Respuesta de GET /payments/:id/receipt y POST /payments/:id/receipt/print
// (DX-136). Solo documenta el contrato para Swagger: el caso de uso ya
// devuelve exactamente esta forma (PaymentReceiptView).

export class ReceiptClinicDto {
  @ApiProperty({ example: 'Clínica Demo' })
  name!: string;

  @ApiProperty({
    type: String,
    nullable: true,
    description: 'Razón social (DX-019).',
  })
  legalName!: string | null;

  @ApiProperty({
    type: String,
    nullable: true,
    description: 'Identificador fiscal de la clínica (DX-019).',
  })
  taxId!: string | null;

  @ApiPropertyOptional({
    description:
      'Nombre que la clínica da a su identificador fiscal, congelado al emitir (DX-019). Ausente = el genérico.',
  })
  taxIdLabel?: string;

  @ApiProperty({ type: String, nullable: true })
  address!: string | null;
}

export class ReceiptLocationDto {
  @ApiProperty({ format: 'uuid' })
  id!: string;

  @ApiProperty({ example: 'Sede Norte' })
  name!: string;

  @ApiProperty({ type: String, nullable: true })
  address!: string | null;
}

export class ReceiptPatientDto {
  @ApiProperty({ format: 'uuid' })
  id!: string;

  @ApiProperty({ example: 'Carolina Duque' })
  fullName!: string;

  @ApiProperty({ enum: DOCUMENT_TYPES, enumName: 'DocType' })
  docType!: DocumentType;

  @ApiProperty(DOC_TYPE_LABEL_PROPERTY)
  docTypeLabel!: string | null;

  @ApiProperty({
    description:
      `${DOC_TYPE_NAME_DESCRIPTION} Congelado al emitir el recibo; en los ` +
      'recibos anteriores, el nombre local de hoy o el genérico.',
  })
  docTypeName!: string;

  @ApiProperty({
    type: String,
    nullable: true,
    example: '******5678',
    description: 'Documento enmascarado: nunca se guarda ni se sirve en claro.',
  })
  docNumberMasked!: string | null;
}

export class ReceiptPaymentDto {
  @ApiProperty({ format: 'uuid' })
  id!: string;

  @ApiProperty({ example: 150000 })
  amount!: number;

  @ApiProperty({ description: 'Código ISO 4217 de 3 letras.' })
  currency!: string;

  @ApiProperty({ enum: PaymentMethod, nullable: true })
  method!: PaymentMethod | null;

  @ApiPropertyOptional({
    type: String,
    nullable: true,
    description:
      'DX-377: nombre del medio de pago; ausente en los recibos anteriores.',
  })
  paymentMethodName?: string | null;

  @ApiPropertyOptional({
    type: String,
    nullable: true,
    description:
      'DX-377: referencia del pago; ausente en los recibos anteriores.',
  })
  reference?: string | null;

  @ApiProperty({ format: 'date-time' })
  paidAt!: string;

  @ApiProperty({ example: '2026-10-17', description: 'Día civil en la sede.' })
  paidOn!: string;

  @ApiPropertyOptional({
    type: [PaymentAdjustmentLineDto],
    description:
      'DX-516: ajustes por medio de pago congelados al emitir; ausente sin ajustes, en los recibos anteriores y en un cobro dividido (van en cada línea).',
  })
  adjustments?: PaymentAdjustmentLineDto[];
}

export class ReceiptPlanDto {
  @ApiProperty({ format: 'uuid' })
  id!: string;

  @ApiProperty({ type: String, nullable: true, example: 'Opción A: implante' })
  optionLabel!: string | null;

  @ApiProperty({ format: 'date-time' })
  createdAt!: string;
}

export class ReceiptOpeningBalanceDto {
  @ApiProperty({ format: 'uuid' })
  id!: string;

  @ApiProperty({ example: 'Saldo migrado' })
  concept!: string;

  @ApiProperty({ example: '2026-03-15', description: 'Fecha de corte' })
  asOfDate!: string;
}

export class ReceiptPlanBalanceDto {
  @ApiProperty({ description: 'Código ISO 4217 de 3 letras.' })
  currency!: string;

  @ApiProperty({ example: 900000 })
  billable!: number;

  @ApiProperty({ example: 450000 })
  paid!: number;

  @ApiProperty({ example: 450000 })
  balance!: number;
}

export class ReceiptCashierDto {
  @ApiProperty({ format: 'uuid' })
  id!: string;

  @ApiProperty({ example: 'Recepción Demo' })
  fullName!: string;
}

/** DX-390: una forma de pago del cobro dividido en la foto del recibo. */
export class ReceiptSplitLineDto {
  @ApiProperty({ format: 'uuid', description: 'El abono de la línea.' })
  paymentId!: string;

  @ApiProperty({ minimum: 1, maximum: 5 })
  line!: number;

  @ApiProperty({ example: 50 })
  amount!: number;

  @ApiProperty({ description: 'Código ISO 4217 de la línea.' })
  currency!: string;

  @ApiProperty({ enum: PaymentMethod, nullable: true })
  method!: PaymentMethod | null;

  @ApiProperty({ type: String, nullable: true })
  paymentMethodName!: string | null;

  @ApiProperty({ type: String, nullable: true })
  reference!: string | null;

  @ApiProperty({
    type: Number,
    nullable: true,
    description:
      'La línea en la moneda del plan con su tasa congelada; null «sin tasa».',
  })
  equivalentAmount!: number | null;

  @ApiPropertyOptional({
    type: [PaymentAdjustmentLineDto],
    description:
      'DX-516: ajustes del medio de esta línea; ausente si no tiene ninguno.',
  })
  adjustments?: PaymentAdjustmentLineDto[];
}

/** DX-390: total del cobro dividido en la moneda del plan. */
export class ReceiptSplitTotalDto {
  @ApiProperty({ description: 'Moneda del plan.' })
  currency!: string;

  @ApiProperty({
    type: Number,
    nullable: true,
    description: 'null si alguna línea está «sin tasa».',
  })
  amount!: number | null;
}

/** DX-390: el cobro dividido en la foto del recibo. */
export class ReceiptSnapshotSplitDto {
  @ApiProperty({ type: [ReceiptSplitLineDto] })
  lines!: ReceiptSplitLineDto[];

  @ApiProperty({ type: ReceiptSplitTotalDto })
  total!: ReceiptSplitTotalDto;
}

/** DX-570: la tasa del día con que se convirtió una línea del vuelto. */
export class ReceiptChangeRateDto {
  @ApiProperty({ description: 'Unidades de la moneda de la línea por 1 USD.' })
  fromPerBase!: number;

  @ApiProperty({ description: 'Unidades de la moneda del abono por 1 USD.' })
  toPerBase!: number;

  @ApiProperty({
    enum: EXCHANGE_RATE_SOURCES,
    enumName: 'ExchangeRateSource',
  })
  source!: string;

  @ApiProperty({ example: '2026-11-19', description: 'Día civil de la tasa.' })
  date!: string;
}

/** DX-570: una línea del vuelto en el recibo. */
export class ReceiptChangeLineDto {
  @ApiProperty({ minimum: 1, maximum: 3 })
  line!: number;

  @ApiProperty({ example: 'Pago móvil' })
  paymentMethodName!: string;

  @ApiProperty({ enum: PaymentMethod, enumName: 'PaymentMethod' })
  method!: PaymentMethod;

  @ApiProperty({ description: 'Código ISO 4217 de 3 letras.' })
  currency!: string;

  @ApiProperty({ example: 182.5 })
  amount!: number;

  @ApiProperty({ type: String, nullable: true })
  reference!: string | null;

  @ApiProperty({ example: 5, description: 'En la moneda del abono.' })
  equivalentAmount!: number;

  @ApiProperty({
    type: ReceiptChangeRateDto,
    nullable: true,
    description: 'null en la misma moneda del abono.',
  })
  rate!: ReceiptChangeRateDto | null;
}

/** DX-570: recibido, aplicado y vuelto de un cobro en efectivo. */
export class ReceiptCashChangeDto {
  @ApiProperty({ description: 'Moneda del abono (la de recibido y aplicado).' })
  currency!: string;

  @ApiProperty({ example: 50 })
  tendered!: number;

  @ApiProperty({ example: 45, description: 'Lo acreditado al plan.' })
  applied!: number;

  @ApiProperty({
    example: 45,
    description: 'Lo cobrado: importe ± ajustes por medio de pago (DX-516).',
  })
  collected!: number;

  @ApiProperty({
    example: 0,
    description: 'La diferencia no devuelta que se sumó al abono (0 si nada).',
  })
  remainderToCredit!: number;

  @ApiProperty({ type: [ReceiptChangeLineDto] })
  lines!: ReceiptChangeLineDto[];
}

export class ReceiptSoldLineDto {
  @ApiProperty({ example: 'Cepillo dental' })
  name!: string;

  @ApiProperty({ example: 'unidad' })
  unit!: string;

  @ApiProperty({ example: 2 })
  quantity!: number;

  @ApiProperty({ example: 3 })
  unitPrice!: number;

  @ApiProperty({ example: 6 })
  amount!: number;
}

/** DX-579: lo vendido, con el nombre y el precio de ese momento. */
export class ReceiptProductSaleDto {
  @ApiProperty({ format: 'uuid' })
  id!: string;

  @ApiProperty({
    description: 'Moneda de los precios (la del cobro puede ser otra)',
  })
  currency!: string;

  @ApiProperty({ type: [ReceiptSoldLineDto] })
  lines!: ReceiptSoldLineDto[];
}

export class ReceiptSnapshotDto {
  @ApiProperty({ enum: [1] })
  version!: 1;

  @ApiProperty({ type: ReceiptClinicDto })
  clinic!: ReceiptClinicDto;

  @ApiProperty({ type: ReceiptLocationDto })
  location!: ReceiptLocationDto;

  @ApiProperty({
    description:
      'Falta la razón social o el identificador fiscal: el recibo dice «Datos fiscales pendientes».',
  })
  fiscalDataPending!: boolean;

  @ApiProperty({
    type: ReceiptPatientDto,
    nullable: true,
    description: 'null en una venta de productos sin paciente (DX-579)',
  })
  patient!: ReceiptPatientDto | null;

  @ApiProperty({ type: ReceiptPaymentDto })
  payment!: ReceiptPaymentDto;

  @ApiProperty({
    type: ReceiptPlanDto,
    nullable: true,
    description:
      'null si el abono es contra un saldo migrado (DX-262) o cobra una venta (DX-579)',
  })
  plan!: ReceiptPlanDto | null;

  @ApiPropertyOptional({
    type: ReceiptOpeningBalanceDto,
    nullable: true,
    description:
      'DX-262: saldo migrado del abono (concepto y fecha de corte); ausente o null si es a un plan',
  })
  openingBalance?: ReceiptOpeningBalanceDto | null;

  @ApiPropertyOptional({
    type: ReceiptProductSaleDto,
    description: 'DX-579: la venta de productos que cobra; ausente si no lo es',
  })
  productSale?: ReceiptProductSaleDto;

  @ApiProperty({
    type: ReceiptPlanBalanceDto,
    nullable: true,
    description:
      'Saldo tras el abono: el del plan (en su moneda) o, si el abono va a un saldo migrado (DX-262), lo que queda pendiente de ese saldo; null si no se pudo calcular.',
  })
  planBalance!: ReceiptPlanBalanceDto | null;

  @ApiProperty({
    type: ReceiptCashierDto,
    nullable: true,
    description: 'Quién cobró.',
  })
  cashier!: ReceiptCashierDto | null;

  @ApiPropertyOptional({
    type: ReceiptSnapshotSplitDto,
    nullable: true,
    description:
      'DX-390: las formas de pago del cobro dividido y su total al emitir; ausente o null en un abono suelto (`payment` es entonces su línea 1).',
  })
  split?: ReceiptSnapshotSplitDto | null;

  @ApiPropertyOptional({
    type: ReceiptCashChangeDto,
    description:
      'DX-570: recibido, aplicado y vuelto (con su tasa y su día) de un cobro en efectivo; ausente sin vuelto.',
  })
  cashChange?: ReceiptCashChangeDto;

  @ApiProperty({ example: 'Este documento no es factura' })
  legalNotice!: string;

  @ApiPropertyOptional({
    example: 'Recibo de pago',
    description:
      'DX-515: el título del recibo que configuró la clínica, congelado al ' +
      'emitir. Ausente si no tenía (se imprime «Recibo de caja»).',
  })
  title?: string;

  @ApiPropertyOptional({
    example: 'Este recibo no es una factura',
    description:
      'DX-515: la leyenda de la clínica o de la sede, congelada al emitir. ' +
      'Ausente si no había: no se imprime nada, también al reimprimir un ' +
      'recibo anterior a que se configurara.',
  })
  legend?: string;

  @ApiPropertyOptional({
    type: 'object',
    additionalProperties: { type: 'string' },
    description:
      'DX-517: el texto propio de cada moneda que tenía la clínica al ' +
      'emitir (código ISO → texto), congelado. Ausente si no tenía ninguno: ' +
      'los importes llevan el código ISO, también al reimprimir.',
  })
  currencyTexts?: Record<string, string>;
}

/**
 * DX-376: la tasa del abono para el recibo. Sale de la tasa que congeló el
 * abono (DX-375), no de la de hoy: reimprimir da siempre la misma.
 */
export class ReceiptExchangeRateDto {
  @ApiProperty({
    enum: ['FROZEN', 'MISSING', 'LEGACY'],
    enumName: 'ReceiptExchangeRateStatus',
    description:
      'FROZEN: congeló su tasa (rate y equivalentAmount presentes). MISSING: «sin tasa» de su día. LEGACY: anterior a la tasa congelada y aún sin congelar.',
  })
  status!: 'FROZEN' | 'MISSING' | 'LEGACY';

  @ApiProperty({
    type: FrozenExchangeRateDto,
    nullable: true,
    description:
      'La tasa congelada (moneda de destino, fuente y día); null si no la congeló.',
  })
  rate!: FrozenExchangeRateDto | null;

  @ApiProperty({
    type: PaymentRateUsedDto,
    nullable: true,
    description:
      RATE_USED_DESCRIPTION +
      ' El recibo la enseña como «Tasa usada: 918,77 Bs. por USD (BCV, fecha valor 20/11/2026)».',
  })
  rateUsed!: PaymentRateUsedDto | null;

  @ApiProperty({
    type: Number,
    nullable: true,
    example: 50,
    description:
      'El abono en la moneda de destino (`rate.currency`) con la tasa congelada, redondeado a céntimos; null sin tasa.',
  })
  equivalentAmount!: number | null;
}

/** DX-390: una forma de pago del recibo, con su tasa congelada de hoy. */
export class ReceiptSplitViewLineDto extends ReceiptSplitLineDto {
  @ApiProperty({
    type: ReceiptExchangeRateDto,
    nullable: true,
    description: 'Como `exchangeRate` del recibo, para esta línea.',
  })
  exchangeRate!: ReceiptExchangeRateDto | null;
}

/** DX-390: las formas de pago del recibo y su total con las tasas de hoy. */
export class ReceiptSplitDto {
  @ApiProperty({ type: [ReceiptSplitViewLineDto] })
  lines!: ReceiptSplitViewLineDto[];

  @ApiProperty({ type: ReceiptSplitTotalDto })
  total!: ReceiptSplitTotalDto;
}

export class ReceiptRegionalDto {
  @ApiProperty({
    example: 'America/Caracas',
    description: 'Zona IANA de la sede.',
  })
  timeZone!: string;

  @ApiProperty({
    example: 'es-VE',
    description: 'Locale canónico: separadores y orden de las fechas.',
  })
  locale!: string;

  @ApiProperty({
    enum: ['h12', 'h23'],
    enumName: 'HourCycle',
    description: 'Reloj de la sede: 12 h o 24 h.',
  })
  hourCycle!: 'h12' | 'h23';
}

export class PaymentReceiptDto {
  @ApiProperty({ format: 'uuid' })
  paymentId!: string;

  @ApiProperty({
    example: 'NOR-000123',
    description:
      'Número del recibo, o la referencia antigua REC-xxxxxxxx si es «sin serie».',
  })
  reference!: string;

  @ApiProperty({ type: String, nullable: true, example: 'NOR' })
  seriesPrefix!: string | null;

  @ApiProperty({ type: Number, nullable: true, example: 123 })
  number!: number | null;

  @ApiProperty({
    description: 'Abono anterior a la numeración consecutiva («sin serie»).',
  })
  legacy!: boolean;

  @ApiProperty({ format: 'date-time' })
  issuedAt!: Date;

  @ApiProperty()
  voided!: boolean;

  @ApiProperty({ type: Date, nullable: true })
  voidedAt!: Date | null;

  @ApiProperty({ type: String, nullable: true })
  voidReason!: string | null;

  @ApiProperty({
    type: ReceiptExchangeRateDto,
    nullable: true,
    description:
      'DX-376: la tasa del abono y su equivalente en la moneda de su destino; null si el abono está en esa moneda o es un cobro dividido (DX-390: cada línea lleva la suya en `split`).',
  })
  exchangeRate!: ReceiptExchangeRateDto | null;

  @ApiProperty({
    type: ReceiptSplitDto,
    nullable: true,
    description:
      'DX-390: el cobro dividido del recibo (todas sus formas de pago, cada una con su tasa congelada, y el total en la moneda del plan); null en un abono suelto. El recibo de cualquier línea es el del cobro.',
  })
  split!: ReceiptSplitDto | null;

  @ApiProperty({
    type: ReceiptRegionalDto,
    nullable: true,
    description:
      'DX-521: zona, locale y reloj con los que pintar las fechas y los importes del recibo. La región congelada en la foto al emitir; en un recibo anterior (o «sin serie»), la de hoy de su sede; null si la sede no tiene los tres ajustes válidos. La foto no la repite en `snapshot`.',
  })
  regional!: ReceiptRegionalDto | null;

  @ApiProperty({
    type: ReceiptSnapshotDto,
    description:
      'Foto inmutable al emitir (en los «sin serie», los datos de hoy).',
  })
  snapshot!: ReceiptSnapshotDto;
}

export class SendPaymentReceiptResponseDto {
  @ApiProperty({
    example: 'an***@example.com',
    description: 'Destino enmascarado.',
  })
  sentTo!: string;

  @ApiProperty({
    description:
      'DX-203: salió al email del responsable (un menor o un paciente sin email).',
  })
  sentToResponsible!: boolean;
}
