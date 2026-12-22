'use client';

import React, { useState } from 'react';
import { Eye, EyeOff } from 'lucide-react';

export interface PasswordInputProps extends Omit<React.InputHTMLAttributes<HTMLInputElement>, 'type'> {
  leadingIcon?: React.ReactNode;
}

/**
 * Accessible password input with a show/hide eye toggle button.
 */
export function PasswordInput({ leadingIcon, className = '', ...rest }: PasswordInputProps) {
  const [visible, setVisible] = useState(false);

  return (
    <div className="relative">
      {leadingIcon ? <div className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2">{leadingIcon}</div> : null}
      <input
        {...rest}
        type={visible ? 'text' : 'password'}
        className={`w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] py-2.5 ${
          leadingIcon ? 'pl-9' : 'px-3'
        } pr-11 ${className}`.trim()}
      />
      <button
        type="button"
        onClick={() => setVisible((prev) => !prev)}
        aria-label={visible ? 'Hide password' : 'Show password'}
        aria-pressed={visible}
        title={visible ? 'Hide password' : 'Show password'}
        className="absolute right-1.5 top-1/2 -translate-y-1/2 inline-flex h-8 w-8 items-center justify-center rounded-lg text-[var(--text-secondary)] hover:bg-[var(--bg-surface)] hover:text-[var(--text-primary)] focus:outline-none focus:ring-2 focus:ring-sky-500/60"
      >
        {visible ? <EyeOff className="w-4 h-4" aria-hidden="true" /> : <Eye className="w-4 h-4" aria-hidden="true" />}
      </button>
    </div>
  );
}
