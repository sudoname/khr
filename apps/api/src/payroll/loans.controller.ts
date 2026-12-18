import { Body, Controller, Get, Param, Post, Res } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';
import {
  contractSignSchema, loanApplicationSchema, loanApprovalSchema, loanDisbursementSchema, loanRejectionSchema,
  type ContractSignInput, type LoanApplicationInput, type LoanApprovalInput,
} from '@peopleflow/types';
import { RequirePermission } from '../common/decorators';
import { ZodPipe } from '../common/zod.pipe';
import { LoansService } from './loans.service';

@ApiTags('loans')
@Controller('loans')
export class LoansController {
  constructor(private readonly loans: LoansService) {}

  @RequirePermission('payroll.read.self')
  @Get('me')
  mine() {
    return this.loans.mine();
  }

  @RequirePermission('payroll.read.self')
  @Post()
  apply(@Body(new ZodPipe(loanApplicationSchema)) body: LoanApplicationInput) {
    return this.loans.apply(body);
  }

  @RequirePermission('payroll.manage')
  @Get()
  list() {
    return this.loans.list();
  }

  // Borrower-only: the service rejects anyone but the loan's employee.
  @RequirePermission('payroll.read.self')
  @Post(':id/sign')
  sign(@Param('id') id: string, @Body(new ZodPipe(contractSignSchema)) body: ContractSignInput) {
    return this.loans.sign(id, body);
  }

  // Countersignature for the company: the service rejects the borrower/applicant.
  @RequirePermission('payroll.approve')
  @Post(':id/employer-sign')
  employerSign(@Param('id') id: string, @Body(new ZodPipe(contractSignSchema)) body: ContractSignInput) {
    return this.loans.employerSign(id, body);
  }

  // Self-or-manage: the service rejects employees reading someone else's agreement.
  @RequirePermission('payroll.read.self')
  @Get(':id/agreement/pdf')
  async agreement(@Param('id') id: string, @Res() res: Response) {
    const { buffer, filename } = await this.loans.agreementPdf(id);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.send(buffer);
  }

  @RequirePermission('payroll.approve')
  @Post(':id/approve')
  approve(@Param('id') id: string, @Body(new ZodPipe(loanApprovalSchema)) body: LoanApprovalInput) {
    return this.loans.decide(id, { action: 'approve', interestRate: body.interestRate });
  }

  @RequirePermission('payroll.approve')
  @Post(':id/reject')
  reject(@Param('id') id: string, @Body(new ZodPipe(loanRejectionSchema)) body: { reason: string }) {
    return this.loans.decide(id, { action: 'reject', reason: body.reason });
  }

  @RequirePermission('payroll.approve')
  @Post(':id/disburse')
  disburse(@Param('id') id: string, @Body(new ZodPipe(loanDisbursementSchema)) body: { reference: string }) {
    return this.loans.decide(id, { action: 'disburse', reference: body.reference });
  }
}
