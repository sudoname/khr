import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { randomBytes, createHash } from 'crypto';
import { canManageRole } from '@peopleflow/types';
import type { BillingPlanValue, CompanyRole, CompanySector, InviteMemberInput } from '@peopleflow/types';
import { sniffImageMime } from '../common/image-sniff';
import { config } from '../config';
import { AppContext } from '../context/app-context';
import { AuditService } from '../infra/audit.service';
import { renderEmail } from '../infra/email-template';
import { PrismaService } from '../infra/prisma.service';
import { QueueService } from '../infra/queue.service';

const sha256 = (v: string) => createHash('sha256').update(v).digest('hex');

@Injectable()
export class CompaniesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly queue: QueueService,
    private readonly audit: AuditService,
    private readonly ctx: AppContext,
  ) {}

  async current() {
    const company = await this.prisma.company.findUnique({ where: { id: this.ctx.companyId } });
    if (!company || company.deletedAt) throw new NotFoundException('Company not found');
    return company;
  }

  async update(data: {
    name?: string;
    country?: string;
    timezone?: string;
    currency?: string;
    sector?: CompanySector;
    rcNumber?: string;
    termsOfEmployment?: string;
  }) {
    const { termsOfEmployment, rcNumber, ...rest } = data;
    const company = await this.prisma.company.update({
      where: { id: this.ctx.companyId },
      data: {
        ...rest,
        ...(rcNumber !== undefined ? { rcNumber: rcNumber || null } : {}),
        ...(termsOfEmployment !== undefined ? { termsOfEmployment: termsOfEmployment || null } : {}),
      },
    });
    // Terms text can be long — audit the touched fields, not the payload.
    await this.audit.log('company.updated', { entity: 'Company', entityId: company.id, meta: { fields: Object.keys(data) } });
    return company;
  }

  // ───────────────────────── logo ─────────────────────────

  async uploadLogo(file: Express.Multer.File) {
    const companyId = this.ctx.companyId;
    // Content-based validation; the client-supplied mimetype is ignored.
    const mime = sniffImageMime(file.buffer);
    if (!mime) throw new BadRequestException('Company logo must be a JPEG, PNG or WebP image');

    await this.prisma.tenant(companyId).companyLogo.upsert({
      where: { companyId },
      create: { companyId, mime, data: file.buffer },
      update: { mime, data: file.buffer },
    });
    const logoUrl = `/api/company/logo?v=${Date.now()}`;
    await this.prisma.company.update({ where: { id: companyId }, data: { logoUrl } });
    await this.audit.log('company.logo_updated', { entity: 'Company', entityId: companyId });
    return { logoUrl };
  }

  async removeLogo() {
    const companyId = this.ctx.companyId;
    await this.prisma.tenant(companyId).companyLogo.deleteMany({ where: { companyId } });
    await this.prisma.company.update({ where: { id: companyId }, data: { logoUrl: null } });
    await this.audit.log('company.logo_removed', { entity: 'Company', entityId: companyId });
    return { logoUrl: null };
  }

  async getLogo() {
    const logo = await this.prisma
      .tenant(this.ctx.companyId)
      .companyLogo.findUnique({ where: { companyId: this.ctx.companyId } });
    if (!logo) throw new NotFoundException('No company logo');
    return logo;
  }

  // ───────────────────────── members ─────────────────────────

  async listMembers() {
    const members = await this.prisma.tenant(this.ctx.companyId).membership.findMany({
      where: { companyId: this.ctx.companyId },
      include: {
        user: { select: { id: true, email: true, firstName: true, lastName: true, emailVerifiedAt: true, mfaEnabled: true } },
        employee: {
          select: {
            id: true,
            employeeNo: true,
            jobTitle: true,
            contracts: {
              select: { signedAt: true },
              orderBy: { createdAt: 'desc' as const },
              take: 1,
            },
          },
        },
      },
      orderBy: { createdAt: 'asc' },
    });
    return members.map((m) => ({
      id: m.id,
      role: m.role,
      user: m.user,
      employee: m.employee
        ? {
            id: m.employee.id,
            employeeNo: m.employee.employeeNo,
            jobTitle: m.employee.jobTitle,
            // 'SIGNED' | 'UNSIGNED' | 'NONE' — whether their latest employment contract was signed on-screen
            contractStatus: m.employee.contracts[0]
              ? m.employee.contracts[0].signedAt
                ? 'SIGNED'
                : 'UNSIGNED'
              : 'NONE',
          }
        : null,
      createdAt: m.createdAt,
    }));
  }

  /**
   * Rank guard for members.manage: an actor may only grant, change or remove
   * roles strictly below their own rank. COMPANY_ADMIN may also act on other
   * COMPANY_ADMINs (still subject to the last-admin guard). Prevents e.g.
   * HR_ADMIN promoting anyone to COMPANY_ADMIN.
   */
  private assertCanManageRole(targetRole: CompanyRole) {
    if (!canManageRole(this.ctx.role, targetRole)) {
      throw new ForbiddenException({
        message: `Your role cannot manage members with the ${targetRole} role`,
        code: 'ROLE_RANK_FORBIDDEN',
      });
    }
  }

  async invite(input: InviteMemberInput) {
    const companyId = this.ctx.companyId;
    this.assertCanManageRole(input.role);

    // Employees may optionally be linked at invite time; the link is validated
    // against the active tenant to prevent cross-company linking.
    let employeeId: string | null = null;
    if (input.employeeId) {
      const employee = await this.prisma.tenant(companyId).employee.findFirst({ where: { id: input.employeeId } });
      if (!employee) throw new BadRequestException('Employee not found in this company');
      if (employee.userId) throw new BadRequestException('Employee is already linked to a user');
      employeeId = employee.id;
    }

    let user = await this.prisma.user.findUnique({ where: { email: input.email } });
    const isNewUser = !user;
    if (!user) {
      // Placeholder credential; the invite token flow sets the real password.
      user = await this.prisma.user.create({
        data: {
          email: input.email,
          firstName: input.firstName,
          lastName: input.lastName,
          passwordHash: sha256(randomBytes(32).toString('hex')), // unusable: not an argon2 hash
        },
      });
    }

    const existing = await this.prisma.tenant(companyId).membership.findUnique({
      where: { userId_companyId: { userId: user.id, companyId } },
    });
    if (existing) throw new BadRequestException('This user is already a member of the company');

    await this.prisma.$transaction(async (tx) => {
      // Fail-closed RLS: multi-statement transaction needs the tenant GUC.
      await tx.$executeRaw`SELECT set_config('app.company_id', ${companyId}, TRUE)`;
      await tx.membership.create({
        data: { userId: user!.id, companyId, role: input.role, employeeId },
      });
      if (employeeId) {
        await tx.employee.update({ where: { id: employeeId }, data: { userId: user!.id } });
      }
    });

    const company = await this.prisma.company.findUniqueOrThrow({
      where: { id: companyId },
      select: { name: true },
    });
    if (isNewUser) {
      const token = randomBytes(32).toString('base64url');
      await this.prisma.securityToken.create({
        data: {
          userId: user.id,
          type: 'INVITE',
          tokenHash: sha256(token),
          meta: { companyId },
          expiresAt: new Date(Date.now() + 72 * 3600 * 1000),
        },
      });
      const inviteUrl = `${config.webBaseUrl}/accept-invite?token=${token}`;
      await this.queue.sendEmail({
        to: user.email,
        subject: 'You have been invited to PeopleFlow HR',
        text: `You have been invited to join "${company.name}" on PeopleFlow HR as ${input.role}.\n\nActivate your account: ${inviteUrl}\n\nThe link expires in 72 hours.`,
        html: renderEmail({
          heading: `Join ${company.name}`,
          bodyLines: [
            `You have been invited to join "${company.name}" on PeopleFlow HR as ${input.role}.`,
            'Set your password to activate your account.',
          ],
          button: { label: 'Activate account', url: inviteUrl },
          footerNote: 'The link expires in 72 hours.',
        }),
        companyId,
      });
    } else {
      const signInUrl = `${config.webBaseUrl}/login`;
      await this.queue.sendEmail({
        to: user.email,
        subject: 'You have been added to a PeopleFlow HR workspace',
        text: `You now have access to "${company.name}" on PeopleFlow HR as ${input.role}. Sign in and use the company switcher to access it.`,
        html: renderEmail({
          heading: `You now have access to ${company.name}`,
          bodyLines: [
            `You have been added to "${company.name}" on PeopleFlow HR as ${input.role}.`,
            'Sign in and use the company switcher to open the workspace.',
          ],
          button: { label: 'Open workspace', url: signInUrl },
        }),
        companyId,
      });
    }

    await this.audit.log('member.invited', { entity: 'User', entityId: user.id, meta: { role: input.role, email: input.email } });
    return { message: 'Invitation sent' };
  }

  /**
   * Re-sends the activation email for a member who has not yet verified their
   * account. Previous invite tokens are invalidated so only the newest link
   * works.
   */
  async resendInvite(membershipId: string) {
    const companyId = this.ctx.companyId;
    const membership = await this.prisma.tenant(companyId).membership.findFirst({
      where: { id: membershipId, companyId },
      include: { user: { select: { id: true, email: true, emailVerifiedAt: true } } },
    });
    if (!membership) throw new NotFoundException('Member not found');
    this.assertCanManageRole(membership.role);
    if (membership.user.emailVerifiedAt) {
      throw new BadRequestException('This member has already activated their account');
    }

    // Invalidate any outstanding invite links before issuing a new one.
    await this.prisma.securityToken.updateMany({
      where: { userId: membership.user.id, type: 'INVITE', usedAt: null },
      data: { usedAt: new Date() },
    });

    const token = randomBytes(32).toString('base64url');
    await this.prisma.securityToken.create({
      data: {
        userId: membership.user.id,
        type: 'INVITE',
        tokenHash: sha256(token),
        meta: { companyId },
        expiresAt: new Date(Date.now() + 72 * 3600 * 1000),
      },
    });

    const company = await this.prisma.company.findUniqueOrThrow({
      where: { id: companyId },
      select: { name: true },
    });
    const inviteUrl = `${config.webBaseUrl}/accept-invite?token=${token}`;
    await this.queue.sendEmail({
      to: membership.user.email,
      subject: 'You have been invited to PeopleFlow HR',
      text: `You have been invited to join "${company.name}" on PeopleFlow HR as ${membership.role}.\n\nActivate your account: ${inviteUrl}\n\nThe link expires in 72 hours.`,
      html: renderEmail({
        heading: `Join ${company.name}`,
        bodyLines: [
          `You have been invited to join "${company.name}" on PeopleFlow HR as ${membership.role}.`,
          'Set your password to activate your account.',
        ],
        button: { label: 'Activate account', url: inviteUrl },
        footerNote: 'The link expires in 72 hours.',
      }),
      companyId,
    });

    await this.audit.log('member.invite_resent', {
      entity: 'Membership',
      entityId: membership.id,
      meta: { userId: membership.user.id, email: membership.user.email },
    });
    return { message: 'Invitation re-sent' };
  }

  /**
   * Links a member's login to an employee record (or unlinks with null) so
   * self-service features — profile, contract signing, leave, attendance —
   * know which employee the login belongs to. Keeps `membership.employeeId`
   * and `employee.userId` in sync, mirroring the invite-time linking.
   */
  async linkEmployee(membershipId: string, employeeId: string | null) {
    const companyId = this.ctx.companyId;
    const db = this.prisma.tenant(companyId);
    const membership = await db.membership.findFirst({ where: { id: membershipId, companyId } });
    if (!membership) throw new NotFoundException('Member not found');
    this.assertCanManageRole(membership.role);

    if (employeeId) {
      const employee = await db.employee.findFirst({ where: { id: employeeId, deletedAt: null } });
      if (!employee) throw new BadRequestException('Employee not found in this company');
      if (employee.userId && employee.userId !== membership.userId) {
        throw new BadRequestException('Employee is already linked to another user');
      }
      const taken = await db.membership.findFirst({
        where: { companyId, employeeId, NOT: { id: membership.id } },
      });
      if (taken) throw new BadRequestException('Employee is already linked to another member');
    }

    await this.prisma.$transaction(async (tx) => {
      // Fail-closed RLS: multi-statement transaction needs the tenant GUC.
      await tx.$executeRaw`SELECT set_config('app.company_id', ${companyId}, TRUE)`;
      if (membership.employeeId && membership.employeeId !== employeeId) {
        await tx.employee.updateMany({ where: { id: membership.employeeId, companyId }, data: { userId: null } });
      }
      await tx.membership.update({ where: { id: membership.id }, data: { employeeId } });
      if (employeeId) {
        await tx.employee.updateMany({ where: { id: employeeId, companyId }, data: { userId: membership.userId } });
      }
    });

    await this.audit.log(employeeId ? 'member.employee_linked' : 'member.employee_unlinked', {
      entity: 'Membership',
      entityId: membership.id,
      meta: { userId: membership.userId, employeeId: employeeId ?? membership.employeeId },
    });
    return { message: employeeId ? 'Employee linked' : 'Employee unlinked' };
  }

  async updateRole(membershipId: string, role: CompanyRole) {
    const companyId = this.ctx.companyId;
    const db = this.prisma.tenant(companyId);
    const membership = await db.membership.findFirst({ where: { id: membershipId, companyId } });
    if (!membership) throw new NotFoundException('Member not found');
    if (membership.userId === this.ctx.userId) {
      throw new ForbiddenException('You cannot change your own role');
    }
    // Both the member's current role and the granted role must be manageable.
    this.assertCanManageRole(membership.role);
    this.assertCanManageRole(role);
    if (membership.role === 'COMPANY_ADMIN' && role !== 'COMPANY_ADMIN') {
      const admins = await db.membership.count({ where: { companyId, role: 'COMPANY_ADMIN' } });
      if (admins <= 1) throw new BadRequestException('A company must keep at least one administrator');
    }
    const updated = await db.membership.update({ where: { id: membership.id }, data: { role } });
    await this.audit.log('member.role_changed', {
      entity: 'Membership',
      entityId: membership.id,
      meta: { from: membership.role, to: role },
    });
    return updated;
  }

  async removeMember(membershipId: string) {
    const companyId = this.ctx.companyId;
    const db = this.prisma.tenant(companyId);
    const membership = await db.membership.findFirst({ where: { id: membershipId, companyId } });
    if (!membership) throw new NotFoundException('Member not found');
    if (membership.userId === this.ctx.userId) throw new ForbiddenException('You cannot remove yourself');
    this.assertCanManageRole(membership.role);
    if (membership.role === 'COMPANY_ADMIN') {
      const admins = await db.membership.count({ where: { companyId, role: 'COMPANY_ADMIN' } });
      if (admins <= 1) throw new BadRequestException('A company must keep at least one administrator');
    }
    await this.prisma.$transaction(async (tx) => {
      // Fail-closed RLS: multi-statement transaction needs the tenant GUC.
      await tx.$executeRaw`SELECT set_config('app.company_id', ${companyId}, TRUE)`;
      if (membership.employeeId) {
        await tx.employee.updateMany({ where: { id: membership.employeeId, companyId }, data: { userId: null } });
      }
      await tx.membership.delete({ where: { id: membership.id } });
      // Drop tenant access from any live session pinned to this company.
      await tx.session.updateMany({
        where: { userId: membership.userId, activeCompanyId: companyId },
        data: { activeCompanyId: null },
      });
    });
    await this.audit.log('member.removed', { entity: 'Membership', entityId: membership.id, meta: { userId: membership.userId } });
    return { message: 'Member removed' };
  }

  // ───────────────────────── platform admin ─────────────────────────

  async platformListCompanies() {
    // Platform scope: the membership _count aggregates an RLS table across
    // tenants; the caller is gated by the platform-admin guard.
    const companies = await this.prisma.platform().company.findMany({
      where: { deletedAt: null },
      orderBy: { createdAt: 'desc' },
      include: { _count: { select: { memberships: true } } },
    });
    await this.audit.log('platform.companies_listed', { companyId: null });
    return companies.map((c) => ({
      id: c.id,
      name: c.name,
      slug: c.slug,
      country: c.country,
      sector: c.sector,
      plan: c.plan,
      createdAt: c.createdAt,
      members: c._count.memberships,
    }));
  }

  async platformOverview() {
    const [companies, users, memberships] = await Promise.all([
      this.prisma.company.count({ where: { deletedAt: null } }),
      this.prisma.user.count(),
      this.prisma.platform().membership.count(),
    ]);
    await this.audit.log('platform.overview_viewed', { companyId: null });
    return { companies, users, memberships };
  }

  async platformListUsers(query: { q?: string; page: number; pageSize: number }) {
    const where = query.q
      ? {
          OR: [
            { email: { contains: query.q, mode: 'insensitive' as const } },
            { firstName: { contains: query.q, mode: 'insensitive' as const } },
            { lastName: { contains: query.q, mode: 'insensitive' as const } },
          ],
        }
      : {};
    const db = this.prisma.platform();
    const [users, total] = await Promise.all([
      db.user.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip: (query.page - 1) * query.pageSize,
        take: query.pageSize,
        select: {
          id: true,
          email: true,
          firstName: true,
          lastName: true,
          emailVerifiedAt: true,
          mfaEnabled: true,
          isPlatformAdmin: true,
          createdAt: true,
          memberships: {
            orderBy: { createdAt: 'asc' },
            select: {
              id: true,
              role: true,
              company: { select: { id: true, name: true, deletedAt: true } },
              employee: { select: { id: true, status: true } },
            },
          },
        },
      }),
      db.user.count({ where }),
    ]);
    const ids = users.map((u) => u.id);
    const sessions = ids.length
      ? await db.session.groupBy({
          by: ['userId'],
          where: { userId: { in: ids } },
          _max: { createdAt: true },
        })
      : [];
    const lastSignIn = new Map(sessions.map((s) => [s.userId, s._max.createdAt]));
    await this.audit.log('platform.users_listed', { companyId: null });
    return {
      items: users.map((u) => ({
        id: u.id,
        email: u.email,
        firstName: u.firstName,
        lastName: u.lastName,
        emailVerified: !!u.emailVerifiedAt,
        mfaEnabled: u.mfaEnabled,
        isPlatformAdmin: u.isPlatformAdmin,
        createdAt: u.createdAt,
        lastSignInAt: lastSignIn.get(u.id) ?? null,
        memberships: u.memberships.map((m) => ({
          membershipId: m.id,
          companyId: m.company.id,
          companyName: m.company.name,
          companyDeleted: !!m.company.deletedAt,
          role: m.role,
          employeeStatus: m.employee?.status ?? null,
        })),
      })),
      total,
      page: query.page,
      pageSize: query.pageSize,
    };
  }

  async platformSetPlan(companyId: string, plan: BillingPlanValue) {
    const company = await this.prisma.company.findUnique({ where: { id: companyId } });
    if (!company || company.deletedAt) throw new NotFoundException('Company not found');
    const updated = await this.prisma.company.update({
      where: { id: companyId },
      data: { plan, planUpdatedAt: new Date() },
    });
    await this.audit.log('platform.plan_changed', {
      companyId,
      entity: 'Company',
      entityId: companyId,
      meta: { from: company.plan, to: plan },
    });
    return { id: updated.id, plan: updated.plan, planUpdatedAt: updated.planUpdatedAt };
  }
}
