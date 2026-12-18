import { ConflictException } from '@nestjs/common';
import { Prisma, type PrismaClient } from '@peopleflow/database';

const D = Prisma.Decimal;
type Amount = Prisma.Decimal;
type Tx = Prisma.TransactionClient;

export function loanCalendar(now: Date, timeZone: string) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone, year: 'numeric', month: 'numeric', day: 'numeric',
  }).formatToParts(now);
  const value = (type: 'year' | 'month' | 'day') => Number(parts.find((p) => p.type === type)!.value);
  const year = value('year');
  const month = value('month');
  return {
    year,
    today: new Date(Date.UTC(year, month - 1, value('day'))),
    firstPeriod: month === 12 ? (year + 1) * 100 + 1 : year * 100 + month + 1,
  };
}

/** Principal plus flat, non-compounding interest applied once over the term. */
export function totalRepayable(principal: Amount, interestRate: Amount | string | number) {
  return principal.mul(new D(interestRate).div(100).add(1)).toDecimalPlaces(2, D.ROUND_HALF_UP);
}

// Round up to a kobo. The remaining balance caps the final installment.
export function installment(totalRepayable: Amount, termMonths: number) {
  return totalRepayable.div(termMonths).toDecimalPlaces(2, D.ROUND_UP);
}

/** YYYYMM arithmetic: the period `months` calendar months after `period`. */
export function addPeriods(period: number, months: number) {
  const index = Math.floor(period / 100) * 12 + ((period % 100) - 1) + months;
  return Math.floor(index / 12) * 100 + (index % 12) + 1;
}

/** Serialize funding and payroll approvals per company. The next statement sees
 * all reservations committed by the previous holder under READ COMMITTED. */
export function loanTransaction<T>(prisma: PrismaClient, companyId: string, fn: (tx: Tx) => Promise<T>) {
  return prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT set_config('app.company_id', ${companyId}, true)`;
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${companyId}, 0))`;
    return fn(tx);
  }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted });
}

export function remaining(totalRepayable: Amount, repayments: { amount: Amount }[]) {
  return repayments.reduce((balance, entry) => balance.sub(entry.amount), totalRepayable);
}

type DueLoan = { id: string; balance: Amount; installment: Amount };
export type Allocation = { loanId: string; amount: Amount };

export async function dueLoans(tx: Tx, companyId: string, period: number, runId: string) {
  const loans = await tx.employeeLoan.findMany({
    where: { companyId, status: 'DISBURSED', firstPeriod: { lte: period } },
    select: {
      id: true, employeeId: true, principal: true, interestRate: true, termMonths: true,
      repayments: {
        where: {
          companyId,
          payslip: { companyId, runId: { not: runId }, run: { companyId, status: { in: ['APPROVED', 'PAID'] } } },
        },
        select: { amount: true },
      },
    },
    orderBy: [{ disbursedAt: 'asc' }, { id: 'asc' }],
  });
  const byEmployee = new Map<string, DueLoan[]>();
  for (const loan of loans) {
    const total = totalRepayable(loan.principal, loan.interestRate);
    const balance = remaining(total, loan.repayments);
    if (balance.lte(0)) continue;
    const due = byEmployee.get(loan.employeeId) ?? [];
    due.push({ id: loan.id, balance, installment: installment(total, loan.termMonths) });
    byEmployee.set(loan.employeeId, due);
  }
  return byEmployee;
}

/** Oldest first. A short paycheck carries unpaid principal into later periods. */
export function allocate(netBeforeLoans: Amount, loans: DueLoan[] = []) {
  const repayments: Allocation[] = [];
  let netPay = netBeforeLoans;
  for (const loan of loans) {
    if (netPay.lte(0)) break;
    const amount = D.min(loan.balance, loan.installment, netPay);
    repayments.push({ loanId: loan.id, amount });
    netPay = netPay.sub(amount);
  }
  return { netPay, deduction: netBeforeLoans.sub(netPay), repayments };
}

/** A draft may predate funding, or another approved payroll may have already
 * reserved the final installment. Never silently change amounts under review. */
export async function verifyLoanReservations(tx: Tx, companyId: string, run: { id: string; year: number; month: number }) {
  const due = await dueLoans(tx, companyId, run.year * 100 + run.month, run.id);
  const slips = await tx.payslip.findMany({
    where: { companyId, runId: run.id },
    select: {
      employeeId: true, netPay: true, loanDeduction: true,
      loanRepayments: { where: { companyId }, select: { loanId: true, amount: true } },
    },
  });
  for (const slip of slips) {
    const planned = allocate(slip.netPay.add(slip.loanDeduction), due.get(slip.employeeId));
    const actual = new Map(slip.loanRepayments.map((item) => [item.loanId, item.amount]));
    if (!planned.deduction.eq(slip.loanDeduction) || planned.repayments.length !== actual.size ||
        planned.repayments.some((item) => !actual.get(item.loanId)?.eq(item.amount))) {
      throw new ConflictException('Loan deductions have changed. Reject this run and recompute it before approval.');
    }
  }
}
