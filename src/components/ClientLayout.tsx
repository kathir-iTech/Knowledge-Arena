
"use client";

import React, { useEffect, useRef } from 'react';
import { useAuth } from '@/hooks/useAuth';
import { usePathname, useRouter } from 'next/navigation';
import { LoadingScreen } from '@/components/LoadingScreen';
import { SessionTimeout } from '@/components/session-timeout';
import { OfflineDetector } from '@/components/offline-detector';
import { Button } from '@/components/ui/button';
import { ROLE_HOME, isValidRole } from '@/lib/auth-redirect';
import { useToast } from '@/hooks/use-toast';

const SPECIAL_PAGES = ['/kicked', '/cheating-detected'];
const PUBLIC_IMMEDIATE_ROUTES = ['/', '/login', ...SPECIAL_PAGES];

// Isolates Next.js lazy Flight `_payload` children inside a function component boundary so
// synchronous Suspense replay (`iw`) cannot re-enter host `<div>` hydration and trigger #418.
function RouteContent({ children }: { children: React.ReactNode }) {
  return <>{children}</>;
}

export function ClientLayout({ children }: { children: React.ReactNode }) {
  const { user, isLoading, authError, clearAuthError, logout } = useAuth();
  const pathname = usePathname();
  const router = useRouter();
  const { toast } = useToast();
  const redirecting = useRef<string | null>(null);
  const isImmediatePublicRoute =
    PUBLIC_IMMEDIATE_ROUTES.includes(pathname) || pathname.startsWith('/battle');

  useEffect(() => {
    if (isLoading) return;

    const currentPath = pathname;
    if (SPECIAL_PAGES.includes(currentPath)) {
      redirecting.current = null;
      return;
    }

    if (currentPath.startsWith('/battle')) {
      redirecting.current = null;
      return;
    }

    if (!user) {
      if (currentPath !== '/' && currentPath !== '/login') {
        router.replace('/');
      }
      redirecting.current = null;
      return;
    }

    // Unknown / missing role — single place handling per Phase 103 spec:
    // sign out + show error "Account not recognized — contact your Executive"
    if (!user.role || !isValidRole(user.role)) {
      console.error('[Auth] Unknown role for user', user?.id, user?.role);
      void logout().then(() => {
        toast({ variant: 'destructive', title: 'Account Error', description: 'Account not recognized — contact your Executive' });
      }).catch(() => {});
      if (currentPath !== '/login') {
        router.replace('/login');
      }
      redirecting.current = null;
      return;
    }

    if (user.mustChangePassword && currentPath !== '/force-password-change') {
      router.replace('/force-password-change');
      redirecting.current = null;
      return;
    }

    let target: string | null = null;

    if (currentPath === '/') {
      const base = ROLE_HOME[user.role] || ROLE_HOME.gladiator;
      const rawSearch = typeof window !== 'undefined' ? window.location.search : '';
      target = rawSearch ? `${base}${rawSearch}` : base;
    } else if (currentPath === '/login') {
      target = ROLE_HOME[user.role] || ROLE_HOME.gladiator;
    } else {
      const isExecutivePage = currentPath.startsWith('/executive');
      const isCommanderPage = currentPath.startsWith('/commander') || currentPath.startsWith('/create-quiz');
      const isGladiatorPage = currentPath.startsWith('/gladiator');

      if (user.role === 'executive' && (isCommanderPage || isGladiatorPage)) target = ROLE_HOME.executive;
      else if (user.role === 'commander' && (isExecutivePage || isGladiatorPage)) target = ROLE_HOME.commander;
      else if (user.role === 'gladiator' && (isExecutivePage || isCommanderPage)) target = ROLE_HOME.gladiator;
    }

    if (target) {
      if (redirecting.current !== target) {
        redirecting.current = target;
        router.replace(target);
      }
      const retryTimer = setTimeout(() => {
        if (redirecting.current === target) {
          redirecting.current = null;
        }
      }, 4000);
      return () => clearTimeout(retryTimer);
    }

    redirecting.current = null;
  }, [user, isLoading, pathname, router, logout, toast]);

  if (authError) {
    return (
      <div className="flex flex-col items-center justify-center min-h-screen gap-6 p-4 text-center" role="alert">
        <p className="text-lg font-medium">Sign-in failed — please try again</p>
        <p className="text-sm text-muted-foreground">{authError}</p>
        <div className="flex gap-3">
          <Button onClick={() => window.location.reload()}>Reload</Button>
          <Button variant="outline" onClick={() => { clearAuthError?.(); window.location.href = '/login'; }}>Back to Login</Button>
        </div>
      </div>
    );
  }

  if (isLoading && !isImmediatePublicRoute) {
    return <LoadingScreen message="Authenticating..." />;
  }

  const skipNav = <a href="#main-content" className="sr-only focus:not-sr-only focus:fixed focus:top-4 focus:left-4 focus:z-50 focus:bg-background focus:text-foreground focus:px-4 focus:py-2 focus:rounded-md focus:shadow-lg focus:outline-none focus:ring-2 focus:ring-primary">Skip to main content</a>;

  return (
    <>
      <OfflineDetector />
      {user && <SessionTimeout />}
      {skipNav}
      <div key={pathname} className="animate-in-fast">
        <RouteContent>{children}</RouteContent>
      </div>
    </>
  );
}
