'use client';

import React, { useEffect, useState } from 'react';
import { jsPDF } from 'jspdf';
import autoTable from 'jspdf-autotable';
import { Download, Printer, X } from 'lucide-react';
import { formatMoney } from '@/lib/utils/format';

interface FolioDetailsPayload {
  business: {
    name: string;
    currency: string;
    logo_url?: string;
    phone?: string;
    email?: string;
    tax_id?: string;
    receipt_footer?: string;
    receipt_prefix?: string;
  };
  folio: {
    id: string;
    folio_ref: string;
    customer_name: string;
    customer_phone: string;
    location_label: string;
    branch_name: string;
    branch_address: string;
    branch_city: string;
    branch_phone: string;
    total_charges: number;
    total_discounts: number;
    total_paid: number;
    total_refunded: number;
    balance_due: number;
    status: string;
    created_at: string;
  };
  charges: Array<{
    id: string;
    charge_ref: string;
    department_id: string;
    department_name: string;
    description: string;
    quantity: number;
    unit_price: number;
    tax_amount: number;
    service_charge: number;
    discount_amount: number;
    total_amount: number;
    amount_paid: number;
    payment_status: string;
    employee_name: string;
    created_at: string;
    items: Array<{ product_name: string; quantity: number; unit_price: number; line_total: number }>;
  }>;
  payments: Array<{
    id: string;
    payment_ref: string;
    receipt_number: string;
    payment_method: string;
    payment_type: string;
    amount: number;
    collector_name: string;
    created_at: string;
  }>;
}

export function ReceiptPreviewModal({
  folioId,
  onClose,
}: {
  folioId: string;
  onClose: () => void;
}) {
  const [data, setData] = useState<FolioDetailsPayload | null>(null);
  const [layoutMode, setLayoutMode] = useState<'a4' | 'thermal'>('a4');
  const [deptFilter, setDeptFilter] = useState<string>('ALL');

  useEffect(() => {
    fetch(`/api/accountant/folios/${encodeURIComponent(folioId)}`)
      .then((r) => (r.ok ? r.json() : null))
      .then(setData);
  }, [folioId]);

  if (!data) {
    return (
      <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4">
        <div className="rounded-2xl bg-[var(--bg-surface)] p-6 text-sm">Loading receipt...</div>
      </div>
    );
  }

  const { business, folio, charges, payments } = data;
  const currency = business?.currency || 'NGN';
  const activeCharges = charges.filter((c) => c.payment_status !== 'reversed' && (deptFilter === 'ALL' || c.department_id === deptFilter));
  const uniqueDepts = Array.from(new Map(charges.map((c) => [c.department_id, c.department_name])).entries());

  const subtotalCharges = activeCharges.reduce((a, c) => a + c.total_amount - c.tax_amount - c.service_charge, 0);
  const totalTax = activeCharges.reduce((a, c) => a + c.tax_amount, 0);
  const totalService = activeCharges.reduce((a, c) => a + c.service_charge, 0);
  const totalBilled = activeCharges.reduce((a, c) => a + c.total_amount, 0);
  const totalPaid =
    deptFilter === 'ALL'
      ? folio.total_paid
      : activeCharges.reduce((a, c) => a + c.amount_paid, 0);
  const balanceDue =
    deptFilter === 'ALL'
      ? folio.balance_due
      : Math.max(0, totalBilled - totalPaid);

  const latestReceiptNo = payments[0]?.receipt_number || folio.folio_ref;
  const latestCollector = payments[0]?.collector_name || 'Pending Payment';

  const downloadPdf = () => {
    const doc = new jsPDF({
      orientation: 'portrait',
      unit: 'mm',
      format: layoutMode === 'thermal' ? [80, 220] : 'a4',
    });
    const left = layoutMode === 'thermal' ? 5 : 14;
    doc.setFontSize(layoutMode === 'thermal' ? 11 : 16);
    doc.text(business.name || 'HOSPITALITY OS', left, 14);
    doc.setFontSize(8);
    doc.text(`${folio.branch_name} • ${folio.branch_address}`, left, 19);
    if (business.tax_id) doc.text(`TIN: ${business.tax_id}`, left, 23);
    doc.text(`Receipt #: ${latestReceiptNo}  |  Folio: ${folio.folio_ref}`, left, 28);
    doc.text(`Customer: ${folio.customer_name} (${folio.customer_phone || 'N/A'})`, left, 32);
    doc.text(`Location: ${folio.location_label || 'Counter'}  |  Date: ${new Date().toLocaleString()}`, left, 36);

    autoTable(doc, {
      startY: 41,
      margin: { left, right: left },
      styles: { fontSize: layoutMode === 'thermal' ? 6.5 : 8.5 },
      head: [['Dept', 'Description', 'Qty', 'Total', 'Status']],
      body: activeCharges.map((c) => [
        c.department_name,
        c.description.slice(0, 38),
        String(c.quantity),
        formatMoney(c.total_amount, currency),
        c.payment_status.toUpperCase(),
      ]),
    });

    const finalY = (doc as unknown as { lastAutoTable?: { finalY: number } }).lastAutoTable?.finalY || 90;
    doc.setFontSize(layoutMode === 'thermal' ? 8 : 10);
    doc.text(`Total Bill: ${formatMoney(totalBilled, currency)}`, left, finalY + 8);
    doc.text(`Amount Paid: ${formatMoney(totalPaid, currency)}`, left, finalY + 13);
    doc.text(`Outstanding Balance: ${formatMoney(balanceDue, currency)}`, left, finalY + 18);
    doc.text(`Collector: ${latestCollector}`, left, finalY + 23);
    doc.setFontSize(7.5);
    doc.text(business.receipt_footer || 'Thank you for your patronage!', left, finalY + 30);

    doc.save(`receipt-${latestReceiptNo}.pdf`);
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4 overflow-y-auto" onClick={onClose}>
      <div
        className="w-full max-w-2xl rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 space-y-4 shadow-2xl"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Controls (hidden on print) */}
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] pb-3 no-print">
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <select
              value={deptFilter}
              onChange={(e) => setDeptFilter(e.target.value)}
              className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-app)] px-2.5 py-1.5"
            >
              <option value="ALL">Consolidated Receipt (All Departments)</option>
              {uniqueDepts.map(([id, name]) => (
                <option key={id} value={id}>{name} Only</option>
              ))}
            </select>
            <button
              type="button"
              onClick={() => setLayoutMode('a4')}
              className={`px-2.5 py-1.5 rounded-lg border ${layoutMode === 'a4' ? 'bg-sky-500/15 text-sky-400 border-sky-500/40' : 'border-[var(--border-subtle)]'}`}
            >
              A4 Invoice
            </button>
            <button
              type="button"
              onClick={() => setLayoutMode('thermal')}
              className={`px-2.5 py-1.5 rounded-lg border ${layoutMode === 'thermal' ? 'bg-sky-500/15 text-sky-400 border-sky-500/40' : 'border-[var(--border-subtle)]'}`}
            >
              Thermal 80mm
            </button>
          </div>

          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={downloadPdf}
              className="inline-flex items-center gap-1 rounded-lg bg-emerald-600 text-white px-3 py-1.5 text-xs font-semibold"
            >
              <Download className="w-3.5 h-3.5" /> PDF
            </button>
            <button
              type="button"
              onClick={() => window.print()}
              className="inline-flex items-center gap-1 rounded-lg bg-sky-600 text-white px-3 py-1.5 text-xs font-semibold"
            >
              <Printer className="w-3.5 h-3.5" /> Print
            </button>
            <button type="button" onClick={onClose} className="p-1.5 rounded-lg border border-[var(--border-subtle)]">
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        {/* Printable Receipt Paper */}
        <div
          className={`mx-auto rounded-xl bg-white text-slate-900 p-6 space-y-4 ${
            layoutMode === 'thermal' ? 'max-w-[320px] font-mono text-[11px]' : 'w-full text-xs'
          }`}
        >
          <div className="text-center border-b border-slate-200 pb-3 space-y-1">
            {business.logo_url && (
              <img src={business.logo_url} alt={business.name} className="w-12 h-12 mx-auto object-contain rounded-lg" />
            )}
            <div className="text-base font-bold">{business.name}</div>
            <div className="text-slate-600">{folio.branch_name} • {folio.branch_address}, {folio.branch_city}</div>
            <div className="text-slate-600">
              {business.phone || folio.branch_phone} {business.email ? `• ${business.email}` : ''}
            </div>
            {business.tax_id && <div className="text-[11px] font-semibold">Tax ID / TIN: {business.tax_id}</div>}
          </div>

          <div className="grid grid-cols-2 gap-2 text-[11px] border-b border-slate-200 pb-3">
            <div>
              <div>Receipt #: <strong>{latestReceiptNo}</strong></div>
              <div>Folio Ref: <strong>{folio.folio_ref}</strong></div>
              <div>Customer: <strong>{folio.customer_name}</strong></div>
              {folio.customer_phone && <div>Phone: <strong>{folio.customer_phone}</strong></div>}
            </div>
            <div className="text-right">
              <div>Location: <strong>{folio.location_label || 'Counter'}</strong></div>
              <div>Date: <strong>{new Date().toLocaleDateString()}</strong></div>
              <div>Time: <strong>{new Date().toLocaleTimeString()}</strong></div>
              <div>
                Status:{' '}
                <strong className={balanceDue <= 0.01 ? 'text-emerald-700' : 'text-amber-700'}>
                  {balanceDue <= 0.01 ? 'PAID' : folio.status.toUpperCase()}
                </strong>
              </div>
            </div>
          </div>

          <table className="w-full text-left border-b border-slate-200">
            <thead>
              <tr className="border-b border-slate-300 text-[10px] uppercase text-slate-600">
                <th className="py-1.5">Dept / Staff</th>
                <th className="py-1.5">Item / Charge</th>
                <th className="py-1.5 text-right">Qty</th>
                <th className="py-1.5 text-right">Total</th>
                <th className="py-1.5 text-right">Status</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {activeCharges.map((c) => (
                <tr key={c.id}>
                  <td className="py-1.5 pr-2 align-top">
                    <div className="font-semibold">{c.department_name}</div>
                    <div className="text-[10px] text-slate-500">{c.employee_name}</div>
                  </td>
                  <td className="py-1.5 pr-2 align-top">
                    <div>{c.description}</div>
                    <div className="text-[10px] text-slate-500">{c.charge_ref}</div>
                  </td>
                  <td className="py-1.5 text-right align-top tabular-nums">{c.quantity}</td>
                  <td className="py-1.5 text-right align-top tabular-nums font-semibold">
                    {formatMoney(c.total_amount, currency)}
                  </td>
                  <td className="py-1.5 text-right align-top font-bold text-[10px] uppercase">
                    {c.payment_status}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>

          <div className="space-y-1 text-right">
            <div className="flex justify-between text-slate-600">
              <span>Charges Subtotal</span>
              <span className="tabular-nums">{formatMoney(subtotalCharges, currency)}</span>
            </div>
            <div className="flex justify-between text-slate-600">
              <span>Tax + Service Charge</span>
              <span className="tabular-nums">{formatMoney(totalTax + totalService, currency)}</span>
            </div>
            {folio.total_discounts > 0 && deptFilter === 'ALL' && (
              <div className="flex justify-between text-emerald-700">
                <span>Discounts Applied</span>
                <span className="tabular-nums">-{formatMoney(folio.total_discounts, currency)}</span>
              </div>
            )}
            <div className="flex justify-between font-bold text-sm border-t border-slate-200 pt-1">
              <span>Total Bill</span>
              <span className="tabular-nums">{formatMoney(totalBilled, currency)}</span>
            </div>
            <div className="flex justify-between font-semibold text-emerald-700">
              <span>Amount Paid</span>
              <span className="tabular-nums">{formatMoney(totalPaid, currency)}</span>
            </div>
            <div className="flex justify-between font-bold text-sm">
              <span>Outstanding Balance</span>
              <span className="tabular-nums">{formatMoney(balanceDue, currency)}</span>
            </div>
          </div>

          {payments.length > 0 && (
            <div className="border-t border-slate-200 pt-2 text-[10px] text-slate-600 space-y-0.5">
              <div className="font-bold text-slate-800">Payment History</div>
              {payments.map((p) => (
                <div key={p.id} className="flex justify-between">
                  <span>
                    {p.payment_ref} • {p.payment_method.replace('_', ' ').toUpperCase()} ({p.payment_type}) by {p.collector_name}
                  </span>
                  <span className="font-semibold tabular-nums">{formatMoney(p.amount, currency)}</span>
                </div>
              ))}
            </div>
          )}

          <div className="border-t border-slate-200 pt-3 text-center text-[10px] text-slate-500">
            {business.receipt_footer || 'Thank you for choosing us!'}
          </div>
        </div>
      </div>
    </div>
  );
}
