import { membershipStatus, remainingBenefits } from './membership-status';

const member = { endsOn: null, graceDays: 5 };
const fee = { dueOn: '2027-03-10', balanceCents: 1000 };

describe('estado del socio (DX-206)', () => {
  it('entra en mora al día siguiente de agotar la gracia', () => {
    expect(membershipStatus(member, [fee], '2027-03-15')).toBe('ACTIVE');
    expect(membershipStatus(member, [fee], '2027-03-16')).toBe('PAST_DUE');
  });

  it('al pagar la cuota vuelve a estar al día; un pago parcial no basta', () => {
    const paid = { ...fee, balanceCents: 0 };
    const partial = { ...fee, balanceCents: 1 };
    expect(membershipStatus(member, [paid], '2027-06-01')).toBe('ACTIVE');
    expect(membershipStatus(member, [partial], '2027-06-01')).toBe('PAST_DUE');
  });

  it('la baja gana a la mora, desde su día', () => {
    const ended = { ...member, endsOn: '2027-04-01' };
    expect(membershipStatus(ended, [fee], '2027-03-31')).toBe('PAST_DUE');
    expect(membershipStatus(ended, [fee], '2027-04-01')).toBe('ENDED');
  });
});

describe('beneficios restantes (DX-206)', () => {
  const cleaning = { catalogItemId: 'limpieza', quantityPerYear: 2 };
  const use = (yearIndex: number) => ({ catalogItemId: 'limpieza', yearIndex });
  const left = (uses: ReturnType<typeof use>[], today: string) =>
    remainingBenefits('2027-03-10', [cleaning], uses, today)[0].remaining;

  it('«1 de 2» tras la primera, y ninguna tras la segunda', () => {
    expect(left([], '2027-05-01')).toBe(2);
    expect(left([use(0)], '2027-05-01')).toBe(1);
    expect(left([use(0), use(0)], '2027-05-01')).toBe(0);
    expect(left([use(0), use(0), use(0)], '2027-05-01')).toBe(0);
  });

  it('el aniversario las devuelve todas', () => {
    expect(left([use(0), use(0)], '2028-03-09')).toBe(0);
    expect(left([use(0), use(0)], '2028-03-10')).toBe(2);
  });
});
