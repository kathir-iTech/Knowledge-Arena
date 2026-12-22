"use client";

import React, { useEffect, useState } from 'react';
import { useForm } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import * as z from 'zod';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Card, CardContent } from '@/components/ui/card';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { Form, FormControl, FormField, FormItem, FormLabel, FormMessage } from '@/components/ui/form';
import { useAuth } from '@/hooks/useAuth';
import { useToast } from '@/hooks/use-toast';
import { Eye, EyeOff, KeyRound, Loader2, ShieldCheck, Ticket } from 'lucide-react';

const loginSchema = z.object({
  email: z.string().min(1, { message: "Email or Staff ID is required." }),
  password: z.string().min(1, { message: "Password is required." }),
});

interface LoginFormProps {
  initialValues?: { email?: string; password?: string };
}

export function LoginForm({ initialValues }: LoginFormProps = {}) {
  const { login } = useAuth();
  const { toast } = useToast();
  const [activeTab, setActiveTab] = useState<'signin' | 'invite'>('signin');
  const [isLoading, setIsLoading] = useState(false);
  const [showPassword, setShowPassword] = useState(false);
  const [showInvitePassword, setShowInvitePassword] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  const [inviteCode, setInviteCode] = useState('');
  const [inviteName, setInviteName] = useState('');
  const [inviteEmail, setInviteEmail] = useState('');
  const [invitePassword, setInvitePassword] = useState('');
  const [inviteLoading, setInviteLoading] = useState(false);
  const [inviteError, setInviteError] = useState<string | null>(null);

  const loginForm = useForm<z.infer<typeof loginSchema>>({
    resolver: zodResolver(loginSchema),
    defaultValues: { email: initialValues?.email || '', password: initialValues?.password || '' },
  });

  useEffect(() => {
    if (initialValues?.email) loginForm.setValue('email', initialValues.email, { shouldDirty: true });
    if (initialValues?.password) loginForm.setValue('password', initialValues.password, { shouldDirty: true });
  }, [initialValues, loginForm]);

  const onLoginSubmit = async (values: z.infer<typeof loginSchema>) => {
    setIsLoading(true);
    setFormError(null);
    try {
      await login(values);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Login failed. Please try again.';
      setFormError(message);
      toast({ variant: 'destructive', title: 'Login Failed', description: message });
    } finally {
      setIsLoading(false);
    }
  };

  const onInviteSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setInviteLoading(true);
    setInviteError(null);
    try {
      const res = await fetch('/api/auth/activate-invite', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          code: inviteCode.trim(),
          name: inviteName.trim(),
          email: inviteEmail.trim(),
          password: invitePassword,
        }),
      });
      const data = await res.json().catch(() => null);
      if (!res.ok) {
        throw new Error(data?.error || 'Could not activate invite code.');
      }
      toast({
        title: 'Account Activated',
        description: 'Signing you in now...',
      });
      await login({ email: inviteEmail.trim(), password: invitePassword });
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Activation failed. Please try again.';
      setInviteError(message);
      toast({ variant: 'destructive', title: 'Activation Failed', description: message });
    } finally {
      setInviteLoading(false);
    }
  };

  return (
    <Card>
      <CardContent className="pt-6 px-4 sm:px-6 space-y-5">
        <Tabs value={activeTab} onValueChange={(v) => setActiveTab(v === 'invite' ? 'invite' : 'signin')} className="space-y-4">
          <TabsList className="grid w-full grid-cols-2">
            <TabsTrigger value="signin">Sign In</TabsTrigger>
            <TabsTrigger value="invite">Invite Code</TabsTrigger>
          </TabsList>

          <TabsContent value="signin" className="space-y-4 mt-0">
            <div className="space-y-1.5">
              <h2 className="text-sm font-semibold flex items-center gap-2">
                <KeyRound className="h-4 w-4 text-primary" aria-hidden="true" />
                Dedicated Credentials Sign-In
              </h2>
              <p className="text-xs text-muted-foreground">
                Sign in with your provisioned Email or Staff ID and password (Executives, Commanders &amp; Gladiators).
              </p>
            </div>

            <Form {...loginForm}>
              <form method="post" onSubmit={loginForm.handleSubmit(onLoginSubmit)} className="space-y-4">
                <FormField
                  control={loginForm.control}
                  name="email"
                  render={({ field }) => (
                    <FormItem>
                      <FormLabel className="text-sm font-medium">Email or Staff ID</FormLabel>
                      <FormControl>
                        <Input placeholder="name@institution.edu or admin_001_1" {...field} autoComplete="username" />
                      </FormControl>
                      <FormMessage />
                    </FormItem>
                  )}
                />
                <FormField
                  control={loginForm.control}
                  name="password"
                  render={({ field }) => (
                    <FormItem>
                      <FormLabel className="text-sm font-medium">Password</FormLabel>
                      <FormControl>
                        <div className="relative">
                          <Input
                            type={showPassword ? 'text' : 'password'}
                            placeholder="••••••••"
                            className="pr-10"
                            {...field}
                            autoComplete="current-password"
                          />
                          <button
                            type="button"
                            onClick={() => setShowPassword(prev => !prev)}
                            className="absolute right-0.5 top-1/2 -translate-y-1/2 flex h-10 w-10 items-center justify-center rounded-md text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                            aria-label={showPassword ? 'Hide password' : 'Show password'}
                          >
                            {showPassword ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                          </button>
                        </div>
                      </FormControl>
                      <FormMessage />
                    </FormItem>
                  )}
                />

                {formError && (
                  <p className="rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive" role="alert">
                    {formError}
                  </p>
                )}

                <Button type="submit" className="w-full" disabled={isLoading} aria-label="Sign In">
                  {isLoading && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
                  Sign In
                </Button>
              </form>
            </Form>
          </TabsContent>

          <TabsContent value="invite" className="space-y-4 mt-0">
            <div className="space-y-1.5">
              <h2 className="text-sm font-semibold flex items-center gap-2">
                <Ticket className="h-4 w-4 text-primary" aria-hidden="true" />
                Activate Student Invite
              </h2>
              <p className="text-xs text-muted-foreground">
                Have a code from your Commander? Activate your Gladiator account once and choose your password.
              </p>
            </div>
            <form method="post" onSubmit={onInviteSubmit} className="space-y-3">
              <div className="space-y-1">
                <Label htmlFor="act-code" className="text-sm font-medium">Invite Code</Label>
                <Input
                  id="act-code"
                  placeholder="ABCD-1234"
                  value={inviteCode}
                  onChange={(e) => setInviteCode(e.target.value.toUpperCase())}
                  required
                  autoComplete="off"
                />
              </div>
              <div className="space-y-1">
                <Label htmlFor="act-name" className="text-sm font-medium">Full Name</Label>
                <Input
                  id="act-name"
                  placeholder="Your name"
                  value={inviteName}
                  onChange={(e) => setInviteName(e.target.value)}
                  required
                  autoComplete="name"
                />
              </div>
              <div className="space-y-1">
                <Label htmlFor="act-email" className="text-sm font-medium">Email</Label>
                <Input
                  id="act-email"
                  type="email"
                  placeholder="student@institution.edu"
                  value={inviteEmail}
                  onChange={(e) => setInviteEmail(e.target.value)}
                  required
                  autoComplete="email"
                />
              </div>
              <div className="space-y-1">
                <Label htmlFor="act-password" className="text-sm font-medium">Choose Password</Label>
                <div className="relative">
                  <Input
                    id="act-password"
                    type={showInvitePassword ? 'text' : 'password'}
                    placeholder="Min 8 chars, upper, lower, digit, symbol"
                    className="pr-10"
                    value={invitePassword}
                    onChange={(e) => setInvitePassword(e.target.value)}
                    required
                    autoComplete="new-password"
                  />
                  <button
                    type="button"
                    onClick={() => setShowInvitePassword(prev => !prev)}
                    className="absolute right-0.5 top-1/2 -translate-y-1/2 flex h-10 w-10 items-center justify-center rounded-md text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    aria-label={showInvitePassword ? 'Hide password' : 'Show password'}
                  >
                    {showInvitePassword ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                  </button>
                </div>
              </div>
              {inviteError && (
                <p className="rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive" role="alert">
                  {inviteError}
                </p>
              )}
              <Button type="submit" className="w-full" disabled={inviteLoading}>
                {inviteLoading && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
                Activate &amp; Sign In
              </Button>
            </form>
          </TabsContent>
        </Tabs>

        <div className="flex items-start gap-2 rounded-lg border border-border/60 bg-muted/40 p-3 text-xs text-muted-foreground" role="note">
          <ShieldCheck className="h-4 w-4 shrink-0 text-primary mt-0.5" aria-hidden="true" />
          <span>Public self-signup is disabled. Accounts are provisioned by your Executive or activated with a Commander invite code.</span>
        </div>
      </CardContent>
    </Card>
  );
}
