import { Prisma } from '@peopleflow/database';
import { loanApplicationSchema } from '@peopleflow/types';
import { allocate, installment, loanCalendar } from './loan-repayments';

const D = Prisma.Decimal;

describe('employee loan rules', () => {
  it('uses the company calendar for both the annual limit and the first payroll', () => {
    const instant = new Date('2026-12-31T23:15:00Z');
    expect(loanCalendar(instant, 'Africa/Lagos')).toMatchObject({ year: 2027, firstPeriod: 202702 });
    expect(loanCalendar(instant, 'UTC')).toMatchObject({ year: 2026, firstPeriod: 202701 });
  });

  it('rejects zero, negative, fractional kobo, non-finite or oversized requests', () => {
    for (const amount of [0, -1, '1.001', '1e4', 'Infinity', '10000000000000000', ' ', NaN]) {
      expect(loanApplicationSchema.safeParse({ amount, termMonths: 5, consent: true }).success).toBe(false);
    }
  });

  it('requires explicit consent, a supported term and no client-supplied loan terms or identity', () => {
    const valid = { amount: '250000.50', termMonths: 12, consent: true };
    expect(loanApplicationSchema.parse(valid)).toEqual(valid);
    for (const changes of [{ consent: false }, { termMonths: 13 }, { termMonths: 0 },
      { termMonths: 2.5 }, { interestRate: 0.2 }, { employeeId: 'other' }, { applicationYear: 2027 }]) {
      expect(loanApplicationSchema.safeParse({ ...valid, ...changes }).success).toBe(false);
    }
  });

  it('never exceeds the available paycheck and gives older loans priority', () => {
    const loans = [
      { id: 'old', balance: new D('20.55'), installment: new D(30) },
      { id: 'new', balance: new D(500), installment: new D(50) },
    ];
    expect(allocate(new D(0), loans).repayments).toEqual([]);
    expect(allocate(new D(-50), loans).deduction.toString()).toBe('0');
    const payment = allocate(new D(25), loans);
    expect(payment.repayments.map((p) => p.amount.toFixed(2))).toEqual(['20.55', '4.45']);
    expect(payment.netPay.isZero()).toBe(true);
  });

  it('collects precisely the original principal for every term, including rounding and low net pay', () => {
    for (let term = 1; term <= 12; term++) {
      const principal = new D('123456.79');
      const loan = { id: 'test', balance: principal, installment: installment(principal, term) };
      let paid = new D(0);
      for (let month = 0; month <= term && loan.balance.gt(0); month++) {
        const pay = month === 0 ? new D('15.50') : principal;
        const { deduction, netPay } = allocate(pay, [loan]);
        expect(netPay.gte(0)).toBe(true);
        loan.balance = loan.balance.sub(deduction);
        paid = paid.add(deduction);
      }
      expect(paid.eq(principal)).toBe(true);
    }
  });
});
