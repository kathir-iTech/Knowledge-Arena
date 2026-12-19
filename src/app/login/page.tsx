import Link from 'next/link';
import { ArrowLeft, BrainCircuit, Sparkles } from 'lucide-react';
import { LoginForm } from '@/components/auth/LoginForm';
import { getDemoAccount, isEmulatorDemoEnabled, type DemoRole } from '@/lib/demo-accounts';

export default async function LoginPage({
  searchParams,
}: {
  searchParams: Promise<{ demo?: string }>;
}) {
  const resolved = await searchParams;
  const emulatorOnly = isEmulatorDemoEnabled();
  const rawDemo = resolved?.demo;
  const demoRole: DemoRole | '' =
    emulatorOnly && (rawDemo === 'executive' || rawDemo === 'commander' || rawDemo === 'gladiator')
      ? rawDemo
      : '';
  const demoAccount = emulatorOnly && demoRole ? getDemoAccount(demoRole) : undefined;

  return (
    <main id="main-content" tabIndex={-1} className="min-h-screen flex flex-col items-center justify-center bg-gradient-to-b from-background to-secondary/30 p-4 focus:outline-none">
      <div className="w-full max-w-sm space-y-8">
        <div className="text-center space-y-3">
          <Link href="/" aria-label="Back to home" className="mx-auto flex w-16 h-16 rounded-[18px] bg-primary/10 items-center justify-center border border-primary/20">
            <BrainCircuit className="w-8 h-8 text-primary" />
          </Link>
          <h1 className="text-3xl font-headline font-bold tracking-tight">Quorena</h1>
          <p className="text-sm text-muted-foreground">Sign in to continue to the arena.</p>
        </div>

        {emulatorOnly && demoAccount && (
          <div className="rounded-xl border border-primary/20 bg-primary/5 p-3 text-center animate-in">
            <p className="flex items-center justify-center gap-1.5 text-xs font-semibold text-primary">
              <Sparkles className="h-3.5 w-3.5" />
              Demo {demoAccount.label} account pre-filled
            </p>
            <p className="mt-1 text-xs text-muted-foreground">
              {demoAccount.email} · password <code className="rounded bg-muted px-1 font-semibold">{demoAccount.password}</code>
            </p>
          </div>
        )}

        <LoginForm
          initialValues={
            emulatorOnly && demoAccount
              ? { email: demoAccount.email, password: demoAccount.password }
              : undefined
          }
        />

        <div className="text-center">
          <Link href="/" className="inline-flex items-center gap-1.5 text-xs text-muted-foreground transition-colors hover:text-foreground">
            <ArrowLeft className="h-3.5 w-3.5" />
            Back to the landing page
          </Link>
        </div>
      </div>
    </main>
  );
}
