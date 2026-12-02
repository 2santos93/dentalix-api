import { Module } from '@nestjs/common';
import { CURRENCY_WHITELIST } from './domain/ports/currency-whitelist.port';
import { PrismaCurrencyWhitelist } from './infrastructure/adapters/prisma-currency-whitelist.adapter';

/**
 * DX-112 (BE-010): el puerto `CURRENCY_WHITELIST` (monedas ISO 4217 de la
 * tabla global `currencies`) con su adaptador, en un módulo propio. Lo
 * reexporta `TreatmentPlansModule` (de ahí lo toma payments) y lo importan
 * los módulos que no pueden importar planes sin un ciclo (listas de precios,
 * auth, sedes, gastos, equipos). Nadie fuera de treatment-plans registra el
 * adaptador ni importa su infraestructura.
 */
@Module({
  providers: [
    { provide: CURRENCY_WHITELIST, useClass: PrismaCurrencyWhitelist },
  ],
  exports: [CURRENCY_WHITELIST],
})
export class CurrencyWhitelistModule {}
