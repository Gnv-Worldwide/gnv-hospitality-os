'use client';

import React from 'react';
import { BRAND_ASSETS } from '@/lib/brand/assets';

export function BrandLoadingScreen({
  label = 'Loading HOSPITALITY OS...',
  sublabel,
}: {
  label?: string;
  sublabel?: string;
}) {
  return (
    <div className="min-h-screen bg-[var(--bg-app)] text-[var(--text-primary)] flex flex-col items-center justify-center p-6 text-center">
      <div className="w-full max-w-sm rounded-3xl border border-amber-400/30 bg-[#031335] p-6 shadow-2xl space-y-4">
        <div className="flex justify-center">
          <img
            src={BRAND_ASSETS.wideLogoWebp}
            alt={BRAND_ASSETS.name}
            width={220}
            height={140}
            className="h-28 w-auto max-w-full object-contain"
          />
        </div>
        <div className="flex items-center justify-center gap-2.5 pt-1">
          <span className="w-4 h-4 rounded-full border-2 border-amber-400 border-t-transparent animate-spin" />
          <span className="text-xs font-semibold text-white tracking-wide">{label}</span>
        </div>
        {sublabel && <p className="text-[11px] text-slate-300">{sublabel}</p>}
      </div>
    </div>
  );
}
