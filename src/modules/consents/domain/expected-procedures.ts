import type { ConsentTemplate } from './entities/consent-template.entity';

/**
 * DX-421-bis: ¿el plan encaja con lo que espera la plantilla? Basta con que
 * traiga UNO de sus procedimientos (una plantilla de endodoncia espera
 * cualquiera de las endodoncias, no todas). Sin procedimientos esperados,
 * cualquier plan encaja.
 */
export function matchesExpectedProcedures(
  template: Pick<ConsentTemplate, 'procedures'>,
  planCatalogItemIds: readonly string[],
): boolean {
  return (
    template.procedures.length === 0 ||
    template.procedures.some((p) =>
      planCatalogItemIds.includes(p.catalogItemId),
    )
  );
}
