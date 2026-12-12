'use client';

import { useEffect, useState } from 'react';
import { api } from '@/lib/api';
import { useSession } from '@/lib/session';
import { Alert, Card, Empty, Spinner, Table } from '@/components/ui';

interface AwardRow {
  id: string;
  year: number;
  amount: number;
  currency: string;
  score: number | null;
  note: string | null;
  awardedAt: string;
  employee: {
    id: string;
    employeeNo: string;
    firstName: string;
    lastName: string;
    jobTitle: string;
  };
}

function money(amount: number, currency: string) {
  return `${currency === 'NGN' ? '₦' : `${currency} `}${amount.toLocaleString()}`;
}

export default function BonusesPage() {
  const { can } = useSession();
  const [awards, setAwards] = useState<AwardRow[] | null>(null);
  const allowed = can('compensation.read');

  useEffect(() => {
    if (!allowed) return;
    api.get<AwardRow[]>('/bonuses').then(setAwards).catch(() => setAwards([]));
  }, [allowed]);

  if (!allowed) {
    return <Alert kind="error">You do not have permission to view bonus awards.</Alert>;
  }

  const years = awards ? [...new Set(awards.map((a) => a.year))] : [];

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-xl font-semibold text-slate-900">Bonuses</h1>
        <p className="text-sm text-slate-500">
          Annual bonus awards across the company. Workers see their own award on their dashboard.
        </p>
      </div>

      {awards === null ? (
        <Spinner />
      ) : awards.length === 0 ? (
        <Card title="Awards">
          <Empty>No bonus awards recorded yet.</Empty>
        </Card>
      ) : (
        years.map((year) => {
          const rows = awards.filter((a) => a.year === year);
          const total = rows.reduce((sum, a) => sum + a.amount, 0);
          const currency = rows[0].currency;
          return (
            <Card key={year} title={`${year} — ${rows.length} awards · total ${money(total, currency)}`}>
              <Table headers={['Employee', 'Role', 'Score', 'Amount', 'Awarded', 'Note']}>
                {rows.map((a) => (
                  <tr key={a.id}>
                    <td className="px-3 py-2">
                      <div className="font-medium text-slate-900">
                        {a.employee.firstName} {a.employee.lastName}
                      </div>
                      <div className="font-mono text-[11px] text-slate-400">{a.employee.employeeNo}</div>
                    </td>
                    <td className="px-3 py-2 text-slate-600">{a.employee.jobTitle}</td>
                    <td className="px-3 py-2 text-slate-600">{a.score === null ? '—' : `${a.score}%`}</td>
                    <td className="px-3 py-2 font-medium text-slate-900">{money(a.amount, a.currency)}</td>
                    <td className="px-3 py-2 text-slate-500">{new Date(a.awardedAt).toLocaleDateString()}</td>
                    <td className="max-w-xs px-3 py-2 text-xs text-slate-500">{a.note ?? ''}</td>
                  </tr>
                ))}
              </Table>
            </Card>
          );
        })
      )}
    </div>
  );
}
