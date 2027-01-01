import { z } from 'zod';

const percent = z.coerce.number().min(0).max(100);

export const payrollSettingsSchema = z
  .object({
    basicPercent: percent.default(50),
    housingPercent: percent.default(25),
    transportPercent: percent.default(25),
    // PAYE and pension are opt-in: nothing is deducted until the company
    // switches them on, so new companies see net pay = gross by default.
    payeEnabled: z.boolean().default(false),
    pensionEnabled: z.boolean().default(false),
    pensionEmployeePercent: percent.default(8),
    pensionEmployerPercent: percent.default(10),
    nhfEnabled: z.boolean().default(false),
    nhfPercent: percent.default(2.5),
    nhisEnabled: z.boolean().default(false),
    nhisPercent: percent.default(5),
    nsitfEnabled: z.boolean().default(false),
    nsitfPercent: percent.default(1),
    itfEnabled: z.boolean().default(false),
    itfPercent: percent.default(1),
    // When true, statutory amounts (PAYE, pension, NHF, NHIS) are shown on
    // payslips but not withheld — net pay stays the full salary.
    statutoryInformational: z.boolean().default(false),
  })
  .refine((v) => v.basicPercent + v.housingPercent + v.transportPercent <= 100, {
    message: 'Basic + housing + transport must not exceed 100%',
    path: ['basicPercent'],
  });
export type PayrollSettingsInput = z.infer<typeof payrollSettingsSchema>;

/** Attestation that the named tax-engine version has been reviewed and approved. */
export const payrollTaxApprovalSchema = z.object({
  version: z.string().trim().min(3).max(60),
});
export type PayrollTaxApprovalInput = z.infer<typeof payrollTaxApprovalSchema>;

export const payrollRunCreateSchema = z.object({
  year: z.coerce.number().int().min(2000).max(2100),
  month: z.coerce.number().int().min(1).max(12),
});
export type PayrollRunCreateInput = z.infer<typeof payrollRunCreateSchema>;

export const payrollRejectSchema = z.object({
  note: z.string().trim().min(3).max(1000),
});

/** TOTP code is only required for the sole-approver self-approval override. */
export const payrollApproveSchema = z.object({
  mfaCode: z.string().trim().min(6).max(64).optional(),
});
export type PayrollApproveInput = z.infer<typeof payrollApproveSchema>;

/** One-off per-payslip adjustments, editable while the run is still DRAFT. */
export const payslipAdjustSchema = z.object({
  bonus: z.coerce.number().min(0).max(1_000_000_000).default(0),
  otherDeductions: z.coerce.number().min(0).max(1_000_000_000).default(0),
  adjustmentNote: z.string().trim().max(300).optional(),
});
export type PayslipAdjustInput = z.infer<typeof payslipAdjustSchema>;

export const MAX_LOAN_MONTHS = 12;
export const loanApplicationSchema = z.object({
  amount: z.union([z.string(), z.number()]).transform(String)
    .refine((s) => /^\d{1,16}(\.\d{1,2})?$/.test(s) && /[1-9]/.test(s), {
      message: 'Enter a positive amount with up to two decimal places.',
    }),
  termMonths: z.number().int().min(1).max(MAX_LOAN_MONTHS),
  consent: z.literal(true),
}).strict();
export type LoanApplicationInput = z.infer<typeof loanApplicationSchema>;

export const loanRejectionSchema = z.object({ reason: z.string().trim().min(1).max(500) }).strict();
export const loanDisbursementSchema = z.object({ reference: z.string().trim().min(1).max(100) }).strict();

/** Flat interest over the whole term, set by the approver. Defaults to 0%. */
export const loanApprovalSchema = z.object({
  interestRate: z.union([z.string(), z.number()]).default(0).transform(String)
    .refine((s) => /^\d{1,3}(\.\d{1,2})?$/.test(s) && Number(s) <= 100, {
      message: 'Enter an interest rate between 0 and 100 with up to two decimal places.',
    }),
}).strict();
export type LoanApprovalInput = z.infer<typeof loanApprovalSchema>;
