import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { randomUUID } from 'crypto';
import cookieParser from 'cookie-parser';
import type Redis from 'ioredis';
import request from 'supertest';
import type { CompanyRole } from '@peopleflow/types';
import { AppModule } from '../src/app.module';
import { config } from '../src/config';
import { hashSessionToken } from '../src/common/guards/auth.guard';
import { PrismaService } from '../src/infra/prisma.service';
import { REDIS } from '../src/infra/redis.provider';
import { loanCalendar } from '../src/payroll/loan-repayments';

describe('Employee loans through payroll', () => {
  let app: INestApplication;
  let prisma: PrismaService;
  const companyId = randomUUID();
  const outsideId = randomUUID();
  const tenant = () => prisma.tenant(companyId);
  const now = loanCalendar(new Date(), 'Africa/Lagos');
  const period = (offset: number) => {
    const date = new Date(Date.UTC(now.year, now.today.getUTCMonth() + offset, 1));
    return { year: date.getUTCFullYear(), month: date.getUTCMonth() + 1 };
  };
  const server = () => app.getHttpServer();
  const post = (cookie: string, path: string, data = {}) => request(server()).post(path).set('Cookie', cookie).send(data);
  const get = (cookie: string, path: string) => request(server()).get(path).set('Cookie', cookie);
  const requestData = { amount: '100000', termMonths: 3, consent: true };
  let employee: string;
  let approver: string;
  let maker: string;
  let outsider: string;
  let employeeId: string;
  const userIds: string[] = [];

  async function actor(role: CompanyRole, id: string, linked = false) {
    const email = `${randomUUID()}@example.test`;
    const db = prisma.tenant(id);
    const user = await prisma.user.create({
      data: { firstName: 'Loan', lastName: role, email, passwordHash: 'unused' },
    });
    userIds.push(user.id);
    const person = linked ? await db.employee.create({
      data: {
        companyId: id, employeeNo: user.id, firstName: 'Loan', lastName: role, workEmail: email,
        hireDate: new Date('2020-01-01'), jobTitle: 'Worker',
      },
    }) : null;
    if (person) {
      await db.compensation.createMany({ data: [
        { employeeId: person.id, companyId: id, payFrequency: 'ANNUAL', baseSalary: '1200000', effectiveDate: new Date('2020-01-01') },
        { employeeId: person.id, companyId: id, baseSalary: '999999', effectiveDate: new Date('2099-01-01') },
      ] });
    }
    await db.membership.create({ data: { companyId: id, role, userId: user.id, employeeId: person?.id } });
    const token = randomUUID();
    await prisma.session.create({ data: {
      userId: user.id, activeCompanyId: id, tokenHash: hashSessionToken(token), expiresAt: new Date(Date.now() + 3600000),
    } });
    return { cookie: `${config.sessionCookieName}=${token}`, id: person?.id };
  }

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleRef.createNestApplication();
    app.use(cookieParser());
    await app.init();
    prisma = app.get(PrismaService);
    for (const id of [companyId, outsideId]) {
      await prisma.company.create({ data: { id, name: 'Loan test', slug: id } });
    }
    const worker = await actor('EMPLOYEE', companyId, true);
    employee = worker.cookie;
    employeeId = worker.id!;
    maker = (await actor('PAYROLL_OFFICER', companyId)).cookie;
    approver = (await actor('COMPANY_ADMIN', companyId, true)).cookie;
    outsider = (await actor('COMPANY_ADMIN', outsideId)).cookie;
    const tax = await get(approver, '/payroll/tax-status').expect(200);
    await post(approver, '/payroll/settings/approve-tax-rules', { version: tax.body.requiredVersion }).expect(201);
  });

  afterAll(async () => {
    const redis = app.get<Redis>(REDIS);
    await tenant().payrollRun.deleteMany({});
    await tenant().employeeLoan.deleteMany({});
    await tenant().compensation.deleteMany({});
    await prisma.company.deleteMany({ where: { id: { in: [companyId, outsideId] } } });
    await tenant().employee.deleteMany({});
    await prisma.user.deleteMany({ where: { id: { in: userIds } } });
    await app.close();
    redis.disconnect();
  });

  it('uses effective monthly salary, protects identities, and counts declined requests', async () => {
    const account = await get(employee, '/loans/me').expect(200);
    expect(account.body).toMatchObject({ year: now.year, monthlySalary: '100000', available: '500000', applied: false });
    await post(maker, '/loans', requestData).expect(403);
    await get(employee, '/loans').expect(403);
    await post(employee, '/loans', { ...requestData, employeeId: 'other' }).expect(400);
    await post(employee, '/loans', { ...requestData, amount: '500000.01', termMonths: 12 }).expect(400);
    await post(employee, '/loans', { ...requestData, amount: '500000', termMonths: 4 }).expect(400);
    const max = await post(approver, '/loans', { ...requestData, amount: '500000', termMonths: 5 }).expect(201);
    const path = `/loans/${max.body.id}`;
    await post(approver, path + '/approve').expect(403);
    await post(outsider, path + '/approve').expect(404);
    await post(maker, path + '/approve').expect(403);
    const second = await actor('COMPANY_ADMIN', companyId);
    await post(second.cookie, path + '/reject', { reason: 'Declined for this year' }).expect(201);
    await post(approver, '/loans', requestData).expect(409);
    expect((await get(employee, '/loans/me')).body.loans).toEqual([]);
    expect((await get(outsider, '/loans')).body).toEqual([]);
  });

  it('requires a recorded transfer, reserves on approval and credits each paid installment once', async () => {
    const applications = await Promise.all([post(employee, '/loans', requestData), post(employee, '/loans', requestData)]);
    expect(applications.map((a) => a.status).sort()).toEqual([201, 409]);
    const id = applications.find((a) => a.status === 201)!.body.id;
    const path = `/loans/${id}`;
    const payout = { reference: 'test-transfer' };
    await post(approver, path + '/disburse', payout).expect(409);
    await post(approver, path + '/approve').expect(201);
    const create = async (offset: number) => (await post(maker, '/payroll/runs', period(offset)).expect(201)).body;
    const first = await create(1);
    const run = `/payroll/runs/${first.id}`;
    expect(first.totalLoanDeductions).toBe('0');
    await post(approver, path + '/disburse', payout).expect(201);
    await post(approver, path + '/disburse', payout).expect(409);
    expect((await create(0)).totalLoanDeductions).toBe('0');

    // A draft computed before funding cannot silently omit the new loan.
    await post(maker, run + '/submit').expect(201);
    await post(approver, run + '/approve').expect(409);
    await post(approver, run + '/reject', { note: 'Include new loan' }).expect(201);
    for (let i = 0; i < 2; i++) {
      const rebuilt = await post(maker, run + '/recompute').expect(201);
      expect(rebuilt.body.totalLoanDeductions).toBe('33333.34');
      expect(rebuilt.body.totalNet).toBe('166666.66');
    }
    const slip = await tenant().payslip.findFirstOrThrow({ where: { runId: first.id, employeeId } });
    const adjusted = await request(server()).patch(`${run}/payslips/${slip.id}`).set('Cookie', maker)
      .send({ bonus: 2000, otherDeductions: 500 }).expect(200);
    expect(adjusted.body.totalLoanDeductions).toBe('33333.34');
    expect(adjusted.body.totalOtherDeductions).toBe('500');
    expect(adjusted.body.totalNet).toBe('168166.66');
    expect(await tenant().loanRepayment.count({ where: { loanId: id } })).toBe(1);
    const mine = async () => (await get(employee, '/loans/me').expect(200)).body.loans[0];
    await post(maker, run + '/submit').expect(201);
    await post(approver, run + '/approve').expect(201);
    expect((await mine()).balance).toBe('100000');
    const csv = await get(maker, run + '/bank-schedule').expect(200);
    expect(csv.text).toContain('68166.66');
    await post(approver, run + '/mark-paid').expect(201);
    await post(approver, run + '/mark-paid').expect(400);
    expect((await mine()).balance).toBe('66666.66');
    const paidSlips = await get(employee, '/payroll/payslips/me').expect(200);
    expect(paidSlips.body[0].loanDeduction).toBe('33333.34');
    await get(employee, `/payroll/payslips/${paidSlips.body[0].id}/pdf`).expect('Content-Type', /pdf/).expect(200);

    const second = await create(2);
    const next = `/payroll/runs/${second.id}`;
    await post(maker, next + '/submit').expect(201);
    await post(approver, next + '/approve').expect(201);
    expect((await mine()).balance).toBe('66666.66');
    const third = await create(3);
    const fourth = await create(4);
    expect(third.totalLoanDeductions).toBe('33333.32');
    await post(approver, next + '/mark-paid').expect(201);
    const finals = [third, fourth].map((r) => `/payroll/runs/${r.id}`);
    for (const url of finals) await post(maker, url + '/submit').expect(201);
    const results = await Promise.all(finals.map((url) => post(approver, url + '/approve')));
    expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
    await post(approver, finals[results.findIndex((r) => r.status === 201)] + '/mark-paid').expect(201);
    const complete = await mine();
    expect(complete).toMatchObject({ status: 'REPAID', balance: '0' });
    expect(complete.repayments).toHaveLength(3);
    expect((await create(5)).totalLoanDeductions).toBe('0');
    await post(employee, '/loans', requestData).expect(409);
  });

  it('allows a new calendar year while counting unpaid principal and rechecking salary at payout', async () => {
    const worker = await actor('EMPLOYEE', companyId, true);
    const previous = new Date(Date.UTC(now.year - 1, 11, 1));
    await tenant().employeeLoan.create({
      data: {
        companyId, employeeId: worker.id!, applicantId: 'prior-applicant',
        applicationYear: now.year - 1, appliedAt: previous, monthlySalary: '100000',
        principal: '120000', termMonths: 12, status: 'DISBURSED', disbursedAt: previous,
        firstPeriod: now.year * 100 + 1, disbursedById: 'prior-approver', paymentReference: 'prior-transfer',
      },
    });
    const info = await get(worker.cookie, '/loans/me').expect(200);
    expect(info.body).toMatchObject({ applied: false, available: '380000' });
    const application = { ...requestData, termMonths: 12 };
    await post(worker.cookie, '/loans', { ...application, amount: '380000.01' }).expect(400);
    const current = await post(worker.cookie, '/loans', { ...application, amount: '380000' }).expect(201);
    const path = `/loans/${current.body.id}`;
    await post(approver, path + '/approve').expect(201);
    await tenant().compensation.create({
      data: { companyId, employeeId: worker.id!, effectiveDate: now.today, baseSalary: '80000' },
    });
    await post(approver, path + '/disburse', { reference: 'test-transfer-2' }).expect(409);
    await post(approver, path + '/reject', { reason: 'Salary changed before payout' }).expect(201);
    await post(approver, path + '/disburse', { reference: 'test-transfer-2' }).expect(409);
    const after = await get(worker.cookie, '/loans/me').expect(200);
    expect(after.body).toMatchObject({ applied: true, available: '280000' });
  });
});
