'use client';

import { useCallback, useEffect, useState } from 'react';
import { MAX_LOAN_MONTHS } from '@peopleflow/types';
import { api } from '@/lib/api';
import { useSession } from '@/lib/session';
import { Alert, Badge, Button, Card, Empty, Field, Input, Modal, Select, Spinner, statusTone } from '@/components/ui';
import { formatNgn, MONTHS } from '../payroll/format';

interface Loan {
  id: string;
  employee: { firstName: string; lastName: string; employeeNo: string };
  appliedAt: string;
  principal: string;
  interestRate: string;
  totalRepayable: string;
  termMonths: number;
  installment: string;
  status: 'PENDING' | 'APPROVED' | 'REJECTED' | 'DISBURSED' | 'REPAID';
  firstPeriod: number | null;
  lastPeriod: number | null;
  balance: string | null;
  paymentReference: string | null;
  rejectionReason: string | null;
  repayments: { year: number; month: number; amount: string }[];
  monthlySalary?: string;
  isOwn?: boolean;
}

interface Account {
  year: number;
  applied: boolean;
  monthlySalary: string;
  available: string;
  loans: Loan[];
}

const labels = {
  PENDING: 'Awaiting review', APPROVED: 'Awaiting payout', REJECTED: 'Declined',
  DISBURSED: 'In repayment', REPAID: 'Repaid',
};
const actions = { approve: 'Approve loan', reject: 'Decline loan', disburse: 'Record payout' };
type Action = keyof typeof actions;

const periodLabel = (period: number) => `${MONTHS[(period % 100) - 1]} ${Math.floor(period / 100)}`;
/** YYYYMM arithmetic, mirroring the API's addPeriods. */
const addPeriods = (period: number, months: number) => {
  const index = Math.floor(period / 100) * 12 + ((period % 100) - 1) + months;
  return Math.floor(index / 12) * 100 + (index % 12) + 1;
};
/** The first payroll that could collect a deduction if payout happened today. */
const nextPeriod = () => {
  const now = new Date();
  return addPeriods(now.getFullYear() * 100 + now.getMonth() + 1, 1);
};

function Application({ account, submit, busy }: {
  account: Account;
  submit: (data: { amount: string; termMonths: number; consent: boolean }) => void;
  busy: boolean;
}) {
  const [amount, setAmount] = useState('');
  const [months, setMonths] = useState(MAX_LOAN_MONTHS);
  const [consent, setConsent] = useState(false);
  const valid = /^\d{1,16}(\.\d{1,2})?$/.test(amount) && Number(amount) > 0;
  const kobo = valid ? Math.round(Number(amount) * 100) : 0;
  const monthly = Math.ceil(kobo / months) / 100;
  const overLimit = Number(amount) > Number(account.available);
  const tooShort = monthly > Number(account.monthlySalary);
  if (account.applied) {
    return <Alert kind="info">You’ve used your {account.year} application. You can apply again in January {account.year + 1}.</Alert>;
  }
  if (Number(account.monthlySalary) <= 0) {
    return <Alert kind="info">You need an active employee record with a current NGN salary. Contact HR to check your profile.</Alert>;
  }
  if (Number(account.available) <= 0) {
    return <Alert kind="info">Your existing loan commitments use your full borrowing limit.</Alert>;
  }

  return (
    <Card title="Apply for a loan">
      <form className="space-y-4" onSubmit={(event) => {
        event.preventDefault();
        submit({ amount, termMonths: months, consent });
      }}>
        <div className="grid gap-5 sm:grid-cols-2">
          <div className="space-y-3">
            <Field label="Amount (NGN)">
              <Input type="number" inputMode="decimal" min="0.01" max={account.available} step="0.01"
                required value={amount} placeholder="0.00" onChange={(e) => {
                  setAmount(e.target.value);
                  setConsent(false);
                }} />
            </Field>
            <Field label="Repayment term">
              <Select value={months} onChange={(e) => {
                setMonths(Number(e.target.value));
                setConsent(false);
              }}>
                {Array.from({ length: MAX_LOAN_MONTHS }, (_, i) => i + 1).map((n) =>
                  <option key={n} value={n}>{n} {n === 1 ? 'month' : 'months'}</option>)}
              </Select>
            </Field>
          </div>
          <div className="rounded-lg bg-slate-50 p-4 text-sm">
            <div className="flex justify-between gap-2 text-slate-600">
              <span>Available to borrow</span><strong>{formatNgn(account.available)}</strong>
            </div>
            <div className="mt-3 flex justify-between gap-2 text-slate-600">
              <span>Total repayment at 0%</span><span>{valid ? formatNgn(amount) : '—'}</span>
            </div>
            <div className="mt-3 border-t border-slate-200 pt-3 text-xs text-slate-600">Monthly salary deduction</div>
            <div className="mt-1 text-2xl font-semibold tabular-nums">{valid ? formatNgn(monthly) : '—'}</div>
          </div>
        </div>
        {overLimit && <Alert kind="error">Enter an amount within your available limit.</Alert>}
        {!overLimit && tooShort && <Alert kind="error">Choose a longer term to keep the installment within your salary.</Alert>}
        <p className="text-sm text-slate-600">
          Deductions start the month after payout. Each deduction is limited to your remaining balance and available
          take-home pay. A shortfall carries forward and may extend the term.
        </p>
        <label className="flex items-start gap-2 text-sm">
          <input type="checkbox" className="mt-1" checked={consent} required onChange={(e) => setConsent(e.target.checked)} />
          I authorize these salary deductions. This is my one application for {account.year}, even if declined.
        </label>
        <Button disabled={busy || !valid || !consent || overLimit || tooShort} type="submit">Submit application</Button>
      </form>
    </Card>
  );
}

function LoanRow({ loan, review }: { loan: Loan; review?: (action: Action) => void }) {
  const first = loan.firstPeriod;
  return (
    <article className="space-y-3 py-4 first:pt-0 last:pb-0">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          {loan.monthlySalary && <h3 className="text-sm font-semibold">
            {loan.employee.firstName} {loan.employee.lastName} · {loan.employee.employeeNo}
          </h3>}
          <div className="text-xs text-slate-500">Applied {new Date(loan.appliedAt).toLocaleDateString('en-GB')}</div>
        </div>
        <Badge tone={loan.status === 'REPAID' ? 'green' : statusTone(loan.status)}>{labels[loan.status]}</Badge>
      </div>
      <dl className="grid grid-cols-2 gap-3 text-sm sm:grid-cols-3">
        <div><dt className="text-xs text-slate-500">Principal</dt><dd className="font-semibold">{formatNgn(loan.principal)}</dd></div>
        <div><dt className="text-xs text-slate-500">Interest</dt><dd>{Number(loan.interestRate)}% flat</dd></div>
        <div><dt className="text-xs text-slate-500">Total repayable</dt><dd>{formatNgn(loan.totalRepayable)}</dd></div>
        <div><dt className="text-xs text-slate-500">Monthly deduction</dt><dd>{formatNgn(loan.installment)}</dd></div>
        <div><dt className="text-xs text-slate-500">Term</dt><dd>{loan.termMonths} {loan.termMonths === 1 ? 'month' : 'months'}</dd></div>
        <div><dt className="text-xs text-slate-500">Outstanding</dt><dd>{loan.balance === null ? '—' : formatNgn(loan.balance)}</dd></div>
      </dl>
      {loan.monthlySalary && <p className="text-xs text-slate-500">Monthly salary at application · {formatNgn(loan.monthlySalary)}</p>}
      {first && <p className="break-words text-xs text-slate-500">
        Deductions · {periodLabel(first)}{loan.lastPeriod ? ` to ${periodLabel(loan.lastPeriod)} (expected)` : ''} ·
        Payout reference {loan.paymentReference}
      </p>}
      {loan.rejectionReason && <p className="break-words text-sm text-red-700">{loan.rejectionReason}</p>}
      {loan.repayments.length > 0 && (
        <details className="text-sm">
          <summary className="cursor-pointer font-medium text-brand-700">Repayment history ({loan.repayments.length})</summary>
          {loan.repayments.map((r) => (
            <div className="mt-2 flex max-w-sm justify-between" key={r.year * 100 + r.month}>
              <span>{MONTHS[r.month - 1]} {r.year}</span><span>{formatNgn(r.amount)}</span>
            </div>
          ))}
        </details>
      )}
      {review && !loan.isOwn && (loan.status === 'PENDING' || loan.status === 'APPROVED') && (
        <div className="flex gap-2">
          {loan.status === 'PENDING'
            ? <Button onClick={() => review('approve')}>Approve</Button>
            : <Button onClick={() => review('disburse')}>Record payout</Button>}
          <Button variant="secondary" onClick={() => review('reject')}>Decline</Button>
        </div>
      )}
    </article>
  );
}

export default function LoansPage() {
  const { me, can } = useSession();
  const manage = can('payroll.manage');
  const approve = can('payroll.approve');
  const [account, setAccount] = useState<Account | null>(null);
  const [loans, setLoans] = useState<Loan[]>([]);
  const [review, setReview] = useState<{ loan: Loan; action: Action } | null>(null);
  const [rate, setRate] = useState('0');
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const [mine, company] = await Promise.all([
        me?.employee ? api.get<Account>('/loans/me') : null,
        manage ? api.get<Loan[]>('/loans') : [],
      ]);
      setAccount(mine);
      setLoans(company);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not load loans.');
    } finally {
      setLoading(false);
    }
  }, [me?.employee?.id, me?.activeCompanyId, manage]);

  useEffect(() => { void load(); }, [load]);

  async function save(path: string, data: unknown, message: string) {
    setBusy(true);
    setError('');
    setNotice('');
    try {
      await api.post(path, data);
      setReview(null);
      setNotice(message);
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not save the loan.');
    } finally {
      setBusy(false);
    }
  }

  if (loading) return <Spinner />;
  return (
    <div className="max-w-4xl space-y-5">
      <div>
        <h1 className="text-xl font-semibold">Employee loans</h1>
        <p className="text-sm text-slate-500">
          Interest-free by default (rate set at approval) · One application per calendar year · Up to five months of gross salary, less existing loan commitments
        </p>
      </div>
      {error && !review && <Alert kind="error">{error} <button className="underline" onClick={() => void load()}>Refresh</button></Alert>}
      {notice && <Alert kind="success">{notice}</Alert>}
      {account && <Application account={account} busy={busy}
        submit={(data) => void save('/loans', data, 'Loan application submitted for review.')} />}
      {!account && !manage && !error && <Alert kind="info">Ask HR to link your employee profile before applying.</Alert>}
      {account && account.loans.length > 0 && (
        <Card title="My applications">
          <div className="divide-y">{account.loans.map((loan) => <LoanRow key={loan.id} loan={loan} />)}</div>
        </Card>
      )}
      {manage && (
        <Card title="Company applications">
          {loans.length === 0 && !error && <Empty>No applications yet.</Empty>}
          <div className="divide-y">{loans.map((loan) =>
            <LoanRow key={loan.id} loan={loan} review={approve ? (action) => {
              setError('');
              setRate(String(Number(loan.interestRate) || 0));
              setReview({ loan, action });
            } : undefined} />)}
          </div>
        </Card>
      )}
      {review && (
        <Modal title={actions[review.action]} onClose={() => { if (!busy) setReview(null); }}>
          <form className="space-y-4" onSubmit={(event) => {
            event.preventDefault();
            const data = Object.fromEntries(new FormData(event.currentTarget));
            void save(`/loans/${review.loan.id}/${review.action}`, data,
              { approve: 'Loan approved. Record the payout after transferring funds.', reject: 'Loan declined.',
                disburse: 'Payout recorded. Repayments start next month.' }[review.action]);
          }}>
            <p className="text-sm">{review.loan.employee.firstName} {review.loan.employee.lastName} · {formatNgn(review.loan.principal)}
              {' '}over {review.loan.termMonths} {review.loan.termMonths === 1 ? 'month' : 'months'}</p>
            {review.action === 'reject' && <Field label="Reason for the employee"><Input name="reason" required maxLength={500} /></Field>}
            {review.action === 'approve' && (
              <Field label="Interest rate (%) — flat over the whole term, default 0">
                <Input name="interestRate" type="number" inputMode="decimal" min="0" max="100" step="0.01" required
                  value={rate} onChange={(e) => setRate(e.target.value)} />
              </Field>
            )}
            {review.action !== 'reject' && (() => {
              const pct = review.action === 'approve' ? Number(rate) : Number(review.loan.interestRate);
              const ok = Number.isFinite(pct) && pct >= 0 && pct <= 100;
              const totalKobo = ok ? Math.round(Number(review.loan.principal) * (1 + pct / 100) * 100) : 0;
              const monthly = Math.ceil(totalKobo / review.loan.termMonths) / 100;
              const start = nextPeriod();
              const end = addPeriods(start, review.loan.termMonths - 1);
              return (
                <dl className="space-y-1.5 rounded-lg bg-slate-50 p-4 text-sm">
                  <div className="flex justify-between gap-2"><dt className="text-slate-600">Interest</dt>
                    <dd className="font-medium">{ok ? `${pct}% flat` : '—'}</dd></div>
                  <div className="flex justify-between gap-2"><dt className="text-slate-600">Total repayable</dt>
                    <dd className="font-medium">{ok ? formatNgn(totalKobo / 100) : '—'}</dd></div>
                  <div className="flex justify-between gap-2"><dt className="text-slate-600">Monthly salary deduction</dt>
                    <dd className="font-medium">{ok ? formatNgn(monthly) : '—'} × {review.loan.termMonths}</dd></div>
                  <div className="flex justify-between gap-2"><dt className="text-slate-600">Deductions start</dt>
                    <dd className="font-medium">{periodLabel(start)} payroll</dd></div>
                  <div className="flex justify-between gap-2"><dt className="text-slate-600">Expected final deduction</dt>
                    <dd className="font-medium">{periodLabel(end)}</dd></div>
                  {review.action === 'approve' && (
                    <p className="pt-1 text-xs text-slate-500">
                      Dates assume payout this month; deductions begin the payroll after the recorded payout.
                    </p>
                  )}
                </dl>
              );
            })()}
            {review.action === 'disburse' && (
              <>
                <Alert kind="info">Confirm the employee has received the money. This records the transfer and starts deductions next month.</Alert>
                <Field label="Payment reference"><Input name="reference" required maxLength={100} /></Field>
              </>
            )}
            {error && <Alert kind="error">{error}</Alert>}
            <div className="flex gap-2">
              <Button type="submit" disabled={busy}>{actions[review.action]}</Button>
              <Button type="button" variant="secondary" disabled={busy} onClick={() => setReview(null)}>Cancel</Button>
            </div>
          </form>
        </Modal>
      )}
    </div>
  );
}
