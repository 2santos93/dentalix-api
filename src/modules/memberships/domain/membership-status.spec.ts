import { membershipStatus } from './membership-status';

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
