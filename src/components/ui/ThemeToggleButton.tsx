'use client';

import React from 'react';
import { useTheme } from './ThemeProvider';

export function ThemeToggleButton() {
  const { theme, toggleTheme } = useTheme();
  return (
    <button
      type="button"
      onClick={toggleTheme}
      className="hidden sm:inline-flex px-2.5 py-1.5 rounded-lg border border-[var(--border-subtle)] text-xs"
    >
      {theme === 'dark' ? 'Light' : 'Dark'}
    </button>
  );
}
