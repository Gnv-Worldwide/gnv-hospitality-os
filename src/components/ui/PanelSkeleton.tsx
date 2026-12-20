'use client';

import React from 'react';

export function PanelSkeleton() {
  return (
    <div className="space-y-4 animate-pulse">
      <div className="h-8 w-56 rounded-xl bg-[var(--bg-surface)] border border-[var(--border-subtle)]" />
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
        <div className="h-24 rounded-2xl bg-[var(--bg-surface)] border border-[var(--border-subtle)]" />
        <div className="h-24 rounded-2xl bg-[var(--bg-surface)] border border-[var(--border-subtle)]" />
        <div className="h-24 rounded-2xl bg-[var(--bg-surface)] border border-[var(--border-subtle)]" />
      </div>
      <div className="h-64 rounded-2xl bg-[var(--bg-surface)] border border-[var(--border-subtle)]" />
    </div>
  );
}
