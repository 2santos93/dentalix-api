/**
 * Lo que los planes de socios ofrecen a los demás módulos (DX-206): la marca
 * de la agenda y lo que el precio de un presupuesto necesita saber de un socio.
 */
export { MembershipsModule } from './memberships.module';
export { MembershipFlags } from './application/membership-flags';
export {
  MEMBERSHIP_REPOSITORY,
  type MembershipFlag,
  type MembershipRepository,
  type PricingMembership,
} from './domain/membership-repository.port';
export {
  MEMBERSHIP_FEE_ITEM_LOCKED_MESSAGE,
  MEMBERSHIP_FEE_PLAN_LOCKED_MESSAGE,
} from './domain/membership-rules';
export { MembershipFlagDto } from './presentation/dto/memberships.dto';
