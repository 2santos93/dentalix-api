import { ApiProperty } from '@nestjs/swagger';
import { PaymentAdjustmentLineDto } from './payment-adjustment-line.dto';
import {
  PaymentAdjustmentType,
  PaymentMethod,
  TreatmentPlanStatus,
} from '@prisma/client';
import {
  PaymentRateUsedDto,
  RATE_USED_DESCRIPTION,
} from './frozen-exchange-rate.dto';

// Forma de la respuesta de `GET /payments` (la caja). Existe solo para
// documentar el contrato en Swagger —de ahí sale el tipo del cliente web vía
// `openapi-typescript`—, no para validar entrada. Misma convención que
// CatalogDirectoryResponseDto / ListInventoryItemsResponseDto.

export class CashLocationRefDto {
  @ApiProperty({ format: 'uuid' })
  id!: string;

  @ApiProperty({ example: 'Sede principal' })
  name!: string;
}

export class CashPatientRefDto {
  @ApiProperty({ format: 'uuid' })
  id!: string;

  @ApiProperty({ example: 'Ana Gómez', description: 'Nombre y apellido' })
  fullName!: string;
}

export class SoldProductDto {
  @ApiProperty({ example: 'Cepillo dental' })
  name!: string;

  @ApiProperty({ example: 2 })
  quantity!: number;
}

/** DX-579: la venta de productos que cobra un abono. */
export class ProductSaleRefDto {
  @ApiProperty({ format: 'uuid' })
  id!: string;

  @ApiProperty({ type: [SoldProductDto] })
  lines!: SoldProductDto[];
}

export class CashTreatmentPlanRefDto {
  @ApiProperty({ format: 'uuid' })
  id!: string;

  @ApiProperty({ enum: TreatmentPlanStatus })
  status!: TreatmentPlanStatus;

  @ApiProperty({
    format: 'date-time',
    description:
      'El plan no tiene título: la web lo nombra por su fecha de creación.',
  })
  createdAt!: Date;
}

export class CashOpeningBalanceRefDto {
  @ApiProperty({ format: 'uuid' })
  id!: string;

  @ApiProperty({ example: 'Saldo migrado' })
  concept!: string;
}

export class CashPaymentMethodRefDto {
  @ApiProperty({ format: 'uuid' })
  id!: string;

  @ApiProperty({ example: 'Pago móvil' })
  name!: string;
}

export class CashPaymentDto {
  @ApiProperty({ format: 'uuid' })
  id!: string;

  @ApiProperty({
    type: String,
    format: 'uuid',
    nullable: true,
    description:
      'Quién registró el abono; `null` en abonos antiguos sin autor.',
  })
  createdById!: string | null;

  @ApiProperty({
    description:
      'Si quien consulta puede anular este abono: ADMIN siempre; RECEPTION ' +
      'solo los que registró ella el mismo día (calendario de la sede del ' +
      'abono). Solo orienta a la interfaz: `DELETE /payments/:id` vuelve a ' +
      'aplicar la regla.',
  })
  canVoid!: boolean;

  @ApiProperty({
    description:
      'DX-091: el día del abono (en su sede) está en un período contable cerrado. ' +
      'Entonces `canVoid` es `false`, salvo para el ADMIN con la exención de la ' +
      'clínica, que anula indicando `lockOverrideReason`.',
  })
  periodLocked!: boolean;

  @ApiProperty({
    format: 'date-time',
    description:
      'Instante del pago. Un abono registrado solo con fecha (YYYY-MM-DD) se ' +
      'guarda al mediodía de la zona de su sede. Para mostrar el día, usar `paidOn`.',
  })
  paidAt!: Date;

  @ApiProperty({
    example: '2026-10-16',
    description:
      'Día civil (YYYY-MM-DD) de `paidAt` en la zona IANA de la sede del ' +
      'abono (DX-097): el día de caja en que cuenta. Un abono a las 20:00 de ' +
      'una sede en UTC−5 es de ese día aunque en UTC ya sea el siguiente.',
  })
  paidOn!: string;

  @ApiProperty({
    example: '2026-10-16',
    description:
      'Día civil (YYYY-MM-DD) en que se registró el abono, en la zona de su ' +
      'sede. Puede diferir de `paidOn` (fecha de pago antigua registrada ' +
      'después); la ventana de anulación de recepción mira este día.',
  })
  registeredOn!: string;

  @ApiProperty({
    description: 'Si `registeredOn` es hoy en la zona de la sede del abono.',
  })
  registeredToday!: boolean;

  @ApiProperty({
    type: Number,
    nullable: true,
    example: 150000,
    description: 'SEC-043: `null` con `amountHidden`.',
  })
  amount!: number | null;

  @ApiProperty({
    type: String,
    nullable: true,
    description:
      'Código ISO 4217 de 3 letras. SEC-043: `null` con `amountHidden`.',
  })
  currency!: string | null;

  @ApiProperty({
    description:
      'SEC-043: rige el arqueo ciego, quien consulta no es ADMIN y el abono cuenta en una caja aún abierta. Va sin `amount`, `currency`, `collectedAmount`, `notes` ni `reference` (null) y sin `adjustments` (vacío), y no suma en el resumen. Recibo y anulación funcionan igual. Las cifras vuelven al cerrar la caja.',
  })
  amountHidden!: boolean;

  @ApiProperty({ enum: PaymentMethod, nullable: true })
  method!: PaymentMethod | null;

  @ApiProperty({
    type: CashPaymentMethodRefDto,
    nullable: true,
    description:
      'DX-377: medio de pago (el inicial de su método si el abono es de una réplica anterior).',
  })
  paymentMethod!: CashPaymentMethodRefDto | null;

  @ApiProperty({ type: String, nullable: true })
  reference!: string | null;

  @ApiProperty({
    type: String,
    nullable: true,
    description:
      'DX-515: nº de la factura fiscal emitida fuera de Dentalix; null si no se anotó.',
  })
  externalInvoiceNumber!: string | null;

  @ApiProperty({ type: String, nullable: true })
  notes!: string | null;

  @ApiProperty({ type: CashLocationRefDto })
  location!: CashLocationRefDto;

  @ApiProperty({
    type: CashPatientRefDto,
    nullable: true,
    description: 'null en una venta de productos sin paciente (DX-579)',
  })
  patient!: CashPatientRefDto | null;

  @ApiProperty({
    type: CashTreatmentPlanRefDto,
    nullable: true,
    description: 'null si el abono es contra un saldo migrado (DX-262)',
  })
  treatmentPlan!: CashTreatmentPlanRefDto | null;

  @ApiProperty({
    type: CashOpeningBalanceRefDto,
    nullable: true,
    description: 'Saldo migrado del abono (DX-262); null si es a un plan',
  })
  openingBalance!: CashOpeningBalanceRefDto | null;

  @ApiProperty({
    type: ProductSaleRefDto,
    nullable: true,
    description: 'Venta de productos que cobra (DX-579), o null',
  })
  productSale!: ProductSaleRefDto | null;

  @ApiProperty({
    type: String,
    format: 'uuid',
    nullable: true,
    description:
      'DX-390: el cobro dividido del abono (el id de su línea 1); `null` en ' +
      'un abono de una sola forma de pago. Anular una línea anula el cobro entero.',
  })
  splitId!: string | null;

  @ApiProperty({
    type: Number,
    nullable: true,
    example: 2,
    description:
      'DX-390: cuántas formas de pago tiene su cobro dividido (también las ' +
      'que el filtro no muestra); `null` en un abono suelto.',
  })
  splitLines!: number | null;

  @ApiProperty({
    type: String,
    nullable: true,
    example: 'PRI-000123',
    description:
      'DX-414: número del recibo de caja del abono (DX-136); todas las líneas ' +
      'de un cobro dividido llevan el de su recibo único. `null` en un abono ' +
      'anterior a la numeración.',
  })
  receiptNumber!: string | null;

  @ApiProperty({
    description:
      'DX-389: el abono tiene comprobante del cobro. Se ve con `GET /payments/:id/proof/url`.',
  })
  hasProof!: boolean;

  @ApiProperty({
    description:
      'DX-571: conciliado con un movimiento del extracto del banco (Caja › Conciliación).',
  })
  reconciled!: boolean;

  @ApiProperty({
    type: PaymentRateUsedDto,
    nullable: true,
    description: RATE_USED_DESCRIPTION,
  })
  rateUsed!: PaymentRateUsedDto | null;

  @ApiProperty({
    type: [PaymentAdjustmentLineDto],
    description:
      'DX-516: ajustes por medio de pago congelados en el abono (vacío sin ajustes).',
  })
  adjustments!: PaymentAdjustmentLineDto[];

  @ApiProperty({
    type: Number,
    nullable: true,
    example: 103,
    description:
      'DX-516: lo cobrado = importe + impuestos + recargos − descuentos (sin ajustes, el importe). El saldo del plan se mueve por `amount`. SEC-043: `null` con `amountHidden`.',
  })
  collectedAmount!: number | null;
}

export class CashCurrencyTotalDto {
  @ApiProperty({ description: 'Código ISO 4217 de 3 letras.' })
  currency!: string;

  @ApiProperty({ example: 350000, description: 'Suma sin convertir' })
  total!: number;

  @ApiProperty({ example: 3 })
  count!: number;
}

export class CashMethodTotalDto {
  @ApiProperty({
    enum: PaymentMethod,
    nullable: true,
    description: '`null` = abonos registrados sin método',
  })
  method!: PaymentMethod | null;

  @ApiProperty({ description: 'Código ISO 4217 de 3 letras.' })
  currency!: string;

  @ApiProperty({ example: 200000 })
  total!: number;

  @ApiProperty({ example: 2 })
  count!: number;
}

export class CashPaymentMethodTotalDto {
  @ApiProperty({
    type: String,
    format: 'uuid',
    nullable: true,
    description:
      'Medio de pago (DX-377). Un abono de una réplica anterior cuenta en el ' +
      'medio inicial de su método; `null` = abonos sin método.',
  })
  paymentMethodId!: string | null;

  @ApiProperty({ type: String, nullable: true, example: 'Pago móvil' })
  name!: string | null;

  @ApiProperty({ description: 'Código ISO 4217 de 3 letras.' })
  currency!: string;

  @ApiProperty({ example: 200000 })
  total!: number;

  @ApiProperty({ example: 2 })
  count!: number;
}

/** DX-516: total de los ajustes por medio de pago del período, por moneda y tipo. */
export class CashAdjustmentTotalDto {
  @ApiProperty({ description: 'Código ISO 4217 de 3 letras.' })
  currency!: string;

  @ApiProperty({
    enum: PaymentAdjustmentType,
    enumName: 'PaymentAdjustmentType',
  })
  type!: PaymentAdjustmentType;

  @ApiProperty({ example: 3, description: 'Suma (en positivo) sin convertir.' })
  total!: number;

  @ApiProperty({ example: 1, description: 'Número de líneas de ajuste.' })
  count!: number;
}

/** DX-516: lo cobrado del período en UNA moneda (abonos ± ajustes). */
export class CashCollectedTotalDto {
  @ApiProperty({ description: 'Código ISO 4217 de 3 letras.' })
  currency!: string;

  @ApiProperty({ example: 103 })
  total!: number;
}

export class CashPaymentsSummaryDto {
  @ApiProperty({ description: 'Número de abonos del período' })
  count!: number;

  @ApiProperty({
    type: [CashCurrencyTotalDto],
    description:
      'Total por moneda, sin convertir (no hay moneda base de la clínica).',
  })
  byCurrency!: CashCurrencyTotalDto[];

  @ApiProperty({
    type: [CashMethodTotalDto],
    description: 'Total por método y moneda.',
  })
  byMethod!: CashMethodTotalDto[];

  @ApiProperty({
    type: [CashPaymentMethodTotalDto],
    description: 'DX-377: total por medio de pago de la clínica y moneda.',
  })
  byPaymentMethod!: CashPaymentMethodTotalDto[];

  @ApiProperty({
    type: [CashAdjustmentTotalDto],
    description:
      'DX-516: ajustes por medio de pago de los abonos del período, por moneda y tipo (vacío sin ajustes).',
  })
  adjustments!: CashAdjustmentTotalDto[];

  @ApiProperty({
    type: [CashCollectedTotalDto],
    description:
      'DX-516: lo cobrado por moneda: abonos + impuestos + recargos − descuentos (sin ajustes, igual que `byCurrency`).',
  })
  collected!: CashCollectedTotalDto[];
}

export class CashScopeDto {
  @ApiProperty({
    type: CashLocationRefDto,
    nullable: true,
    description:
      'Sede activa del request (X-Location-Id), o null = todas las sedes.',
  })
  location!: CashLocationRefDto | null;
}

export class CashPaymentsResponseDto {
  @ApiProperty({ type: [CashPaymentDto] })
  items!: CashPaymentDto[];

  @ApiProperty({
    description: 'Abonos que casan con los filtros, no solo los de la página',
  })
  total!: number;

  @ApiProperty()
  page!: number;

  @ApiProperty()
  pageSize!: number;

  @ApiProperty({ example: '2026-10-01' })
  from!: string;

  @ApiProperty({ example: '2026-10-31' })
  to!: string;

  @ApiProperty({ type: CashScopeDto })
  scope!: CashScopeDto;

  @ApiProperty({
    type: CashPaymentsSummaryDto,
    description: 'Resumen del período entero con los mismos filtros.',
  })
  summary!: CashPaymentsSummaryDto;

  @ApiProperty({
    description:
      'SEC-043: rige el arqueo ciego y quien consulta no es ADMIN: el resumen no suma los abonos que cuentan en una caja aún abierta y esas filas van sin importe (`amountHidden`). Las cifras vuelven al cerrarla.',
  })
  blindHidden!: boolean;
}
