'use client';

import React, { createContext, useContext, useEffect, useState, useCallback } from 'react';
import { Sun, Moon, Monitor } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';

export type ThemeMode = 'system' | 'light' | 'dark';
export type ResolvedTheme = 'light' | 'dark';

interface ThemeContextValue {
  theme: ThemeMode;
  resolvedTheme: ResolvedTheme;
  setTheme: (mode: ThemeMode) => void;
}

const THEME_STORAGE_KEY = 'quorena_theme';

const ThemeContext = createContext<ThemeContextValue>({
  theme: 'system',
  resolvedTheme: 'light',
  setTheme: () => {},
});

function getSystemDark(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return false;
  }
  return window.matchMedia('(prefers-color-scheme: dark)').matches;
}

function applyThemeToDocument(mode: ThemeMode): ResolvedTheme {
  const isDark = mode === 'dark' || (mode === 'system' && getSystemDark());
  if (typeof document !== 'undefined') {
    const root = document.documentElement;
    root.classList.remove('light', 'dark');
    if (mode === 'light') {
      root.classList.add('light');
    } else if (mode === 'dark') {
      root.classList.add('dark');
    } else if (isDark) {
      root.classList.add('dark');
    }
    root.style.colorScheme = isDark ? 'dark' : 'light';
  }
  return isDark ? 'dark' : 'light';
}

export function isValidThemeMode(val: unknown): val is ThemeMode {
  return val === 'system' || val === 'light' || val === 'dark';
}

export function ThemeProvider({ children }: { children: React.ReactNode }) {
  const [theme, setThemeState] = useState<ThemeMode>('system');
  const [resolvedTheme, setResolvedTheme] = useState<ResolvedTheme>('light');

  useEffect(() => {
    let initial: ThemeMode = 'system';
    try {
      const saved = localStorage.getItem(THEME_STORAGE_KEY);
      if (isValidThemeMode(saved)) {
        initial = saved;
      }
    } catch {}
    setThemeState(initial);
    setResolvedTheme(applyThemeToDocument(initial));
  }, []);

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    const handleChange = () => {
      if (theme === 'system') {
        setResolvedTheme(applyThemeToDocument('system'));
      }
    };
    setResolvedTheme(applyThemeToDocument(theme));
    mq.addEventListener('change', handleChange);
    return () => mq.removeEventListener('change', handleChange);
  }, [theme]);

  const setTheme = useCallback((next: ThemeMode) => {
    setThemeState(next);
    setResolvedTheme(applyThemeToDocument(next));
    try {
      localStorage.setItem(THEME_STORAGE_KEY, next);
    } catch {}
  }, []);

  return (
    <ThemeContext.Provider value={{ theme, resolvedTheme, setTheme }}>
      {children}
    </ThemeContext.Provider>
  );
}

export function useTheme(): ThemeContextValue {
  return useContext(ThemeContext);
}

export function ThemeToggle({ className, compact = false }: { className?: string; compact?: boolean }) {
  const { theme, setTheme } = useTheme();
  const order: ThemeMode[] = ['light', 'dark', 'system'];
  const nextTheme = order[(order.indexOf(theme) + 1) % order.length];

  const Icon = theme === 'dark' ? Moon : theme === 'light' ? Sun : Monitor;
  const label = theme === 'dark' ? 'Dark' : theme === 'light' ? 'Light' : 'System';

  return (
    <Button
      type="button"
      variant="ghost"
      size={compact ? 'icon' : 'sm'}
      onClick={() => setTheme(nextTheme)}
      className={cn('text-muted-foreground hover:text-foreground', className)}
      title={`Theme: ${label} (click to switch to ${nextTheme})`}
      aria-label={`Current theme ${label}. Switch to ${nextTheme}`}
    >
      <Icon className="h-4 w-4 shrink-0" aria-hidden="true" />
      {!compact && <span className="ml-2 text-xs font-medium capitalize">{label}</span>}
    </Button>
  );
}
