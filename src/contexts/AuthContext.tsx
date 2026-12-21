"use client";

import React, { createContext, useState, useEffect, useCallback, useMemo, useRef } from 'react';
import type { User } from '@/lib/types';
import { useToast } from '@/hooks/use-toast';
import { doc, updateDoc, getDoc } from 'firebase/firestore';
import {
  signInWithEmailAndPassword,
  signOut,
  onIdTokenChanged,
} from 'firebase/auth';
import { useFirebase, useUser as useFirebaseUserHook } from '@/firebase';
import { errorEmitter } from '@/firebase/error-emitter';
import { FirestorePermissionError } from '@/firebase/errors';
import { mapFirebaseAuthError } from '@/lib/firebase-auth-errors';
import { LEGACY_STAFF_EMAIL_DOMAIN, mapStaffIdToEmail } from '@/lib/staff-login';

interface AuthContextType {
  user: User | null;
  isAuthenticated: boolean;
  isLoading: boolean;
  authError: string | null;
  clearAuthError: () => void;
  login: (credentials: { email: string; password: string }) => Promise<void>;
  logout: () => Promise<void>;
  updateAvatar: (avatar: string) => Promise<void>;
  updateProfile: (data: { name?: string; avatar?: string }) => Promise<void>;
  refreshUser: () => Promise<void>;
}

export const AuthContext = createContext<AuthContextType | undefined>(undefined);

const PROFILE_TIMEOUT_MS = 15000;
const AUTH_OP_TIMEOUT_MS = 15000;
const UNRECOGNIZED_ACCOUNT_MSG = 'Account not recognized — contact your Executive or Commander';
const DISABLED_ACCOUNT_MSG = 'This account has been disabled. Contact your Executive or Commander.';
const SESSION_SYNC_STORAGE_KEY = 'quorena_session_sync';
const SESSION_SYNC_TTL_MS = 10 * 60 * 1000;

function hasRecentTabSessionSync(uid: string): boolean {
  if (typeof window === 'undefined') return false;
  try {
    const raw = window.sessionStorage.getItem(SESSION_SYNC_STORAGE_KEY);
    if (!raw) return false;
    const parsed = JSON.parse(raw) as { uid?: unknown; at?: unknown };
    return (
      parsed.uid === uid &&
      typeof parsed.at === 'number' &&
      Date.now() - parsed.at < SESSION_SYNC_TTL_MS
    );
  } catch {
    return false;
  }
}

function markTabSessionSynced(uid: string): void {
  if (typeof window === 'undefined') return;
  try {
    window.sessionStorage.setItem(
      SESSION_SYNC_STORAGE_KEY,
      JSON.stringify({ uid, at: Date.now() })
    );
  } catch {
    // ignore storage quota / private browsing errors
  }
}

function clearTabSessionSynced(): void {
  if (typeof window === 'undefined') return;
  try {
    window.sessionStorage.removeItem(SESSION_SYNC_STORAGE_KEY);
  } catch {
    // ignore
  }
}

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const tid = setTimeout(() => reject(new Error(`${label} timed out after ${ms / 1000}s`)), ms);
    promise.then(
      (v) => { clearTimeout(tid); resolve(v); },
      (e) => { clearTimeout(tid); reject(e); }
    );
  });
}

function getErrorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}

function isPermissionDenied(err: unknown): boolean {
  const msg = getErrorMessage(err);
  const code = (err as { code?: string })?.code || '';
  return code === 'permission-denied'
    || code === 'PERMISSION_DENIED'
    || msg.includes('Missing or insufficient permissions')
    || msg.includes('PERMISSION_DENIED')
    || msg.includes('permission-denied')
    || msg.toLowerCase().includes('insufficient permissions');
}

function isTimeoutError(err: unknown): boolean {
  const msg = getErrorMessage(err).toLowerCase();
  return msg.includes('timed out');
}

const EMOJIS = [
  '🤖', '👾', '🔮', '🧠', '👻', '🧑‍🚀', '🧛', '🧟', '🧞', '🦹', '🦸',
  '🧙', '🧚', '🧑‍💻', '👨‍🎤', '🕵️', '💂', '👨‍🎨', '👨‍🔬', '👨‍🔧', '👨‍⚖️', '👨‍🚀', '👨‍🚒'
];

export const AuthProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const { auth, firestore } = useFirebase();
  const { user: firebaseUser, isUserLoading } = useFirebaseUserHook();
  const [user, setUser] = useState<User | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [authError, setAuthError] = useState<string | null>(null);
  const authTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const { toast } = useToast();

  const lastFetchedUid = useRef<string | null>(null);
  const fetchInProgress = useRef(false);
  const fetchInProgressUid = useRef<string | null>(null);
  const migrationDone = useRef(false);
  const sessionSyncPromiseRef = useRef<Promise<boolean> | null>(null);
  const lastSyncedTokenRef = useRef<string | null>(null);

  const getRandomAvatar = useCallback(() => {
    return EMOJIS[Math.floor(Math.random() * EMOJIS.length)];
  }, []);

  const normalizeRole = useCallback((raw: string | undefined): 'executive' | 'commander' | 'gladiator' | null => {
    if (raw === 'teacher') return 'commander';
    if (raw === 'student') return 'gladiator';
    if (raw === 'executive' || raw === 'commander' || raw === 'gladiator') return raw;
    console.warn('AuthContext: invalid role in Firestore user document', raw);
    return null;
  }, []);

  const rejectProvisionedAccount = useCallback((message: string, title = 'Account Error') => {
    if (auth) { void signOut(auth).catch(() => {}); }
    setUser(null);
    setIsLoading(false);
    setAuthError(message);
    toast({
      variant: 'destructive',
      title,
      description: message,
    });
  }, [auth, toast]);

  const loadProvisionedProfile = useCallback(async (uid: string): Promise<User> => {
    if (!firestore || !auth) {
      throw new Error('Auth service not available.');
    }
    const userRef = doc(firestore, 'users', uid);
    try {
      const existing = await withTimeout(
        getDoc(userRef),
        PROFILE_TIMEOUT_MS,
        'Profile read'
      );

      if (!existing.exists()) {
        console.warn('[Profile] Unprovisioned user rejected:', uid);
        rejectProvisionedAccount(UNRECOGNIZED_ACCOUNT_MSG);
        throw new Error(UNRECOGNIZED_ACCOUNT_MSG);
      }

      const data = existing.data() as Record<string, unknown>;
      if (data.disabled === true || data.deleted === true) {
        rejectProvisionedAccount(DISABLED_ACCOUNT_MSG, 'Account Disabled');
        throw new Error(DISABLED_ACCOUNT_MSG);
      }

      const role = normalizeRole(data.role as string | undefined);
      if (!role) {
        console.warn('[Profile] Invalid role for user', uid, data.role);
        rejectProvisionedAccount(UNRECOGNIZED_ACCOUNT_MSG);
        throw new Error(UNRECOGNIZED_ACCOUNT_MSG);
      }

      const storedAvatar = (data.avatar as string) || '';
      const resolvedName =
        (data.name as string) ||
        (data.displayName as string) ||
        auth.currentUser?.displayName ||
        (role === 'executive' ? 'Executive' : role === 'commander' ? 'Commander' : 'Gladiator');

      return {
        id: existing.id,
        name: resolvedName,
        email: (data.email as string) || auth.currentUser?.email || '',
        avatar: storedAvatar || getRandomAvatar(),
        role,
        mustChangePassword: data.mustChangePassword === true,
        institution_domain: (data.institution_domain as string | null | undefined) ?? null,
      };
    } catch (err) {
      const msg = getErrorMessage(err);
      if (msg.includes('Account not recognized') || msg.includes('has been disabled')) {
        throw err;
      }
      if (isPermissionDenied(err)) {
        console.error('[Profile] Firestore permission denied for', uid, err);
        rejectProvisionedAccount('Sign-in failed — please try again', 'Sign-in failed');
        throw err;
      }
      if (isTimeoutError(err)) {
        console.error('[Profile] Firestore operation timed out for', uid, err);
        if (auth) { void signOut(auth).catch(() => {}); }
        setUser(null);
        setIsLoading(false);
        setAuthError('Sign-in failed — please try again');
        toast({ variant: "destructive", title: "Sign-in failed", description: "Request timed out. Please try again." });
        throw err;
      }
      console.error('[Profile] Firestore profile load failed for', uid, err);
      rejectProvisionedAccount('Sign-in failed — please try again', 'Sign-in failed');
      throw err;
    }
  }, [firestore, auth, getRandomAvatar, normalizeRole, rejectProvisionedAccount, toast]);

  const clearAuthError = useCallback(() => setAuthError(null), []);

  useEffect(() => {
    if (!isLoading || !firebaseUser) {
      if (authTimeoutRef.current) {
        clearTimeout(authTimeoutRef.current);
        authTimeoutRef.current = null;
      }
      return;
    }
    if (authTimeoutRef.current) clearTimeout(authTimeoutRef.current);
    authTimeoutRef.current = setTimeout(() => {
      if (isLoading) {
        console.error('[Auth] Profile resolution timed out after 15s for', firebaseUser.uid);
        setAuthError("Sign-in failed — please try again");
        setIsLoading(false);
        setUser(null);
        toast({ variant: "destructive", title: "Sign-in failed", description: "Request timed out. Please try again." });
        if (auth) { void signOut(auth).catch(() => {}); }
      }
    }, PROFILE_TIMEOUT_MS);
    return () => {
      if (authTimeoutRef.current) {
        clearTimeout(authTimeoutRef.current);
        authTimeoutRef.current = null;
      }
    };
  }, [isLoading, firebaseUser, auth, toast]);

  const syncSessionCookie = useCallback(async (forceRefresh = false): Promise<boolean> => {
    try {
      const currentUser = auth?.currentUser;
      if (!currentUser) return false;
      const pathname = typeof window !== 'undefined' ? window.location.pathname : '/';
      const isAuthEntryRoute =
        pathname === '/' || pathname === '/login' || pathname === '/force-password-change';
      if (!forceRefresh && !isAuthEntryRoute && hasRecentTabSessionSync(currentUser.uid)) {
        return true;
      }
      const idToken = await currentUser.getIdToken(forceRefresh);
      if (!forceRefresh && lastSyncedTokenRef.current === idToken) {
        markTabSessionSynced(currentUser.uid);
        return true;
      }
      if (sessionSyncPromiseRef.current) {
        return sessionSyncPromiseRef.current;
      }
      const p = (async () => {
        try {
          for (let attempt = 0; attempt < 2; attempt++) {
            const res = await fetch('/api/auth/session', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              credentials: 'same-origin',
              body: JSON.stringify({ idToken }),
            });
            if (res.ok) {
              lastSyncedTokenRef.current = idToken;
              markTabSessionSynced(currentUser.uid);
              return true;
            }
            if ((res.status === 429 || res.status >= 500) && attempt === 0) {
              const retryAfterSec = Number(res.headers.get('Retry-After'));
              const delayMs = Number.isFinite(retryAfterSec)
                ? Math.min(2500, Math.max(400, retryAfterSec * 500))
                : 600;
              await new Promise(resolve => setTimeout(resolve, delayMs));
              continue;
            }
            return false;
          }
          return false;
        } catch {
          return false;
        } finally {
          sessionSyncPromiseRef.current = null;
        }
      })();
      sessionSyncPromiseRef.current = p;
      return p;
    } catch {
      return false;
    }
  }, [auth]);

  const fetchUserDocument = useCallback(async (uid: string) => {
    if (!firestore) { setIsLoading(false); return; }
    if (lastFetchedUid.current === uid && user) { return; }
    if (fetchInProgress.current && fetchInProgressUid.current === uid) { return; }
    fetchInProgress.current = true;
    fetchInProgressUid.current = uid;
    lastFetchedUid.current = uid;
    setAuthError(null);
    if (authTimeoutRef.current) {
      clearTimeout(authTimeoutRef.current);
      authTimeoutRef.current = null;
    }
    try {
      const profile = await loadProvisionedProfile(uid);
      if (!profile.role || !['executive', 'commander', 'gladiator'].includes(profile.role)) {
        throw new Error(UNRECOGNIZED_ACCOUNT_MSG);
      }
      // Wait for the server HTTP-only __session cookie before exposing `user` so
      // ClientLayout's portal redirect never hits Next middleware before the cookie commits.
      const synced = await syncSessionCookie(false);
      if (!synced) {
        clearTabSessionSynced();
        if (auth) { void signOut(auth).catch(() => {}); }
        setUser(null);
        setAuthError('Sign-in failed — please try again');
        return;
      }
      setUser(profile);
      setAuthError(null);
    } catch (err) {
      const msg = getErrorMessage(err);
      const permissionDenied = isPermissionDenied(err);
      const timeout = isTimeoutError(err);
      const unknownAccount = msg.includes('Account not recognized') || msg.includes('has been disabled');
      if (permissionDenied || timeout || unknownAccount) {
        console.error('AuthContext: fetchUserDocument rejected/failed', err);
        setIsLoading(false);
        return;
      }
      console.error('AuthContext: fetchUserDocument error', err);
      setIsLoading(false);
      return;
    } finally {
      setIsLoading(false);
      fetchInProgress.current = false;
      fetchInProgressUid.current = null;
      if (authTimeoutRef.current) {
        clearTimeout(authTimeoutRef.current);
        authTimeoutRef.current = null;
      }
    }
  }, [auth, firestore, user, loadProvisionedProfile, syncSessionCookie]);

  useEffect(() => {
    if (!auth) return;
    const unsub = onIdTokenChanged(auth, (fbUser) => {
      if (fbUser) {
        void syncSessionCookie(false);
      } else {
        migrationDone.current = false;
        lastSyncedTokenRef.current = null;
      }
    });
    return () => unsub();
  }, [auth, syncSessionCookie]);

  useEffect(() => {
    if (isUserLoading) { setIsLoading(true); return; }
    if (firebaseUser) {
      fetchUserDocument(firebaseUser.uid);
      if (!migrationDone.current) {
        migrationDone.current = true;
        void syncSessionCookie(false);
      }
    } else {
      migrationDone.current = false;
      lastSyncedTokenRef.current = null;
      lastFetchedUid.current = null;
      setUser(null);
      fetchInProgress.current = false;
      fetchInProgressUid.current = null;
      setIsLoading(false);
    }
  }, [firebaseUser, isUserLoading, fetchUserDocument, syncSessionCookie]);

  const checkRateLimit = async (type: 'login' | 'signup', identifier?: string) => {
    try {
      const res = await fetch('/api/rate-limit/check', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ type, identifier }),
      });
      if (res.status === 429) {
        const data = await res.json();
        throw new Error(data.error || 'Too many attempts. Please wait.');
      }
      if (!res.ok) throw new Error('Rate limit check failed');
    } catch (err) {
      if (err instanceof Error) throw err;
      throw new Error('Rate limit check failed');
    }
  };

  const login = async (credentials: { email: string; password?: string }) => {
    setAuthError(null);
    if (!auth) throw new Error("Auth service not available");
    if (!credentials.password) {
      toast({
        variant: "destructive",
        title: "Sign In Failed",
        description: "Password is required.",
      });
      throw new Error("Password is required.");
    }
    const normalizedInput = credentials.email.trim();
    const email = mapStaffIdToEmail(normalizedInput);
    try {
      clearTabSessionSynced();
      lastSyncedTokenRef.current = null;
      await withTimeout(checkRateLimit('login', email), AUTH_OP_TIMEOUT_MS, 'Rate limit check');
      try {
        await withTimeout(signInWithEmailAndPassword(auth, email, credentials.password), AUTH_OP_TIMEOUT_MS, 'Sign in');
      } catch (primaryErr) {
        const primaryCode = (primaryErr as { code?: string })?.code || '';
        const shouldTryLegacy =
          !normalizedInput.includes('@') &&
          (primaryCode === 'auth/user-not-found' || primaryCode === 'auth/invalid-credential');
        if (!shouldTryLegacy) throw primaryErr;
        const legacyEmail = mapStaffIdToEmail(normalizedInput, LEGACY_STAFF_EMAIL_DOMAIN);
        await withTimeout(signInWithEmailAndPassword(auth, legacyEmail, credentials.password), AUTH_OP_TIMEOUT_MS, 'Sign in');
      }

      const uid = auth.currentUser?.uid;
      if (!uid) {
        await signOut(auth);
        toast({ variant: "destructive", title: "Sign In Failed", description: "Unable to verify account." });
        throw new Error("Unable to verify account.");
      }

      if (!firestore) {
        await signOut(auth);
        toast({ variant: "destructive", title: "Sign In Failed", description: "Service not available." });
        throw new Error("Service not available.");
      }

      let userDoc;
      try {
        userDoc = await withTimeout(getDoc(doc(firestore, 'users', uid)), PROFILE_TIMEOUT_MS, 'Profile read');
      } catch (e) {
        if (isPermissionDenied(e)) {
          await signOut(auth);
          setAuthError("Sign-in failed — please try again");
          toast({ variant: "destructive", title: "Sign In Failed", description: "Please try again" });
          throw new Error("Sign-in failed — please try again");
        }
        if (isTimeoutError(e)) {
          await signOut(auth);
          setAuthError("Sign-in failed — please try again");
          toast({ variant: "destructive", title: "Sign In Failed", description: "Request timed out. Please try again." });
          throw new Error("Request timed out. Please try again.");
        }
        throw e;
      }

      if (!userDoc.exists()) {
        await signOut(auth);
        setAuthError(UNRECOGNIZED_ACCOUNT_MSG);
        toast({ variant: "destructive", title: "Access Denied", description: UNRECOGNIZED_ACCOUNT_MSG });
        throw new Error(UNRECOGNIZED_ACCOUNT_MSG);
      }

      const data = userDoc.data();
      if (data?.disabled === true || data?.deleted === true) {
        await signOut(auth);
        setAuthError(DISABLED_ACCOUNT_MSG);
        toast({ variant: "destructive", title: "Access Denied", description: DISABLED_ACCOUNT_MSG });
        throw new Error(DISABLED_ACCOUNT_MSG);
      }

      const normalized = normalizeRole(data?.role as string | undefined);
      if (!normalized) {
        await signOut(auth);
        setAuthError(UNRECOGNIZED_ACCOUNT_MSG);
        toast({ variant: "destructive", title: "Access Denied", description: UNRECOGNIZED_ACCOUNT_MSG });
        throw new Error(UNRECOGNIZED_ACCOUNT_MSG);
      }

      const synced = await syncSessionCookie(false);
      if (!synced) {
        await signOut(auth).catch(() => {});
        clearTabSessionSynced();
        setAuthError('Sign-in failed — please try again');
        throw new Error('Sign-in failed — please try again');
      }
    } catch (error: unknown) {
      const errCode = (error as { code?: string })?.code || '';
      if (errCode === 'auth/wrong-password' || errCode === 'auth/invalid-credential' || errCode === 'auth/user-not-found') {
        void fetch('/api/rate-limit/check', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ type: 'login_failed', identifier: email }),
        }).catch(() => {});
      }
      if (error instanceof Error && (error.message.includes('Too many') || error.message.includes('Please wait'))) {
        toast({ variant: "destructive", title: "Too Many Attempts", description: "Too many attempts. Please wait a moment and try again." });
        setIsLoading(false);
        throw error;
      }
      if (error instanceof Error && (
        error.message.includes('Access Denied') ||
        error.message.includes('Account not recognized') ||
        error.message.includes('has been disabled') ||
        error.message.includes('Sign-in failed') ||
        error.message.includes('Request timed out')
      )) {
        setIsLoading(false);
        throw error;
      }
      if (error instanceof Error && error.message.includes('Unable to verify')) {
        setIsLoading(false);
        throw error;
      }
      if (isPermissionDenied(error)) {
        setAuthError("Sign-in failed — please try again");
        setIsLoading(false);
        toast({ variant: "destructive", title: "Sign In Failed", description: "Please try again" });
        throw new Error("Sign-in failed — please try again");
      }
      if (isTimeoutError(error)) {
        setAuthError("Sign-in failed — please try again");
        setIsLoading(false);
        toast({ variant: "destructive", title: "Sign In Failed", description: "Request timed out. Please try again." });
        throw new Error("Request timed out. Please try again.");
      }
      const mapped = mapFirebaseAuthError(error, 'login');
      toast({ variant: "destructive", title: mapped.title, description: mapped.message });
      setIsLoading(false);
      throw new Error(mapped.message);
    }
  };

  const logout = async () => {
    if (!auth) return;
    setAuthError(null);
    clearTabSessionSynced();
    lastSyncedTokenRef.current = null;
    if (authTimeoutRef.current) {
      clearTimeout(authTimeoutRef.current);
      authTimeoutRef.current = null;
    }
    try {
      const token = await auth.currentUser?.getIdToken().catch(() => null);
      await fetch('/api/auth/logout', {
        method: 'POST',
        credentials: 'same-origin',
        ...(token ? { headers: { Authorization: `Bearer ${token}` } } : {}),
      });
    } catch {
      // server-side logout best-effort
    }
    try {
      await signOut(auth);
    } catch {
      // ensure cleanup runs even if signOut fails
    }
    setUser(null);
    setIsLoading(false);
    lastFetchedUid.current = null;
    fetchInProgress.current = false;
    fetchInProgressUid.current = null;
  };

  const updateAvatar = async (avatar: string) => {
    if (user && firestore) {
      const userRef = doc(firestore, 'users', user.id);
      await updateDoc(userRef, { avatar }).catch(error => {
        const permissionError = new FirestorePermissionError({
          path: userRef.path,
          operation: 'update',
          requestResourceData: { avatar },
        });
        errorEmitter.emit('permission-error', permissionError);
        throw error;
      });
      setUser(prevUser => prevUser ? { ...prevUser, avatar } : null);
    }
  };

  const updateProfile = async (data: { name?: string; avatar?: string }) => {
    if (user && firestore) {
      const userRef = doc(firestore, 'users', user.id);
      const updateData: Record<string, unknown> = {};
      if (data.name !== undefined) updateData.name = data.name;
      if (data.avatar !== undefined) updateData.avatar = data.avatar;
      await updateDoc(userRef, updateData);
      setUser(prev => prev ? { ...prev, ...data } : null);
    }
  };

  const refreshUser = useCallback(async () => {
    const uid = auth?.currentUser?.uid;
    if (!uid || !firestore) return;
    lastFetchedUid.current = null;
    fetchInProgress.current = false;
    fetchInProgressUid.current = null;
    await fetchUserDocument(uid);
  }, [auth, firestore, fetchUserDocument]);

  const contextValue = useMemo(() => ({
    user,
    isAuthenticated: !!user,
    isLoading,
    authError,
    clearAuthError,
    login,
    logout,
    updateAvatar,
    updateProfile,
    refreshUser,
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }), [user, isLoading, authError, clearAuthError, refreshUser]);

  return (
    <AuthContext.Provider value={contextValue}>
      {children}
    </AuthContext.Provider>
  );
};
