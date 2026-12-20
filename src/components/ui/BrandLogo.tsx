'use client';

import React from 'react';
import Image from 'next/image';
import { BRAND_ASSETS } from '@/lib/brand/assets';

export function BrandLogo({
  variant = 'compact',
  size = 'md',
  subtitle,
  showText = true,
  priority = false,
  className = '',
}: {
  variant?: 'full' | 'compact' | 'icon';
  size?: 'xs' | 'sm' | 'md' | 'lg' | 'xl';
  subtitle?: string;
  showText?: boolean;
  priority?: boolean;
  className?: string;
}) {
  if (variant === 'full') {
    const heightCls =
      size === 'xl'
        ? 'h-36 sm:h-44'
        : size === 'lg'
          ? 'h-24 sm:h-28'
          : size === 'sm'
            ? 'h-14'
            : 'h-20';
    return (
      <div
        className={`inline-flex items-center justify-center rounded-2xl border border-amber-400/35 bg-[#031335] p-1.5 shadow-lg overflow-hidden ${className}`}
      >
        <Image
          src={BRAND_ASSETS.wideLogoWebp}
          alt={BRAND_ASSETS.name}
          width={314}
          height={200}
          priority={priority}
          unoptimized
          sizes="(max-width: 640px) 220px, 280px"
          className={`${heightCls} w-auto max-w-full object-contain`}
        />
      </div>
    );
  }

  const iconDim =
    size === 'xs'
      ? 'w-6 h-6 rounded-md'
      : size === 'sm'
        ? 'w-8 h-8 rounded-lg'
        : size === 'lg'
          ? 'w-11 h-11 rounded-xl'
          : size === 'xl'
            ? 'w-14 h-14 rounded-2xl'
            : 'w-9 h-9 rounded-xl';

  const iconPx = size === 'xs' ? 24 : size === 'sm' ? 32 : size === 'lg' ? 44 : size === 'xl' ? 56 : 36;

  if (variant === 'icon' || !showText) {
    return (
      <div
        className={`inline-flex items-center justify-center shrink-0 overflow-hidden border border-amber-400/40 bg-[#031335] shadow-sm ${iconDim} ${className}`}
      >
        <Image
          src={BRAND_ASSETS.iconMarkWebp}
          alt={BRAND_ASSETS.name}
          width={iconPx}
          height={iconPx}
          priority={priority}
          unoptimized
          className="w-full h-full object-contain"
        />
      </div>
    );
  }

  return (
    <div className={`flex items-center gap-2.5 min-w-0 w-full ${className}`}>
      <div
        className={`shrink-0 overflow-hidden border border-amber-400/40 bg-[#031335] shadow-sm ${iconDim}`}
      >
        <Image
          src={BRAND_ASSETS.iconMarkWebp}
          alt={BRAND_ASSETS.name}
          width={iconPx}
          height={iconPx}
          priority={priority}
          unoptimized
          className="w-full h-full object-contain"
        />
      </div>
      <div className="flex-1 min-w-0 overflow-hidden">
        <div className="text-sm font-extrabold tracking-tight leading-tight flex items-center gap-1.5">
          <span className="truncate">{BRAND_ASSETS.name}</span>
        </div>
        {subtitle && (
          <div className="text-[11px] text-[var(--text-secondary)] truncate">{subtitle}</div>
        )}
      </div>
    </div>
  );
}
