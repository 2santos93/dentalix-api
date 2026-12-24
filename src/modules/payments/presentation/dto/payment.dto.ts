import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { PaymentAdjustmentLineDto } from './payment-adjustment-line.dto';
import { PaymentMethod } from '@prisma/client';
import {
  EXCHANGE_RATE_SOURCES,
  type ExchangeRateSource,
} from '../../../exchange/domain/exchange-rate-source';
import {
  PAYMENT_EXCHANGE_RATE_STATUSES,
  type PaymentExchangeRateStatus,
} from '../../domain/payment-exchange-rate';
import {
  EXCHANGE_RATE_STATUS_DESCRIPTION,
  FrozenExchangeRateDto,
  PaymentRateUsedDto,
  RATE_USED_DESCRIPTION,
} from './frozen-exchange-rate.dto';

/** DX-570: la tasa del día congelada en una línea de vuelto en otra moneda. */
export class PaymentChangeRateDto {
  @ApiProperty({ description: 'Unidades de la moneda de la línea por 1 USD.' })
  fromPerBase!: number;

  @ApiProperty({ description: 'Unidades de la moneda del abono por 1 USD.' })
  toPerBase!: number;

  @ApiProperty({ enum: EXCHANGE_RATE_SOURCES, enumName: 'ExchangeRateSource' })
  source!: ExchangeRateSource;

  @ApiProperty({ example: '2026-11-19', description: 'Día civil de la tasa.' })
  date!: string;
}

/** DX-570: una línea del vuelto. */
export class PaymentChangeLineDto {
  @ApiProperty({ minimum: 1, maximum: 3 })
  line!: number;

  @ApiProperty({ format: 'uuid' })
  paymentMethodId!: string;

  @ApiProperty({ example: 'Pago móvil' })
  paymentMethodName!: string;

  @ApiProperty({
    enum: PaymentMethod,
    enumName: 'PaymentMethod',
    description: 'Tipo base del medio: el grupo del arqueo de la caja.',
  })
  method!: PaymentMethod;

  @ApiProperty({ description: 'Código ISO 4217 de 3 letras.' })
  currency!: string;

  @ApiProperty({ example: 182.5 })
  amount!: number;

  @ApiProperty({ type: String, nullable: true })
  reference!: string | null;

  @ApiProperty({ example: 5, description: 'La línea en la moneda del abono.' })
  equivalentAmount!: number;

  @ApiProperty({
    type: PaymentChangeRateDto,
    nullable: true,
    description: 'null en la misma moneda del abono.',
  })
  rate!: PaymentChangeRateDto | null;
}

/** DX-570: lo recibido y el vuelto de un abono en efectivo. */
export class PaymentCashChangeDto {
  @ApiProperty({
    example: 50,
    description: 'Lo recibido, en la moneda del abono.',
  })
  tendered!: number;

  @ApiProperty({
    example: 0,
    description:
      'La diferencia no devuelta que, confirmada, se sumó al importe (0 si nada).',
  })
  remainderToCredit!: number;

  @ApiProperty({ type: [PaymentChangeLineDto] })
  lines!: PaymentChangeLineDto[];
}

// Response shape for Payment endpoints -- documents the Payment entity
// contract for Swagger (same convention as AppointmentDto / SaleDto: exists
// purely for `@ApiProperty` docs, not input validation). The use cases
// already return values shaped exactly like this (Payment entity, see
// ../../domain/entities/payment.entity.ts).
export class PaymentDto {
  @ApiProperty({ format: 'uuid' })
  id!: string;

  @ApiProperty({ format: 'uuid' })
  tenantId!: string;

  @ApiProperty({
    type: String,
    format: 'uuid',
    nullable: true,
    description: 'Plan del abono; null si es contra un saldo migrado (DX-262)',
  })
  treatmentPlanId!: string | null;

  @ApiProperty({
    type: String,
    format: 'uuid',
    nullable: true,
    description: 'Saldo migrado del abono (DX-262); null si es a un plan',
  })
  openingBalanceId!: string | null;

  @ApiProperty({
    type: String,
    format: 'uuid',
    nullable: true,
    description: 'null en el abono de una venta de productos (DX-579)',
  })
  patientId!: string | null;

  @ApiProperty({
    type: String,
    format: 'uuid',
    nullable: true,
    description: 'Venta de productos que cobra (DX-579); null en los demás',
  })
  productSaleId!: string | null;

  @ApiProperty({ example: 100 })
  amount!: number;

  @ApiProperty({ description: 'Código ISO 4217 de 3 letras.' })
  currency!: string;

  @ApiProperty({ format: 'date-time' })
  paidAt!: Date;

  @ApiProperty({
    example: '2026-10-16',
    description:
      'Día civil (YYYY-MM-DD) del pago en la zona IANA de la sede del abono ' +
      '(DX-097). Es el día que se muestra y el de la tasa de cambio.',
  })
  paidOn!: string;

  @ApiProperty({
    enum: PaymentMethod,
    nullable: true,
    description:
      'Método antiguo, derivado del tipo base del medio (DX-377: DIGITAL se ' +
      'guarda como TRANSFER). Se mantiene para informes y réplicas anteriores.',
  })
  method!: PaymentMethod | null;

  @ApiProperty({
    type: String,
    format: 'uuid',
    nullable: true,
    description: 'Medio de pago del catálogo de la clínica (DX-377).',
  })
  paymentMethodId!: string | null;

  @ApiProperty({ type: String, nullable: true, example: 'Pago móvil' })
  paymentMethodName!: string | null;

  @ApiProperty({
    type: String,
    nullable: true,
    description: 'Referencia del pago tal como la dio el pagador (DX-377).',
  })
  reference!: string | null;

  @ApiProperty({
    type: String,
    nullable: true,
    description:
      'DX-515: nº de la factura fiscal emitida fuera de Dentalix (texto libre); null si no se anotó.',
  })
  externalInvoiceNumber!: string | null;

  @ApiProperty({
    type: String,
    nullable: true,
    description:
      'Motivo con que se confirmó una referencia repetida (DX-377); null si no se repetía.',
  })
  duplicateReferenceReason!: string | null;

  @ApiPropertyOptional({
    type: [String],
    description:
      'Solo en la respuesta del alta: ids de los abonos con la misma referencia y medio que se confirmaron con motivo.',
  })
  duplicateReferenceOf?: string[];

  @ApiProperty({ type: String, nullable: true })
  notes!: string | null;

  @ApiProperty({
    type: String,
    format: 'uuid',
    nullable: true,
    description:
      'DX-390: el cobro dividido del abono (el id de su línea 1, que lleva el ' +
      'recibo único); null en un abono de una sola forma de pago.',
  })
  splitId!: string | null;

  @ApiProperty({
    type: Number,
    nullable: true,
    minimum: 1,
    maximum: 5,
    description: 'DX-390: número de la línea en su cobro dividido (1–5).',
  })
  splitLine!: number | null;

  @ApiProperty({ type: String, format: 'uuid', nullable: true })
  createdById!: string | null;

  @ApiProperty({ format: 'date-time' })
  createdAt!: Date;

  @ApiProperty({ format: 'date-time' })
  updatedAt!: Date;

  @ApiProperty({
    type: String,
    nullable: true,
    example: 'NOR-000123',
    description:
      'Número del recibo de caja (DX-136): serie de la sede y consecutivo. ' +
      'null en los abonos anteriores a la numeración («sin serie»; su ' +
      'recibo conserva la referencia antigua REC-xxxxxxxx). DX-390: todas ' +
      'las líneas de un cobro dividido llevan el número de su recibo único.',
  })
  receiptNumber!: string | null;

  @ApiProperty({
    type: String,
    nullable: true,
    description:
      'DX-375: moneda a la que convierte la tasa del abono (la del plan o la ' +
      'del saldo migrado); null en un abono anterior a la tasa congelada aún ' +
      'sin congelar.',
  })
  exchangeRateCurrency!: string | null;

  @ApiProperty({
    type: FrozenExchangeRateDto,
    nullable: true,
    description:
      'DX-375: la tasa que congeló el abono; null en su misma moneda, «sin ' +
      'tasa» o anterior aún sin congelar.',
  })
  frozenRate!: FrozenExchangeRateDto | null;

  @ApiProperty({
    type: PaymentRateUsedDto,
    nullable: true,
    description: RATE_USED_DESCRIPTION,
  })
  rateUsed!: PaymentRateUsedDto | null;

  @ApiProperty({
    enum: PAYMENT_EXCHANGE_RATE_STATUSES,
    enumName: 'PaymentExchangeRateStatus',
    description: EXCHANGE_RATE_STATUS_DESCRIPTION,
  })
  exchangeRateStatus!: PaymentExchangeRateStatus;

  @ApiProperty({
    type: [PaymentAdjustmentLineDto],
    description:
      'DX-516: ajustes por medio de pago congelados en el abono (vacío sin ajustes).',
  })
  adjustments!: PaymentAdjustmentLineDto[];

  @ApiProperty({
    example: 103,
    description:
      'DX-516: lo cobrado = importe + impuestos + recargos − descuentos (sin ajustes, el importe). El saldo del plan se mueve por `amount`.',
  })
  collectedAmount!: number;

  @ApiProperty({
    description:
      'DX-389: el abono tiene comprobante del cobro. La clave del almacén no sale nunca: se ve con `GET /payments/:id/proof/url`.',
  })
  hasProof!: boolean;

  @ApiPropertyOptional({
    type: PaymentCashChangeDto,
    nullable: true,
    description:
      'DX-570: lo recibido y el vuelto de un abono en efectivo; null sin vuelto. Recibido = lo cobrado + Σ equivalentes del vuelto.',
  })
  cashChange?: PaymentCashChangeDto | null;
}
