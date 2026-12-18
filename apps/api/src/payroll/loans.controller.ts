import { Body, Controller, Get, Param, Post } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import {
  loanApplicationSchema, loanApprovalSchema, loanDisbursementSchema, loanRejectionSchema,
  type LoanApplicationInput, type LoanApprovalInput,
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
