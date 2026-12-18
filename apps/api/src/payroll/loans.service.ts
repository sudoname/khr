import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@peopleflow/database';
import type { LoanApplicationInput } from '@peopleflow/types';
import { AppContext } from '../context/app-context';
import { AuditService } from '../infra/audit.service';
import { PrismaService } from '../infra/prisma.service';
import { addPeriods, installment, loanCalendar, loanTransaction, remaining, totalRepayable } from './loan-repayments';
import { toMonthlyGross } from './nigeria-tax';

const history = {
  employee: { select: { firstName: true, lastName: true, employeeNo: true } },
  repayments: {
    where: { payslip: { run: { status: 'PAID' } } },
    select: { amount: true, payslip: { select: { run: { select: { year: true, month: true } } } } },
  },
} satisfies Prisma.EmployeeLoanInclude;
type Loan = Prisma.EmployeeLoanGetPayload<{ include: typeof history }>;

function summary(loan: Loan) {
  const total = totalRepayable(loan.principal, loan.interestRate);
  const balance = loan.status === 'DISBURSED' ? remaining(total, loan.repayments) : null;
  return {
    id: loan.id, employee: loan.employee, employeeId: loan.employeeId,
    applicationYear: loan.applicationYear, appliedAt: loan.appliedAt,
    principal: loan.principal, termMonths: loan.termMonths,
    interestRate: loan.interestRate, totalRepayable: total,
    installment: installment(total, loan.termMonths),
    status: balance?.lte(0) ? 'REPAID' : loan.status,
    balance, rejectionReason: loan.rejectionReason, firstPeriod: loan.firstPeriod,
    // Expected final deduction, assuming full installments every month.
    lastPeriod: loan.firstPeriod === null ? null : addPeriods(loan.firstPeriod, loan.termMonths - 1),
    disbursedAt: loan.disbursedAt, paymentReference: loan.paymentReference,
    repayments: loan.repayments.map((r) => ({ amount: r.amount, ...r.payslip.run }))
      .sort((a, b) => b.year - a.year || b.month - a.month),
  };
}

@Injectable()
export class LoansService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly ctx: AppContext,
    private readonly audit: AuditService,
  ) {}

  private get employeeId() {
    const id = this.ctx.employeeIdOrNull;
    if (!id) throw new ForbiddenException('A linked employee profile is required to apply.');
    return id;
  }

  private async eligibility(tx: Prisma.TransactionClient, employeeId: string, now: Date, excludeId?: string) {
    const companyId = this.ctx.companyId;
    const company = await tx.company.findUniqueOrThrow({ where: { id: companyId }, select: { timezone: true } });
    const calendar = loanCalendar(now, company.timezone || 'Africa/Lagos');
    const employee = await tx.employee.findFirst({
      where: { companyId, id: employeeId, deletedAt: null, status: { in: ['ACTIVE', 'ON_LEAVE'] },
        hireDate: { lte: calendar.today } },
      select: {
        compensations: {
          where: { companyId, effectiveDate: { lte: calendar.today } },
          orderBy: [{ effectiveDate: 'desc' }, { createdAt: 'desc' }, { id: 'desc' }],
          take: 1,
          select: { baseSalary: true, payFrequency: true, currency: true },
        },
      },
    });
    const comp = employee?.compensations[0];
    const salary = comp?.currency.toUpperCase() === 'NGN'
      ? toMonthlyGross(comp.baseSalary, comp.payFrequency).toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP)
      : new Prisma.Decimal(0);
    const loans = await tx.employeeLoan.findMany({
      where: { companyId, employeeId },
      orderBy: { appliedAt: 'desc' },
      include: history,
    });
    // An earlier year's unpaid balance still counts towards the five-month limit.
    let available = salary.mul(5);
    for (const loan of loans) {
      if (loan.id !== excludeId && loan.status !== 'REJECTED') {
        available = available.sub(remaining(totalRepayable(loan.principal, loan.interestRate), loan.repayments));
      }
    }
    return {
      calendar, salary, available: Prisma.Decimal.max(available, 0), loans,
      applied: loans.some((loan) => loan.applicationYear === calendar.year),
    };
  }

  async mine() {
    const employeeId = this.employeeId;
    return loanTransaction(this.prisma, this.ctx.companyId, async (tx) => {
      const info = await this.eligibility(tx, employeeId, new Date());
      return {
        year: info.calendar.year, applied: info.applied, monthlySalary: info.salary,
        available: info.available, loans: info.loans.map(summary),
      };
    });
  }

  async list() {
    const loans = await this.prisma.tenant(this.ctx.companyId).employeeLoan.findMany({
      include: history, orderBy: { appliedAt: 'desc' },
    });
    return loans.map((loan) => ({
      ...summary(loan), monthlySalary: loan.monthlySalary,
      isOwn: loan.applicantId === this.ctx.userId || loan.employeeId === this.ctx.employeeIdOrNull,
    }));
  }

  async apply(input: LoanApplicationInput) {
    const employeeId = this.employeeId;
    const companyId = this.ctx.companyId;
    const principal = new Prisma.Decimal(input.amount);
    const loan = await loanTransaction(this.prisma, companyId, async (tx) => {
      const now = new Date();
      const info = await this.eligibility(tx, employeeId, now);
      if (info.applied) throw new ConflictException('You have already applied for a loan this calendar year.');
      if (principal.gt(info.available)) {
        throw new BadRequestException('Amount exceeds the available limit of five monthly salaries less existing commitments.');
      }
      if (installment(principal, input.termMonths).gt(info.salary)) {
        throw new BadRequestException('Choose a longer term so the installment fits your monthly salary.');
      }
      return tx.employeeLoan.create({
        data: {
          companyId, employeeId, applicantId: this.ctx.userId, appliedAt: now,
          applicationYear: info.calendar.year, monthlySalary: info.salary,
          principal, termMonths: input.termMonths,
        },
        select: { id: true, status: true },
      });
    });
    await this.audit.log('loan.applied', { entity: 'EmployeeLoan', entityId: loan.id, meta: { consent: input.consent } });
    return loan;
  }

  async decide(id: string, decision: { action: 'approve'; interestRate: string } |
    { action: 'reject'; reason: string } | { action: 'disburse'; reference: string }) {
    const { companyId, userId } = this.ctx;
    const updated = await loanTransaction(this.prisma, companyId, async (tx) => {
      const loan = await tx.employeeLoan.findFirst({ where: { id, companyId } });
      if (!loan) throw new NotFoundException('Loan application not found.');
      if (loan.employeeId === this.ctx.employeeIdOrNull || loan.applicantId === userId) {
        throw new ForbiddenException('Another administrator must handle your loan.');
      }
      // An approved request can still be declined if circumstances change before payout.
      const canReview = loan.status === 'PENDING' && decision.action !== 'disburse';
      const canSettle = loan.status === 'APPROVED' && decision.action !== 'approve';
      if (!canReview && !canSettle) {
        throw new ConflictException('This application has already changed. Refresh the list.');
      }
      const now = new Date();
      let data: Prisma.EmployeeLoanUpdateInput;
      if (decision.action === 'reject') {
        data = { status: 'REJECTED', reviewedById: userId, reviewedAt: now, rejectionReason: decision.reason };
      } else {
        const info = await this.eligibility(tx, loan.employeeId, now, loan.id);
        // Terms are fixed at approval: flat interest (default 0%) over the term.
        const rate = decision.action === 'approve' ? new Prisma.Decimal(decision.interestRate) : loan.interestRate;
        const monthly = installment(totalRepayable(loan.principal, rate), loan.termMonths);
        if (loan.principal.gt(info.available) || monthly.gt(info.salary)) {
          throw new ConflictException('The employee’s current salary or outstanding balance no longer supports this loan.');
        }
        data = decision.action === 'approve'
          ? { status: 'APPROVED', reviewedById: userId, reviewedAt: now, interestRate: rate }
          : {
              status: 'DISBURSED', disbursedById: userId, disbursedAt: now,
              paymentReference: decision.reference, firstPeriod: info.calendar.firstPeriod,
            };
      }
      return tx.employeeLoan.update({
        where: { id, companyId, status: loan.status }, data,
        select: { id: true, status: true, firstPeriod: true, interestRate: true },
      });
    });
    await this.audit.log(`loan.${updated.status.toLowerCase()}`, {
      entity: 'EmployeeLoan', entityId: id,
      meta: decision.action === 'approve' ? { interestRate: decision.interestRate } : {},
    });
    return updated;
  }
}
