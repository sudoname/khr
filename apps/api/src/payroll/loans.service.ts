import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { Prisma } from '@peopleflow/database';
import type { ContractSignInput, LoanApplicationInput } from '@peopleflow/types';
import { AppContext } from '../context/app-context';
import { renderContractPdf } from '../contracts/contract-pdf';
import { nairaWords } from '../contracts/naira-words';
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

const gpsDisplay = (lat: Prisma.Decimal | null, lng: Prisma.Decimal | null, accuracy: Prisma.Decimal | null) =>
  lat != null && lng != null
    ? `${Number(lat).toFixed(6)}, ${Number(lng).toFixed(6)}${accuracy != null ? ` (\u00b1${Math.round(Number(accuracy))}m)` : ''}`
    : null;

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
    signedAt: loan.signedAt, signedName: loan.signedName,
    employerSignedAt: loan.employerSignedAt, employerSignedName: loan.employerSignedName,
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
    // One loan at a time: anything pending, approved or not fully repaid blocks the next one.
    let active = false;
    for (const loan of loans) {
      if (loan.id === excludeId || loan.status === 'REJECTED') continue;
      const balance = remaining(totalRepayable(loan.principal, loan.interestRate), loan.repayments);
      available = available.sub(balance);
      if (loan.status !== 'DISBURSED' || balance.gt(0)) active = true;
    }
    return {
      calendar, salary, available: Prisma.Decimal.max(available, 0), loans, active,
      applied: loans.some((loan) => loan.applicationYear === calendar.year),
    };
  }

  async mine() {
    const employeeId = this.employeeId;
    return loanTransaction(this.prisma, this.ctx.companyId, async (tx) => {
      const info = await this.eligibility(tx, employeeId, new Date());
      return {
        year: info.calendar.year, applied: info.applied, active: info.active,
        monthlySalary: info.salary, available: info.available, loans: info.loans.map(summary),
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
      if (info.active) throw new ConflictException('You already have an active loan. It must be fully repaid before you can apply again.');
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
        if (info.active) {
          throw new ConflictException('The employee already has another active loan. It must be fully repaid first.');
        }
        if (decision.action === 'disburse' && (!loan.signedAt || !loan.employerSignedAt)) {
          throw new ConflictException(!loan.signedAt
            ? 'The employee has not signed the loan agreement yet.'
            : 'No one has signed the loan agreement for the company yet.');
        }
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

  /**
   * On-screen signing of the loan agreement by the borrower themself — not HR.
   * Date, IP and the tamper-evidence hash are derived server-side; GPS comes
   * from the browser when the worker grants it. Required before disbursement.
   */
  async sign(id: string, input: ContractSignInput) {
    const employeeId = this.employeeId;
    const companyId = this.ctx.companyId;
    const loan = await this.prisma.tenant(companyId).employeeLoan.findFirst({
      where: { id },
      include: { employee: { select: { firstName: true, lastName: true } } },
    });
    if (!loan) throw new NotFoundException('Loan application not found.');
    if (loan.employeeId !== employeeId) {
      throw new ForbiddenException('Only the borrower can sign the loan agreement.');
    }
    // DISBURSED is allowed too: loans paid out before on-screen signing shipped
    // can still collect the missing signatures while the agreement is in force.
    if (loan.status !== 'APPROVED' && loan.status !== 'DISBURSED') {
      throw new ConflictException('The agreement can be signed once the loan is approved.');
    }
    if (loan.signedAt) throw new ConflictException('This agreement has already been signed.');

    const signedAt = new Date();
    const signatureIp = this.ctx.ip ?? null;
    const signedName = `${loan.employee.firstName} ${loan.employee.lastName}`;
    // Covers the agreed terms AND the evidence trail: any later change to
    // either no longer matches the stored hash.
    const signatureHash = createHash('sha256')
      .update(JSON.stringify({
        loanId: loan.id, employeeId: loan.employeeId,
        principal: loan.principal.toFixed(2), interestRate: loan.interestRate.toFixed(2),
        termMonths: loan.termMonths,
        totalRepayable: totalRepayable(loan.principal, loan.interestRate).toFixed(2),
        signedName, signedAt: signedAt.toISOString(), signatureIp,
        latitude: input.latitude ?? null, longitude: input.longitude ?? null,
        signatureImage: input.signatureImage,
      }))
      .digest('hex');

    const signed = await this.prisma.tenant(companyId).employeeLoan.update({
      where: { id, companyId, status: { in: ['APPROVED', 'DISBURSED'] }, signedAt: null },
      data: {
        signedAt, signedName, signatureImage: input.signatureImage, signatureHash, signatureIp,
        signatureLat: input.latitude ?? null, signatureLng: input.longitude ?? null,
        signatureAccuracy: input.accuracy ?? null,
      },
      select: { id: true, status: true, signedAt: true },
    });
    await this.audit.log('loan.signed', {
      entity: 'EmployeeLoan', entityId: id,
      meta: {
        signatureHash, ip: signatureIp,
        latitude: input.latitude ?? null, longitude: input.longitude ?? null, accuracy: input.accuracy ?? null,
      },
    });
    return signed;
  }

  /**
   * On-screen countersignature for the company by a loan approver — either
   * party may sign first, but payout needs both. Same evidence trail as the
   * borrower's signature; the signer cannot be the borrower or applicant.
   */
  async employerSign(id: string, input: ContractSignInput) {
    const { companyId, userId } = this.ctx;
    const loan = await this.prisma.tenant(companyId).employeeLoan.findFirst({ where: { id } });
    if (!loan) throw new NotFoundException('Loan application not found.');
    if (loan.employeeId === this.ctx.employeeIdOrNull || loan.applicantId === userId) {
      throw new ForbiddenException('Another administrator must sign your own loan for the company.');
    }
    // DISBURSED is allowed too — see sign() above.
    if (loan.status !== 'APPROVED' && loan.status !== 'DISBURSED') {
      throw new ConflictException('The agreement can be signed once the loan is approved.');
    }
    if (loan.employerSignedAt) throw new ConflictException('The company has already signed this agreement.');

    const signer = await this.prisma.user.findUniqueOrThrow({
      where: { id: userId }, select: { firstName: true, lastName: true },
    });
    const employerSignedAt = new Date();
    const employerSignatureIp = this.ctx.ip ?? null;
    const employerSignedName = `${signer.firstName} ${signer.lastName}`;
    const employerSignatureHash = createHash('sha256')
      .update(JSON.stringify({
        loanId: loan.id, employeeId: loan.employeeId, signedById: userId,
        principal: loan.principal.toFixed(2), interestRate: loan.interestRate.toFixed(2),
        termMonths: loan.termMonths,
        totalRepayable: totalRepayable(loan.principal, loan.interestRate).toFixed(2),
        signedName: employerSignedName, signedAt: employerSignedAt.toISOString(),
        signatureIp: employerSignatureIp,
        latitude: input.latitude ?? null, longitude: input.longitude ?? null,
        signatureImage: input.signatureImage,
      }))
      .digest('hex');

    const signed = await this.prisma.tenant(companyId).employeeLoan.update({
      where: { id, companyId, status: { in: ['APPROVED', 'DISBURSED'] }, employerSignedAt: null },
      data: {
        employerSignedAt, employerSignedById: userId, employerSignedName,
        employerSignatureImage: input.signatureImage, employerSignatureHash, employerSignatureIp,
        employerSignatureLat: input.latitude ?? null, employerSignatureLng: input.longitude ?? null,
        employerSignatureAccuracy: input.accuracy ?? null,
      },
      select: { id: true, status: true, employerSignedAt: true },
    });
    await this.audit.log('loan.employer_signed', {
      entity: 'EmployeeLoan', entityId: id,
      meta: {
        signatureHash: employerSignatureHash, ip: employerSignatureIp,
        latitude: input.latitude ?? null, longitude: input.longitude ?? null, accuracy: input.accuracy ?? null,
      },
    });
    return signed;
  }

  /** The agreement PDF: fixed terms after approval, plus the signature record once signed. */
  async agreementPdf(id: string) {
    const companyId = this.ctx.companyId;
    const loan = await this.prisma.tenant(companyId).employeeLoan.findFirst({
      where: { id },
      include: { employee: { include: { location: true } } },
    });
    if (!loan) throw new NotFoundException('Loan application not found.');
    if (!this.ctx.can('payroll.manage') && loan.employeeId !== this.ctx.employeeIdOrNull) {
      throw new ForbiddenException('You can only view your own loan agreement.');
    }
    if (loan.status === 'PENDING' || loan.status === 'REJECTED') {
      throw new ConflictException('The agreement is generated once the loan is approved.');
    }

    const [company, fallbackLocation] = await Promise.all([
      this.prisma.company.findUniqueOrThrow({
        where: { id: companyId },
        select: { name: true, rcNumber: true },
      }),
      loan.employee.location
        ? Promise.resolve(null)
        : this.prisma.tenant(companyId).location.findFirst({ orderBy: { createdAt: 'asc' } }),
    ]);
    const loc = loan.employee.location ?? fallbackLocation;
    const joinAddress = (parts: Array<string | null | undefined>) => parts.filter(Boolean).join(', ') || null;
    const longDate = (d: Date) =>
      d.toLocaleDateString('en-NG', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });
    const naira = (d: Prisma.Decimal) =>
      `\u20a6${Number(d).toLocaleString('en-NG', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

    const employeeName = `${loan.employee.firstName} ${loan.employee.lastName}`;
    const total = totalRepayable(loan.principal, loan.interestRate);
    const monthly = installment(total, loan.termMonths);
    const rate = `${Number(loan.interestRate)}%`;
    const months = `${loan.termMonths} ${loan.termMonths === 1 ? 'month' : 'months'}`;

    const buffer = await renderContractPdf({
      companyName: company.name,
      rcNumber: company.rcNumber,
      companyAddress: joinAddress([loc?.addressLine1, loc?.city, loc?.state]),
      title: 'Employee Loan Agreement',
      roleTitle: `${employeeName} · ${loan.employee.employeeNo}`,
      employeeName,
      employeeNo: loan.employee.employeeNo,
      employeeAddress: null,
      startDate: '',
      particulars: [
        { label: 'Lender', value: company.name },
        { label: 'RC Number', value: company.rcNumber },
        { label: 'Registered Address', value: joinAddress([loc?.addressLine1, loc?.city, loc?.state]) },
        { label: 'Borrower', value: employeeName },
        { label: 'Employee No', value: loan.employee.employeeNo },
        {
          label: 'Borrower Address',
          value: joinAddress([
            loan.employee.addressLine1, loan.employee.city, loan.employee.state, loan.employee.country,
          ]),
        },
        { label: 'Principal', value: `${naira(loan.principal)} (${nairaWords(loan.principal.toFixed(2))})` },
        { label: 'Interest', value: `${rate} flat over the whole term` },
        { label: 'Total Repayable', value: naira(total) },
        { label: 'Monthly Deduction', value: `${naira(monthly)} × ${months}` },
        { label: 'Agreement Date', value: longDate(loan.reviewedAt ?? loan.appliedAt) },
      ],
      clauses: [
        {
          heading: 'Loan',
          body: `The Company agrees to grant the Employee a staff loan of ${nairaWords(loan.principal.toFixed(2))} (${naira(loan.principal)}), repayable through salary deductions on the terms set out in this agreement.`,
        },
        {
          heading: 'Interest',
          body: `Flat, non-compounding interest of ${rate} applies once over the whole term, giving a total repayable amount of ${naira(total)}. No further interest or charges accrue.`,
        },
        {
          heading: 'Repayment by Salary Deduction',
          body: `The loan is repaid over ${months} in consecutive monthly deductions of ${naira(monthly)} from the Employee's net salary, commencing with the first payroll following disbursement. Each deduction is limited to the remaining balance and the available net pay for that month; any shortfall carries forward and may extend the term. The final deduction is capped at the remaining balance.`,
        },
        {
          heading: 'Authorisation',
          body: 'The Employee irrevocably authorises the Company to deduct the amounts described above from their salary until the loan is fully repaid.',
        },
        {
          heading: 'Early Repayment',
          body: 'The Employee may repay the outstanding balance in part or in full at any time without penalty. Deductions stop once the balance reaches zero.',
        },
        {
          heading: 'End of Employment',
          body: 'If the Employee\u2019s employment ends for any reason before full repayment, the outstanding balance becomes immediately due. The Company may set it off against final salary and any other entitlements, and any remainder is payable by the Employee within thirty (30) days.',
        },
        {
          heading: 'One Loan at a Time',
          body: 'Only one staff loan may be active at any time, and no more than one application may be made per calendar year. A further loan requires this loan to be fully repaid.',
        },
        {
          heading: 'Governing Law',
          body: 'This agreement is governed by the laws of the Federal Republic of Nigeria.',
        },
      ],
      signature:
        loan.signedAt && loan.signatureImage && loan.signatureHash
          ? {
              image: loan.signatureImage,
              signedName: loan.signedName ?? employeeName,
              signedAtDisplay: `${longDate(loan.signedAt)}, ${loan.signedAt.toISOString().slice(11, 16)} UTC`,
              hash: loan.signatureHash,
              ip: loan.signatureIp,
              gps: gpsDisplay(loan.signatureLat, loan.signatureLng, loan.signatureAccuracy),
            }
          : undefined,
      employerSignature:
        loan.employerSignedAt && loan.employerSignatureImage && loan.employerSignatureHash
          ? {
              image: loan.employerSignatureImage,
              signedName: loan.employerSignedName ?? company.name,
              signedAtDisplay: `${longDate(loan.employerSignedAt)}, ${loan.employerSignedAt.toISOString().slice(11, 16)} UTC`,
              hash: loan.employerSignatureHash,
              ip: loan.employerSignatureIp,
              gps: gpsDisplay(loan.employerSignatureLat, loan.employerSignatureLng, loan.employerSignatureAccuracy),
            }
          : undefined,
    });
    await this.audit.log('loan.agreement_downloaded', { entity: 'EmployeeLoan', entityId: id });
    return { buffer, filename: `loan-agreement-${loan.employee.employeeNo}.pdf` };
  }
}
