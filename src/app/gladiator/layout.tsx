"use client";

import { useEffect } from 'react';
import { useAuth } from '@/hooks/useAuth';
import { useRouter } from 'next/navigation';
import { SidebarProvider, SidebarInset } from '@/components/ui/sidebar';
import GladiatorSidebar from '@/components/GladiatorSidebar';
import { MobileSidebarHeader } from '@/components/MobileSidebarHeader';
import { ErrorBoundary } from '@/components/ErrorBoundary';
import { GlobalSearch } from '@/components/GlobalSearch';

export default function GladiatorLayout({ children }: { children: React.ReactNode }) {
  const { user, isLoading } = useAuth();
  const router = useRouter();

  useEffect(() => {
    if (isLoading) return;
    if (!user) {
      router.replace('/');
      return;
    }
    if (user.role !== 'gladiator') {
      router.replace('/');
      return;
    }
  }, [user, isLoading, router]);

  return (
    <ErrorBoundary>
      <SidebarProvider>
        <GladiatorSidebar />
        <SidebarInset className="safe-top min-w-0 overflow-x-hidden">
          <MobileSidebarHeader />
          <GlobalSearch />
          <main id="main-content" tabIndex={-1} className="flex-1 min-w-0 focus:outline-none">{children}</main>
        </SidebarInset>
      </SidebarProvider>
    </ErrorBoundary>
  );
}
