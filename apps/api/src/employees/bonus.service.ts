import { Injectable } from '@nestjs/common';
import { AppContext } from '../context/app-context';
import { PrismaService } from '../infra/prisma.service';

@Injectable()
export class BonusService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly ctx: AppContext,
  ) {}

  private get db() {
    return this.prisma.tenant(this.ctx.companyId);
  }

  /** The current employee's bonus awards, newest year first. */
  async myAwards() {
    const employeeId = this.ctx.employeeIdOrNull;
    if (!employeeId) return [];
    const awards = await this.db.bonusAward.findMany({
      where: { employeeId },
      orderBy: { year: 'desc' },
      select: { id: true, year: true, amount: true, currency: true, score: true, note: true, awardedAt: true },
    });
    return awards.map((a) => ({ ...a, amount: Number(a.amount), score: a.score === null ? null : Number(a.score) }));
  }

  /** Every award in the company (HR/admin overview), newest year then biggest amount first. */
  async allAwards() {
    const awards = await this.db.bonusAward.findMany({
      orderBy: [{ year: 'desc' }, { amount: 'desc' }],
      select: {
        id: true,
        year: true,
        amount: true,
        currency: true,
        score: true,
        note: true,
        awardedAt: true,
        employee: { select: { id: true, employeeNo: true, firstName: true, lastName: true, jobTitle: true } },
      },
    });
    return awards.map((a) => ({ ...a, amount: Number(a.amount), score: a.score === null ? null : Number(a.score) }));
  }
}
