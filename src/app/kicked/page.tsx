"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { Button } from "@/components/ui/button";
import { ShieldAlert, Clock, AlertTriangle } from "lucide-react";

export default function KickedPage() {
  const [blockedAt, setBlockedAt] = useState<string | null>(null);
  const [violations, setViolations] = useState('0');

  useEffect(() => {
    try {
      const storedAt = sessionStorage.getItem('blocked_at');
      const storedViolations = sessionStorage.getItem('blocked_violations') || '0';
      setBlockedAt(storedAt);
      setViolations(storedViolations);
      sessionStorage.removeItem('blocked_at');
      sessionStorage.removeItem('blocked_violations');
    } catch {}
  }, []);

  const parsedAt = blockedAt ? Number(blockedAt) : NaN;
  const timeStr = Number.isFinite(parsedAt) && parsedAt > 0 ? new Date(parsedAt).toLocaleTimeString() : null;

  const parsedViolations = Number.parseInt(violations, 10);
  const reason = (Number.isFinite(parsedViolations) ? parsedViolations : 0) >= 2
    ? 'Multiple application switches detected'
    : 'Unauthorized activity detected';

  return (
    <main id="main-content" tabIndex={-1} className="flex flex-col items-center justify-center min-h-screen p-4 text-center animate-in gap-8 safe-top safe-bottom focus:outline-none">
      <div className="flex items-center justify-center w-16 h-16 rounded-[18px] bg-destructive/10">
        <ShieldAlert className="w-8 h-8 text-destructive" />
      </div>
      <div className="space-y-2 max-w-sm">
        <h1 className="text-page-title font-headline tracking-tight text-destructive">Access Restricted</h1>
        <p className="text-base text-muted-foreground">{reason}</p>
      </div>
      <div className="flex flex-wrap gap-3 justify-center">
        <div className="flex items-center gap-1.5 bg-destructive/10 px-3 py-1.5 rounded-full text-xs font-medium text-destructive">
          <AlertTriangle className="w-3.5 h-3.5" />
          <span>Violations: {violations}</span>
        </div>
        {timeStr && (
          <div className="flex items-center gap-1.5 bg-muted/30 px-3 py-1.5 rounded-full text-xs text-muted-foreground">
            <Clock className="w-3.5 h-3.5" />
            <span>{timeStr}</span>
          </div>
        )}
      </div>
      <Link href="/gladiator/dashboard" passHref>
        <Button variant="outline">
          Return to Dashboard
        </Button>
      </Link>
    </main>
  );
}
