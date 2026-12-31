'use client';

import React, { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import {
  BedDouble,
  CheckCircle2,
  ClipboardCheck,
  DollarSign,
  LifeBuoy,
  Package,
  RefreshCw,
  Users,
  Wrench,
} from 'lucide-react';
import { formatMoney } from '@/lib/utils/format';
import { formatLagosDate } from '@/lib/domain/hr-shifts';

export function EnterpriseOperationsPanel({
  currency = 'NGN',
  branches = [],
}: {
  currency?: string;
  branches?: Array<{ id: string; name: string }>;
}) {
  const [subTab, setSubTab] = useState<'hr' | 'procurement' | 'hotel'>('hr');
  const [hrData, setHrData] = useState<Record<string, unknown> | null>(null);
  const [procData, setProcData] = useState<Record<string, unknown> | null>(null);
  const [hotelData, setHotelData] = useState<Record<string, unknown> | null>(null);
  const [suppliers, setSuppliers] = useState<Array<{ id: string; name: string }>>([]);
  const [msg, setMsg] = useState('');
  const [err, setErr] = useState('');

  const [payrollForm, setPayrollForm] = useState({
    periodLabel: 'Current Month Payroll',
    periodStart: new Date().toISOString().slice(0, 8) + '01',
    periodEnd: new Date().toISOString().slice(0, 10),
    jurisdictionLabel: 'Nigeria PAYE / Configurable',
  });
  const [schedForm, setSchedForm] = useState({
    employeeId: '',
    departmentId: '',
    shiftDate: formatLagosDate(),
    startTime: '08:00',
    endTime: '17:00',
    notes: '',
  });
  const [editingShiftId, setEditingShiftId] = useState<string>('');
  const [prForm, setPrForm] = useState({
    branchId: '',
    title: '',
    itemName: '',
    quantity: '10',
    estimatedUnitCost: '1500',
  });
  const [invForm, setInvForm] = useState({
    branchId: '',
    supplierId: '',
    grnNumber: '',
    subtotal: '',
    taxAmount: '0',
  });
  const [hkForm, setHkForm] = useState({ roomId: '', taskType: 'turnover', priority: 'normal', notes: '' });
  const [mntForm, setMntForm] = useState({ roomId: '', title: '', description: '', priority: 'medium' });

  const firstBranchId = branches[0]?.id || '';

  const loadAll = useCallback(async () => {
    const [hrR, procR, hotR, supR] = await Promise.all([
      fetch('/api/manager/hr', { cache: 'no-store' }),
      fetch('/api/manager/procurement', { cache: 'no-store' }),
      fetch('/api/staff/housekeeping', { cache: 'no-store' }),
      fetch('/api/manager/suppliers', { cache: 'no-store' }),
    ]);
    if (hrR.ok) {
      const h = await hrR.json();
      setHrData(h);
      const activeEmps = ((h.employees || []) as Array<Record<string, unknown>>).filter(
        (em) => String(em.status || 'active') === 'active'
      );
      if (activeEmps.length > 0) {
        setSchedForm((s) =>
          s.employeeId
            ? s
            : {
                ...s,
                employeeId: String(activeEmps[0].id),
                departmentId: String(activeEmps[0].department_id || ''),
              }
        );
      }
    }
    if (procR.ok) setProcData(await procR.json());
    if (hotR.ok) {
      const ho = await hotR.json();
      setHotelData(ho);
      if (ho.rooms?.length > 0) {
        setHkForm((f) => (f.roomId ? f : { ...f, roomId: ho.rooms[0].id }));
        setMntForm((f) => (f.roomId ? f : { ...f, roomId: ho.rooms[0].id }));
      }
    }
    if (supR.ok) {
      const sj = await supR.json();
      setSuppliers(sj.suppliers || []);
      if (sj.suppliers?.length > 0) {
        setInvForm((f) => (f.supplierId ? f : { ...f, supplierId: sj.suppliers[0].id }));
      }
    }
    if (firstBranchId) {
      setPrForm((f) => (f.branchId ? f : { ...f, branchId: firstBranchId }));
      setInvForm((f) => (f.branchId ? f : { ...f, branchId: firstBranchId }));
    }
  }, [firstBranchId]);

  useEffect(() => {
    loadAll();
  }, [loadAll]);

  const employees = (hrData?.employees || []) as Array<Record<string, unknown>>;
  const activeEmployees = employees.filter((em) => String(em.status || 'active') === 'active');
  const departments = (hrData?.departments || []) as Array<Record<string, unknown>>;
  const schedules = (hrData?.schedules || []) as Array<Record<string, unknown>>;
  const leaves = (hrData?.leaveRequests || []) as Array<Record<string, unknown>>;
  const payrollRuns = (hrData?.payrollRuns || []) as Array<Record<string, unknown>>;
  const attendance = (hrData?.attendance || []) as Array<Record<string, unknown>>;
  const selectedSchedEmp = activeEmployees.find((em) => String(em.id) === schedForm.employeeId);
  const shiftDepartments = departments.filter(
    (d) => !selectedSchedEmp || String(d.branch_id) === String(selectedSchedEmp.branch_id)
  );

  const requests = (procData?.requests || []) as Array<Record<string, unknown>>;
  const invoices = (procData?.invoices || []) as Array<Record<string, unknown>>;
  const reorderAlerts = (procData?.reorderAlerts || []) as Array<Record<string, unknown>>;
  const expiryAlerts = (procData?.expiryAlerts || []) as Array<Record<string, unknown>>;

  const hkTasks = (hotelData?.tasks || []) as Array<Record<string, unknown>>;
  const maintenanceReqs = (hotelData?.maintenance || []) as Array<Record<string, unknown>>;
  const rooms = (hotelData?.rooms || []) as Array<Record<string, unknown>>;

  return (
    <div className="space-y-5 text-xs">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap gap-2">
          {[
            ['hr', 'HR, Attendance & Payroll', <Users key="hr" className="w-3.5 h-3.5" />],
            ['procurement', 'Procurement, GRNs & Suppliers', <Package key="pr" className="w-3.5 h-3.5" />],
            ['hotel', 'Housekeeping & Maintenance', <BedDouble key="ht" className="w-3.5 h-3.5" />],
          ].map(([id, label, icon]) => (
            <button
              key={String(id)}
              type="button"
              onClick={() => setSubTab(id as typeof subTab)}
              className={`inline-flex items-center gap-1.5 rounded-xl px-3.5 py-2 font-semibold ${
                subTab === id
                  ? 'bg-sky-600 text-white'
                  : 'border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)]'
              }`}
            >
              {icon} {label}
            </button>
          ))}
        </div>
        <div className="flex gap-2">
          <Link
            href="/support"
            className="inline-flex items-center gap-1.5 rounded-xl border border-amber-500/40 bg-amber-500/10 text-amber-300 px-3 py-2 font-semibold"
          >
            <LifeBuoy className="w-3.5 h-3.5" /> Support &amp; KB
          </Link>
          <button
            type="button"
            onClick={loadAll}
            className="inline-flex items-center gap-1 rounded-xl border border-[var(--border-subtle)] px-3 py-2"
          >
            <RefreshCw className="w-3.5 h-3.5" /> Refresh
          </button>
        </div>
      </div>

      {(msg || err) && (
        <div
          className={`rounded-xl px-4 py-2.5 flex justify-between ${
            err
              ? 'bg-rose-500/15 border border-rose-500/40 text-rose-300'
              : 'bg-emerald-500/15 border border-emerald-500/40 text-emerald-300'
          }`}
        >
          <span>{err || msg}</span>
          <button type="button" onClick={() => { setMsg(''); setErr(''); }}>✕</button>
        </div>
      )}

      {/* 1. HR & PAYROLL */}
      {subTab === 'hr' && (
        <div className="grid grid-cols-1 lg:grid-cols-3 gap-5">
          <div className="space-y-4">
            <form
              onSubmit={async (e) => {
                e.preventDefault();
                setErr('');
                const res = await fetch('/api/manager/hr', {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({ kind: 'payroll_run', ...payrollForm, currency }),
                });
                const json = await res.json();
                if (!res.ok) { setErr(json.error || 'Payroll failed'); return; }
                setMsg(`Payroll batch ${json.payrollRef} generated (${json.employeeCount} staff, Net: ${formatMoney(json.totalNet, currency)}).`);
                loadAll();
              }}
              className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 space-y-3"
            >
              <h3 className="font-bold text-sm flex items-center gap-2">
                <DollarSign className="w-4 h-4 text-emerald-400" /> Prepare Configurable Payroll
              </h3>
              <input required value={payrollForm.periodLabel} onChange={(e) => setPayrollForm((p) => ({ ...p, periodLabel: e.target.value }))} placeholder="Period Label" className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2" />
              <div className="grid grid-cols-2 gap-2">
                <input type="date" value={payrollForm.periodStart} onChange={(e) => setPayrollForm((p) => ({ ...p, periodStart: e.target.value }))} className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2.5 py-2" />
                <input type="date" value={payrollForm.periodEnd} onChange={(e) => setPayrollForm((p) => ({ ...p, periodEnd: e.target.value }))} className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2.5 py-2" />
              </div>
              <input value={payrollForm.jurisdictionLabel} onChange={(e) => setPayrollForm((p) => ({ ...p, jurisdictionLabel: e.target.value }))} placeholder="Tax Jurisdiction" className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2" />
              <button type="submit" className="w-full rounded-xl bg-emerald-600 text-white py-2.5 font-bold">
                Calculate Payroll Run
              </button>
            </form>

            <form
              onSubmit={async (e) => {
                e.preventDefault();
                setErr('');
                setMsg('');
                const isEditing = Boolean(editingShiftId);
                const res = await fetch('/api/manager/hr', {
                  method: isEditing ? 'PATCH' : 'POST',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify(
                    isEditing
                      ? {
                          kind: 'update_shift_schedule',
                          shiftId: editingShiftId,
                          departmentId: schedForm.departmentId || null,
                          shiftDate: schedForm.shiftDate,
                          startTime: schedForm.startTime,
                          endTime: schedForm.endTime,
                          notes: schedForm.notes,
                        }
                      : {
                          kind: 'shift_schedule',
                          ...schedForm,
                          departmentId: schedForm.departmentId || undefined,
                        }
                  ),
                });
                const json = (await res.json().catch(() => ({}))) as { error?: string };
                if (!res.ok) {
                  setErr(json.error || 'Could not save staff shift.');
                  return;
                }
                setMsg(isEditing ? 'Employee shift updated.' : 'Employee shift scheduled.');
                setEditingShiftId('');
                setSchedForm((s) => ({ ...s, notes: '' }));
                loadAll();
              }}
              className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 space-y-2.5"
            >
              <h3 className="font-bold text-sm">
                {editingShiftId ? 'Reschedule Staff Shift' : 'Assign Staff Shift (Africa/Lagos)'}
              </h3>
              <select
                disabled={Boolean(editingShiftId)}
                value={schedForm.employeeId}
                onChange={(e) => {
                  const nextEmp = activeEmployees.find((em) => String(em.id) === e.target.value);
                  setSchedForm((s) => ({
                    ...s,
                    employeeId: e.target.value,
                    departmentId: String(nextEmp?.department_id || ''),
                  }));
                }}
                className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2 disabled:opacity-60"
              >
                {activeEmployees.length === 0 && <option value="">No active staff found</option>}
                {activeEmployees.map((em) => (
                  <option key={String(em.id)} value={String(em.id)}>
                    {String(em.full_name)} ({String(em.role)}) — {String(em.branch_name || '')}
                  </option>
                ))}
              </select>
              <select
                value={schedForm.departmentId}
                onChange={(e) => setSchedForm((s) => ({ ...s, departmentId: e.target.value }))}
                className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
              >
                <option value="">Employee Default / Branch Scope</option>
                {shiftDepartments.map((d) => (
                  <option key={String(d.id)} value={String(d.id)}>
                    {String(d.name)}
                  </option>
                ))}
              </select>
              <div className="grid grid-cols-3 gap-2">
                <input
                  type="date"
                  required
                  value={schedForm.shiftDate}
                  onChange={(e) => setSchedForm((s) => ({ ...s, shiftDate: e.target.value }))}
                  className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2 py-2"
                />
                <input
                  type="time"
                  required
                  value={schedForm.startTime}
                  onChange={(e) => setSchedForm((s) => ({ ...s, startTime: e.target.value }))}
                  className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2 py-2"
                />
                <input
                  type="time"
                  required
                  value={schedForm.endTime}
                  onChange={(e) => setSchedForm((s) => ({ ...s, endTime: e.target.value }))}
                  className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2 py-2"
                />
              </div>
              <input
                placeholder="Shift notes / station (optional)"
                value={schedForm.notes}
                onChange={(e) => setSchedForm((s) => ({ ...s, notes: e.target.value }))}
                className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
              />
              <div className="flex gap-2">
                <button
                  type="submit"
                  disabled={!schedForm.employeeId}
                  className="flex-1 rounded-xl bg-sky-600 disabled:opacity-50 text-white py-2 font-bold"
                >
                  {editingShiftId ? 'Save Shift Changes' : 'Schedule Shift'}
                </button>
                {editingShiftId && (
                  <button
                    type="button"
                    onClick={() => {
                      setEditingShiftId('');
                      setSchedForm((s) => ({
                        ...s,
                        shiftDate: formatLagosDate(),
                        startTime: '08:00',
                        endTime: '17:00',
                        notes: '',
                      }));
                    }}
                    className="rounded-xl border border-[var(--border-subtle)] px-3 py-2"
                  >
                    Cancel Edit
                  </button>
                )}
              </div>
            </form>
          </div>

          <div className="lg:col-span-2 space-y-4">
            <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 space-y-2">
              <h3 className="font-bold text-sm">Staff HR Profiles &amp; Salary Setup ({employees.length})</h3>
              <div className="space-y-2">
                {employees.map((emp) => (
                  <div key={String(emp.id)} className="rounded-xl bg-[var(--bg-elevated)]/50 p-3 flex flex-wrap items-center justify-between gap-2">
                    <div>
                      <div className="font-bold">{String(emp.full_name)} • <span className="uppercase text-sky-400">{String(emp.role)}</span></div>
                      <div className="text-[11px] text-[var(--text-secondary)]">
                        {String(emp.branch_name)} • Base Salary: {formatMoney(Number(emp.base_salary || 0), currency)} • Tax: {String(emp.tax_rate_pct || 0)}%
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={async () => {
                        const sal = window.prompt(`Base salary (${currency}) for ${String(emp.full_name)}:`, String(emp.base_salary || 0));
                        const tax = window.prompt(`PAYE / Tax % for ${String(emp.full_name)}:`, String(emp.tax_rate_pct || 0));
                        if (sal === null || tax === null) return;
                        await fetch('/api/manager/hr', {
                          method: 'PATCH',
                          headers: { 'Content-Type': 'application/json' },
                          body: JSON.stringify({
                            kind: 'employee_hr_profile',
                            employeeId: emp.id,
                            baseSalary: Number(sal),
                            taxRatePct: Number(tax),
                          }),
                        });
                        setMsg('Employee HR profile updated.');
                        loadAll();
                      }}
                      className="rounded-lg border border-[var(--border-subtle)] px-2.5 py-1 text-[11px] hover:border-sky-500"
                    >
                      Configure Pay/Tax
                    </button>
                  </div>
                ))}
              </div>
            </div>

            <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 space-y-2">
              <h3 className="font-bold text-sm">Assigned Staff Shift Roster ({schedules.length})</h3>
              {schedules.length === 0 ? (
                <div className="py-4 text-center text-[11px] text-[var(--text-secondary)]">
                  No staff shifts scheduled yet.
                </div>
              ) : (
                <div className="space-y-2 max-h-72 overflow-y-auto pr-1">
                  {schedules.slice(0, 40).map((sc) => {
                    const st = String(sc.shiftStatus || sc.status || 'upcoming');
                    return (
                      <div
                        key={String(sc.id)}
                        className="rounded-xl bg-[var(--bg-elevated)]/40 p-2.5 flex flex-wrap items-center justify-between gap-2"
                      >
                        <div>
                          <div className="font-semibold flex flex-wrap items-center gap-1.5">
                            <span>{String(sc.full_name)}</span>
                            <span
                              className={`px-2 py-0.5 rounded-full text-[10px] font-bold uppercase ${
                                st === 'active'
                                  ? 'bg-emerald-500/15 text-emerald-400'
                                  : st === 'cancelled'
                                    ? 'bg-rose-500/15 text-rose-400'
                                    : st === 'completed'
                                      ? 'bg-slate-500/15 text-slate-300'
                                      : 'bg-sky-500/15 text-sky-400'
                              }`}
                            >
                              {st}
                            </span>
                          </div>
                          <div className="text-[11px] text-[var(--text-secondary)]">
                            {String(sc.shift_date)} • {String(sc.start_time)}–{String(sc.end_time)} ({String(sc.timezone || 'Africa/Lagos')}) • {String(sc.department_name || 'Branch Scope')} • {String(sc.branch_name)}
                          </div>
                          {String(sc.cleanNotes || sc.notes || '') && (
                            <div className="text-[10px] text-[var(--text-secondary)]">
                              Note: {String(sc.cleanNotes || sc.notes)}
                            </div>
                          )}
                          {st === 'cancelled' && Boolean(sc.cancellationReason) && (
                            <div className="text-[10px] text-rose-300">
                              Cancelled: {String(sc.cancellationReason)}
                            </div>
                          )}
                        </div>
                        {st !== 'cancelled' && (
                          <div className="flex gap-1.5">
                            <button
                              type="button"
                              onClick={() => {
                                setEditingShiftId(String(sc.id));
                                setSchedForm({
                                  employeeId: String(sc.employee_id),
                                  departmentId: String(sc.department_id || ''),
                                  shiftDate: String(sc.shift_date),
                                  startTime: String(sc.start_time),
                                  endTime: String(sc.end_time),
                                  notes: String(sc.cleanNotes || sc.notes || ''),
                                });
                              }}
                              className="rounded-lg border border-[var(--border-subtle)] px-2.5 py-1 text-[10px] hover:border-sky-500"
                            >
                              Edit
                            </button>
                            <button
                              type="button"
                              onClick={async () => {
                                const reason = window.prompt(
                                  `Reason for cancelling ${String(sc.full_name)}'s shift on ${String(sc.shift_date)}:`,
                                  'Roster adjusted'
                                );
                                if (reason === null) return;
                                setErr('');
                                const res = await fetch('/api/manager/hr', {
                                  method: 'PATCH',
                                  headers: { 'Content-Type': 'application/json' },
                                  body: JSON.stringify({
                                    kind: 'cancel_shift_schedule',
                                    shiftId: sc.id,
                                    reason: reason.trim() || 'Cancelled by management',
                                  }),
                                });
                                const json = (await res.json().catch(() => ({}))) as { error?: string };
                                if (!res.ok) {
                                  setErr(json.error || 'Could not cancel shift.');
                                  return;
                                }
                                setMsg('Shift cancelled.');
                                loadAll();
                              }}
                              className="rounded-lg border border-rose-500/40 text-rose-400 px-2.5 py-1 text-[10px]"
                            >
                              Cancel
                            </button>
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>

            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 space-y-2">
                <h3 className="font-bold text-sm">Payroll Batches ({payrollRuns.length})</h3>
                {payrollRuns.map((pr) => (
                  <div key={String(pr.id)} className="rounded-xl bg-[var(--bg-elevated)]/40 p-2.5 flex justify-between items-center">
                    <div>
                      <div className="font-mono font-bold text-sky-400">{String(pr.payroll_ref)}</div>
                      <div className="text-[11px] text-[var(--text-secondary)]">
                        Net: {formatMoney(Number(pr.total_net || 0), currency)} ({String(pr.status).toUpperCase()})
                      </div>
                    </div>
                    {pr.status === 'draft' && (
                      <button
                        type="button"
                        onClick={async () => {
                          await fetch('/api/manager/hr', {
                            method: 'PATCH',
                            headers: { 'Content-Type': 'application/json' },
                            body: JSON.stringify({ kind: 'approve_payroll', id: pr.id, status: 'approved' }),
                          });
                          loadAll();
                        }}
                        className="rounded-lg bg-emerald-600 text-white px-2.5 py-1 text-[11px] font-semibold"
                      >
                        Approve
                      </button>
                    )}
                  </div>
                ))}
              </div>

              <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 space-y-2">
                <h3 className="font-bold text-sm">Leave Requests ({leaves.length}) &amp; Attendance ({attendance.length})</h3>
                {leaves.map((lv) => (
                  <div key={String(lv.id)} className="rounded-xl bg-[var(--bg-elevated)]/40 p-2.5 flex justify-between items-center gap-2">
                    <div>
                      <div className="font-semibold">{String(lv.full_name)} ({String(lv.leave_type)})</div>
                      <div className="text-[10px] text-[var(--text-secondary)]">{String(lv.start_date)} to {String(lv.end_date)} • {String(lv.status)}</div>
                    </div>
                    {lv.status === 'pending' && (
                      <button
                        type="button"
                        onClick={async () => {
                          await fetch('/api/manager/hr', {
                            method: 'PATCH',
                            headers: { 'Content-Type': 'application/json' },
                            body: JSON.stringify({ kind: 'review_leave', id: lv.id, status: 'approved' }),
                          });
                          loadAll();
                        }}
                        className="rounded-lg bg-emerald-600 text-white px-2.5 py-1 text-[10px]"
                      >
                        Approve
                      </button>
                    )}
                  </div>
                ))}
              </div>
            </div>
          </div>
        </div>
      )}

      {/* 2. PROCUREMENT */}
      {subTab === 'procurement' && (
        <div className="grid grid-cols-1 lg:grid-cols-3 gap-5">
          <div className="space-y-4">
            <form
              onSubmit={async (e) => {
                e.preventDefault();
                const res = await fetch('/api/manager/procurement', {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({
                    kind: 'purchase_request',
                    branchId: prForm.branchId,
                    title: prForm.title,
                    items: [{ name: prForm.itemName, quantity: Number(prForm.quantity), estimatedUnitCost: Number(prForm.estimatedUnitCost) }],
                  }),
                });
                if (res.ok) {
                  setPrForm((f) => ({ ...f, title: '', itemName: '' }));
                  setMsg('Purchase request logged for approval.');
                  loadAll();
                }
              }}
              className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 space-y-2.5"
            >
              <h3 className="font-bold text-sm">New Purchase Request</h3>
              <input required placeholder="Request Title (e.g. Weekend Kitchen Restock)" value={prForm.title} onChange={(e) => setPrForm((f) => ({ ...f, title: e.target.value }))} className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2" />
              <input required placeholder="Primary Item Name" value={prForm.itemName} onChange={(e) => setPrForm((f) => ({ ...f, itemName: e.target.value }))} className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2" />
              <div className="grid grid-cols-2 gap-2">
                <input type="number" required placeholder="Qty" value={prForm.quantity} onChange={(e) => setPrForm((f) => ({ ...f, quantity: e.target.value }))} className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2.5 py-2" />
                <input type="number" required placeholder="Est Unit Cost" value={prForm.estimatedUnitCost} onChange={(e) => setPrForm((f) => ({ ...f, estimatedUnitCost: e.target.value }))} className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2.5 py-2" />
              </div>
              <button type="submit" className="w-full rounded-xl bg-sky-600 text-white py-2 font-bold">Submit Purchase Request</button>
            </form>

            <form
              onSubmit={async (e) => {
                e.preventDefault();
                const res = await fetch('/api/manager/procurement', {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({
                    kind: 'supplier_invoice',
                    ...invForm,
                    subtotal: Number(invForm.subtotal || 0),
                    taxAmount: Number(invForm.taxAmount || 0),
                  }),
                });
                const json = await res.json();
                if (!res.ok) { setErr(json.error || 'Failed to record invoice'); return; }
                setMsg(`Supplier Invoice ${json.invoiceRef} (GRN ${json.grnNumber}) recorded.`);
                setInvForm((f) => ({ ...f, subtotal: '', grnNumber: '' }));
                loadAll();
              }}
              className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 space-y-2.5"
            >
              <h3 className="font-bold text-sm">Record Supplier Invoice &amp; GRN</h3>
              <select value={invForm.supplierId} onChange={(e) => setInvForm((f) => ({ ...f, supplierId: e.target.value }))} className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2">
                {suppliers.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
              </select>
              <input placeholder="GRN Reference (optional auto-generated)" value={invForm.grnNumber} onChange={(e) => setInvForm((f) => ({ ...f, grnNumber: e.target.value }))} className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2" />
              <div className="grid grid-cols-2 gap-2">
                <input type="number" required min="1" placeholder="Subtotal" value={invForm.subtotal} onChange={(e) => setInvForm((f) => ({ ...f, subtotal: e.target.value }))} className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2.5 py-2" />
                <input type="number" min="0" placeholder="Tax" value={invForm.taxAmount} onChange={(e) => setInvForm((f) => ({ ...f, taxAmount: e.target.value }))} className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2.5 py-2" />
              </div>
              <button type="submit" className="w-full rounded-xl bg-emerald-600 text-white py-2 font-bold">Record Supplier Invoice</button>
            </form>
          </div>

          <div className="lg:col-span-2 space-y-4">
            <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 space-y-2">
              <h3 className="font-bold text-sm">Supplier Invoices &amp; Balances ({invoices.length})</h3>
              {invoices.map((inv) => (
                <div key={String(inv.id)} className="rounded-xl bg-[var(--bg-elevated)]/40 p-3 flex flex-wrap justify-between items-center gap-2">
                  <div>
                    <div className="font-mono font-bold text-sky-400">{String(inv.invoice_ref)} • {String(inv.supplier_name)}</div>
                    <div className="text-[11px] text-[var(--text-secondary)]">
                      GRN: {String(inv.grn_number)} • Total: {formatMoney(Number(inv.total_amount), currency)} • Balance: <strong>{formatMoney(Number(inv.balance_due), currency)}</strong>
                    </div>
                  </div>
                  {Number(inv.balance_due) > 0 && (
                    <button
                      type="button"
                      onClick={async () => {
                        await fetch('/api/manager/procurement', {
                          method: 'POST',
                          headers: { 'Content-Type': 'application/json' },
                          body: JSON.stringify({
                            kind: 'supplier_payment',
                            supplierInvoiceId: inv.id,
                            amount: Number(inv.balance_due),
                          }),
                        });
                        setMsg('Supplier payment recorded.');
                        loadAll();
                      }}
                      className="rounded-lg bg-emerald-600 text-white px-2.5 py-1 text-[11px] font-semibold"
                    >
                      Pay Balance
                    </button>
                  )}
                </div>
              ))}
            </div>

            <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 space-y-2">
              <h3 className="font-bold text-sm">Assigned Staff Shift Roster ({schedules.length})</h3>
              {schedules.length === 0 ? (
                <div className="py-4 text-center text-[11px] text-[var(--text-secondary)]">
                  No staff shifts scheduled yet.
                </div>
              ) : (
                <div className="space-y-2 max-h-72 overflow-y-auto pr-1">
                  {schedules.slice(0, 40).map((sc) => {
                    const st = String(sc.shiftStatus || sc.status || 'upcoming');
                    return (
                      <div
                        key={String(sc.id)}
                        className="rounded-xl bg-[var(--bg-elevated)]/40 p-2.5 flex flex-wrap items-center justify-between gap-2"
                      >
                        <div>
                          <div className="font-semibold flex flex-wrap items-center gap-1.5">
                            <span>{String(sc.full_name)}</span>
                            <span
                              className={`px-2 py-0.5 rounded-full text-[10px] font-bold uppercase ${
                                st === 'active'
                                  ? 'bg-emerald-500/15 text-emerald-400'
                                  : st === 'cancelled'
                                    ? 'bg-rose-500/15 text-rose-400'
                                    : st === 'completed'
                                      ? 'bg-slate-500/15 text-slate-300'
                                      : 'bg-sky-500/15 text-sky-400'
                              }`}
                            >
                              {st}
                            </span>
                          </div>
                          <div className="text-[11px] text-[var(--text-secondary)]">
                            {String(sc.shift_date)} • {String(sc.start_time)}–{String(sc.end_time)} ({String(sc.timezone || 'Africa/Lagos')}) • {String(sc.department_name || 'Branch Scope')} • {String(sc.branch_name)}
                          </div>
                          {String(sc.cleanNotes || sc.notes || '') && (
                            <div className="text-[10px] text-[var(--text-secondary)]">
                              Note: {String(sc.cleanNotes || sc.notes)}
                            </div>
                          )}
                          {st === 'cancelled' && Boolean(sc.cancellationReason) && (
                            <div className="text-[10px] text-rose-300">
                              Cancelled: {String(sc.cancellationReason)}
                            </div>
                          )}
                        </div>
                        {st !== 'cancelled' && (
                          <div className="flex gap-1.5">
                            <button
                              type="button"
                              onClick={() => {
                                setEditingShiftId(String(sc.id));
                                setSchedForm({
                                  employeeId: String(sc.employee_id),
                                  departmentId: String(sc.department_id || ''),
                                  shiftDate: String(sc.shift_date),
                                  startTime: String(sc.start_time),
                                  endTime: String(sc.end_time),
                                  notes: String(sc.cleanNotes || sc.notes || ''),
                                });
                              }}
                              className="rounded-lg border border-[var(--border-subtle)] px-2.5 py-1 text-[10px] hover:border-sky-500"
                            >
                              Edit
                            </button>
                            <button
                              type="button"
                              onClick={async () => {
                                const reason = window.prompt(
                                  `Reason for cancelling ${String(sc.full_name)}'s shift on ${String(sc.shift_date)}:`,
                                  'Roster adjusted'
                                );
                                if (reason === null) return;
                                setErr('');
                                const res = await fetch('/api/manager/hr', {
                                  method: 'PATCH',
                                  headers: { 'Content-Type': 'application/json' },
                                  body: JSON.stringify({
                                    kind: 'cancel_shift_schedule',
                                    shiftId: sc.id,
                                    reason: reason.trim() || 'Cancelled by management',
                                  }),
                                });
                                const json = (await res.json().catch(() => ({}))) as { error?: string };
                                if (!res.ok) {
                                  setErr(json.error || 'Could not cancel shift.');
                                  return;
                                }
                                setMsg('Shift cancelled.');
                                loadAll();
                              }}
                              className="rounded-lg border border-rose-500/40 text-rose-400 px-2.5 py-1 text-[10px]"
                            >
                              Cancel
                            </button>
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>

            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 space-y-2">
                <h3 className="font-bold text-sm">Purchase Requests ({requests.length})</h3>
                {requests.map((pr) => (
                  <div key={String(pr.id)} className="rounded-xl bg-[var(--bg-elevated)]/40 p-2.5 flex justify-between items-center">
                    <div>
                      <div className="font-semibold">{String(pr.title)}</div>
                      <div className="text-[10px] text-[var(--text-secondary)]">{String(pr.request_ref)} • Est: {formatMoney(Number(pr.estimated_total), currency)} • {String(pr.status).toUpperCase()}</div>
                    </div>
                    {pr.status === 'pending' && (
                      <button
                        type="button"
                        onClick={async () => {
                          await fetch('/api/manager/procurement', {
                            method: 'PATCH',
                            headers: { 'Content-Type': 'application/json' },
                            body: JSON.stringify({ kind: 'review_purchase_request', id: pr.id, status: 'approved' }),
                          });
                          loadAll();
                        }}
                        className="rounded-lg bg-emerald-600 text-white px-2.5 py-1 text-[10px]"
                      >
                        Approve
                      </button>
                    )}
                  </div>
                ))}
              </div>
              <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 space-y-2">
                <h3 className="font-bold text-sm">Reorder ({reorderAlerts.length}) &amp; 30-Day Expiry Alerts ({expiryAlerts.length})</h3>
                {reorderAlerts.slice(0, 5).map((p) => (
                  <div key={String(p.id)} className="text-[11px] text-amber-300">
                    Low Stock: <strong>{String(p.name)}</strong> ({String(p.current_qty)} {String(p.unit)})
                  </div>
                ))}
                {expiryAlerts.slice(0, 5).map((p) => (
                  <div key={`exp-${String(p.id)}`} className="text-[11px] text-rose-300">
                    Expiring {String(p.expiry_date)}: <strong>{String(p.name)}</strong>
                  </div>
                ))}
              </div>
            </div>
          </div>
        </div>
      )}

      {/* 3. HOUSEKEEPING & MAINTENANCE */}
      {subTab === 'hotel' && (
        <div className="grid grid-cols-1 lg:grid-cols-3 gap-5">
          <div className="space-y-4">
            <form
              onSubmit={async (e) => {
                e.preventDefault();
                const res = await fetch('/api/staff/housekeeping', {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({ kind: 'housekeeping_task', ...hkForm }),
                });
                if (res.ok) {
                  setMsg('Housekeeping task assigned.');
                  loadAll();
                }
              }}
              className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 space-y-2.5"
            >
              <h3 className="font-bold text-sm flex items-center gap-2"><ClipboardCheck className="w-4 h-4 text-sky-400" /> Assign Room Cleaning</h3>
              <select value={hkForm.roomId} onChange={(e) => setHkForm((f) => ({ ...f, roomId: e.target.value }))} className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2">
                {rooms.map((rm) => <option key={String(rm.id)} value={String(rm.id)}>Room {String(rm.room_number)} ({String(rm.housekeeping_status)})</option>)}
              </select>
              <select value={hkForm.taskType} onChange={(e) => setHkForm((f) => ({ ...f, taskType: e.target.value }))} className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2">
                <option value="turnover">Checkout Turnover Clean</option>
                <option value="deep_clean">Deep Clean</option>
                <option value="inspection">Supervisor Inspection</option>
              </select>
              <button type="submit" className="w-full rounded-xl bg-sky-600 text-white py-2 font-bold">Assign Housekeeping</button>
            </form>

            <form
              onSubmit={async (e) => {
                e.preventDefault();
                setErr('');
                const res = await fetch('/api/staff/housekeeping', {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({ kind: 'maintenance_request', ...mntForm }),
                });
                const json = await res.json().catch(() => ({}));
                if (res.ok) {
                  setMntForm((f) => ({ ...f, title: '', description: '' }));
                  setMsg(`Maintenance ticket ${json.ticketRef || ''} submitted for mandatory CEO approval.`);
                  loadAll();
                } else {
                  setErr(json.error || 'Could not log maintenance ticket.');
                }
              }}
              className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 space-y-2.5"
            >
              <h3 className="font-bold text-sm flex items-center gap-2"><Wrench className="w-4 h-4 text-amber-400" /> Log Maintenance Issue (Requires CEO Approval)</h3>
              <input required placeholder="Issue Title (e.g. AC Repair)" value={mntForm.title} onChange={(e) => setMntForm((f) => ({ ...f, title: e.target.value }))} className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2" />
              <select value={mntForm.priority} onChange={(e) => setMntForm((f) => ({ ...f, priority: e.target.value }))} className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2">
                <option value="low">Urgency: Low</option>
                <option value="medium">Urgency: Normal</option>
                <option value="high">Urgency: High</option>
                <option value="critical">Urgency: Critical (Emergency Alert to CEO)</option>
              </select>
              <textarea required rows={2} placeholder="Describe maintenance need..." value={mntForm.description} onChange={(e) => setMntForm((f) => ({ ...f, description: e.target.value }))} className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2" />
              <button type="submit" className="w-full rounded-xl bg-amber-600 text-white py-2 font-bold">Submit to CEO for Approval</button>
              <p className="text-[10px] text-[var(--text-secondary)]">Upload quotations, media, and approved spend in the Maintenance Requests tab.</p>
            </form>
          </div>

          <div className="lg:col-span-2 grid grid-cols-1 md:grid-cols-2 gap-4">
            <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 space-y-2">
              <h3 className="font-bold text-sm flex items-center gap-2"><CheckCircle2 className="w-4 h-4 text-emerald-400" /> Housekeeping Queue ({hkTasks.length})</h3>
              {hkTasks.map((t) => (
                <div key={String(t.id)} className="rounded-xl bg-[var(--bg-elevated)]/40 p-2.5 flex justify-between items-center">
                  <div>
                    <div className="font-semibold">Room {String(t.room_number)} • {String(t.task_type)}</div>
                    <div className="text-[10px] text-[var(--text-secondary)]">Status: {String(t.status).toUpperCase()}</div>
                  </div>
                  {t.status !== 'verified' && (
                    <button
                      type="button"
                      onClick={async () => {
                        await fetch('/api/staff/housekeeping', {
                          method: 'PATCH',
                          headers: { 'Content-Type': 'application/json' },
                          body: JSON.stringify({ kind: 'housekeeping_task', id: t.id, status: 'verified' }),
                        });
                        loadAll();
                      }}
                      className="rounded-lg bg-emerald-600 text-white px-2.5 py-1 text-[10px]"
                    >
                      Verify Clean
                    </button>
                  )}
                </div>
              ))}
            </div>
            <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-4 space-y-2">
              <h3 className="font-bold text-sm">Maintenance Requests ({maintenanceReqs.length})</h3>
              {maintenanceReqs.map((m) => (
                <div key={String(m.id)} className="rounded-xl bg-[var(--bg-elevated)]/40 p-2.5 flex justify-between items-center gap-2">
                  <div>
                    <div className="font-semibold">{String(m.title)} {m.room_number ? `(Room ${String(m.room_number)})` : ''}</div>
                    <div className="text-[10px] text-[var(--text-secondary)]">
                      {String(m.ticket_ref)} • {String(m.status).toUpperCase()} • CEO: {String(m.approval_status || 'pending_ceo_approval').replace(/_/g, ' ').toUpperCase()}
                    </div>
                  </div>
                  {['open', 'in_progress'].includes(String(m.status)) && m.approval_status === 'approved' ? (
                    <button
                      type="button"
                      onClick={async () => {
                        setErr('');
                        const res = await fetch('/api/staff/housekeeping', {
                          method: 'PATCH',
                          headers: { 'Content-Type': 'application/json' },
                          body: JSON.stringify({ kind: 'maintenance_request', id: m.id, status: 'resolved', resolutionNotes: 'Fixed & inspected' }),
                        });
                        const json = await res.json().catch(() => ({}));
                        if (!res.ok) {
                          setErr(json.error || 'Could not resolve maintenance ticket.');
                        } else {
                          loadAll();
                        }
                      }}
                      className="rounded-lg bg-emerald-600 text-white px-2.5 py-1 text-[10px] shrink-0"
                    >
                      Mark Resolved
                    </button>
                  ) : (
                    <span className="rounded-lg bg-amber-500/15 text-amber-300 px-2 py-1 text-[10px] font-semibold shrink-0">
                      {m.approval_status === 'rejected' ? 'Rejected' : m.approval_status === 'approved' ? String(m.status).toUpperCase() : 'Awaiting CEO'}
                    </span>
                  )}
                </div>
              ))}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
