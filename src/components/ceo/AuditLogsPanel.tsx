'use client';

import React, { useCallback, useEffect, useState } from 'react';
import { ChevronLeft, ChevronRight, FileText, Search } from 'lucide-react';

export function AuditLogsPanel({
  branches,
}: {
  branches: Array<{ id: string; name: string }>;
}) {
  const [logs, setLogs] = useState<Array<Record<string, unknown>>>([]);
  const [total, setTotal] = useState(0);
  const [totalPages, setTotalPages] = useState(1);
  const [page, setPage] = useState(1);
  const [search, setSearch] = useState('');
  const [debouncedSearch, setDebouncedSearch] = useState('');
  const [entityType, setEntityType] = useState('');
  const [branchId, setBranchId] = useState('');
  const [dateFrom, setDateFrom] = useState('');
  const [dateTo, setDateTo] = useState('');
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    const t = setTimeout(() => setDebouncedSearch(search), 300);
    return () => clearTimeout(t);
  }, [search]);

  const loadLogs = useCallback(async () => {
    setLoading(true);
    try {
      const sp = new URLSearchParams();
      sp.set('page', String(page));
      sp.set('limit', '25');
      if (debouncedSearch.trim()) sp.set('search', debouncedSearch.trim());
      if (entityType) sp.set('entityType', entityType);
      if (branchId) sp.set('branchId', branchId);
      if (dateFrom) sp.set('dateFrom', dateFrom);
      if (dateTo) sp.set('dateTo', dateTo);

      const res = await fetch(`/api/ceo/audit-logs?${sp.toString()}`);
      if (res.ok) {
        const j = await res.json();
        setLogs(j.logs || []);
        setTotal(Number(j.total || 0));
        setTotalPages(Number(j.totalPages || 1));
      }
    } finally {
      setLoading(false);
    }
  }, [page, debouncedSearch, entityType, branchId, dateFrom, dateTo]);

  useEffect(() => {
    loadLogs();
  }, [loadLogs]);

  return (
    <div className="rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h3 className="font-semibold text-base flex items-center gap-2">
            <FileText className="w-4 h-4 text-sky-400" />
            Immutable Enterprise Audit History ({total})
          </h3>
          <p className="text-[11px] text-[var(--text-secondary)]">
            Tamper-protected audit records enforced by database immutability triggers and strict tenant RLS.
          </p>
        </div>
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-2 text-xs">
        <div className="relative">
          <Search className="w-3.5 h-3.5 text-[var(--text-secondary)] absolute left-3 top-2.5" />
          <input
            value={search}
            onChange={(e) => {
              setPage(1);
              setSearch(e.target.value);
            }}
            placeholder="Actor, action, details..."
            className="w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] pl-8 pr-3 py-2"
          />
        </div>
        <select
          value={entityType}
          onChange={(e) => {
            setPage(1);
            setEntityType(e.target.value);
          }}
          className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
        >
          <option value="">All Entities</option>
          <option value="employee">Employees</option>
          <option value="employee_invitation">Invitations</option>
          <option value="ownership_transfer">Ownership Transfers</option>
          <option value="branch">Branches</option>
          <option value="department">Departments</option>
          <option value="business_bank_account">Bank Accounts</option>
          <option value="security_log">Security Logs</option>
        </select>
        <select
          value={branchId}
          onChange={(e) => {
            setPage(1);
            setBranchId(e.target.value);
          }}
          className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
        >
          <option value="">All Branches</option>
          {branches.map((b) => (
            <option key={b.id} value={b.id}>
              {b.name}
            </option>
          ))}
        </select>
        <input
          type="date"
          value={dateFrom}
          onChange={(e) => {
            setPage(1);
            setDateFrom(e.target.value);
          }}
          className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
        />
        <input
          type="date"
          value={dateTo}
          onChange={(e) => {
            setPage(1);
            setDateTo(e.target.value);
          }}
          className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] px-3 py-2"
        />
      </div>

      {loading ? (
        <div className="py-8 text-center text-xs text-[var(--text-secondary)]">Loading audit trail...</div>
      ) : logs.length === 0 ? (
        <div className="py-8 text-center text-xs text-[var(--text-secondary)]">No matching audit records.</div>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full text-xs">
            <thead>
              <tr className="text-left text-[var(--text-secondary)] border-b border-[var(--border-subtle)]">
                <th className="py-2 pr-3">Timestamp</th>
                <th className="py-2 pr-3">Actor</th>
                <th className="py-2 pr-3">Action</th>
                <th className="py-2 pr-3">Entity</th>
                <th className="py-2 pr-3">Branch</th>
                <th className="py-2">Summary</th>
              </tr>
            </thead>
            <tbody>
              {logs.map((log) => (
                <tr key={String(log.id)} className="border-b border-[var(--border-subtle)]/50">
                  <td className="py-2 pr-3 text-[11px] whitespace-nowrap text-[var(--text-secondary)]">
                    {new Date(String(log.created_at)).toLocaleString()}
                  </td>
                  <td className="py-2 pr-3 font-medium">{String(log.actor_name || 'System')}</td>
                  <td className="py-2 pr-3 font-mono text-sky-300">{String(log.action)}</td>
                  <td className="py-2 pr-3">
                    {String(log.entity_type)} ({String(log.entity_id).slice(0, 12)})
                  </td>
                  <td className="py-2 pr-3">{String(log.branch_name || 'Company-Wide')}</td>
                  <td className="py-2 text-[11px] text-[var(--text-secondary)] max-w-xs truncate">
                    {String(log.new_value_json || '')}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {totalPages > 1 && (
        <div className="flex items-center justify-between text-xs text-[var(--text-secondary)]">
          <span>
            Page {page} of {totalPages}
          </span>
          <div className="flex gap-2">
            <button
              type="button"
              disabled={page <= 1}
              onClick={() => setPage((p) => Math.max(1, p - 1))}
              className="p-1.5 rounded-lg border border-[var(--border-subtle)] disabled:opacity-40"
            >
              <ChevronLeft className="w-4 h-4" />
            </button>
            <button
              type="button"
              disabled={page >= totalPages}
              onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
              className="p-1.5 rounded-lg border border-[var(--border-subtle)] disabled:opacity-40"
            >
              <ChevronRight className="w-4 h-4" />
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
