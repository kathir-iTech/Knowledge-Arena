'use client';

import React, { useState, useEffect, useCallback } from 'react';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Switch } from '@/components/ui/switch';
import { Save, AlertTriangle, Building2, Clock, DownloadCloud, Trash2, Shield, BrainCircuit, MessageSquare, Palette, Info } from 'lucide-react';
import { useToast } from '@/hooks/use-toast';
import { useAuth } from '@/hooks/useAuth';
import { useFirebase } from '@/firebase';
import { Skeleton } from '@/components/ui/skeleton';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { Badge } from '@/components/ui/badge';
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip';
import { getAvailableModels, getRecommendedModel, resolveModel } from '@/config/gemini-models';
import { useTheme, isValidThemeMode } from '@/components/ThemeProvider';

interface PlatformSettings {
  institutionName: string;
  institutionLogo: string;
  theme: string;
  workspaceName: string;
  auth: {
    allowCommanderSelfRegistration: boolean;
    allowGladiatorRegistration: boolean;
  };
  battle: {
    questionTimerDefault: number;
    maxQuestions: number;
    defaultDifficulty: string;
    autoEndBattle: boolean;
  };
  ai: {
    enabled: boolean;
    spacedRepetitionEnabled: boolean;
    defaultModel: string;
    maxPdfSize: number;
  };
  messaging: {
    enableAnnouncements: boolean;
    enableChat: boolean;
  };
  exportPreferences: {
    includeStudentNames: boolean;
    includeScores: boolean;
    includeTimestamps: boolean;
  };
}

const defaultSettings: PlatformSettings = {
  institutionName: '',
  institutionLogo: '',
  theme: 'system',
  workspaceName: 'Quorena',
  auth: {
    allowCommanderSelfRegistration: false,
    allowGladiatorRegistration: false,
  },
  battle: {
    questionTimerDefault: 30,
    maxQuestions: 50,
    defaultDifficulty: 'medium',
    autoEndBattle: false,
  },
  ai: {
    enabled: true,
    spacedRepetitionEnabled: true,
    defaultModel: getRecommendedModel().id,
    maxPdfSize: 10,
  },
  messaging: {
    enableAnnouncements: true,
    enableChat: true,
  },
  exportPreferences: {
    includeStudentNames: true,
    includeScores: true,
    includeTimestamps: true,
  },
};

export default function ExecutiveSettingsPage() {
  const { user } = useAuth();
  const { auth } = useFirebase();
  const { toast } = useToast();
  const { setTheme } = useTheme();
  const [settings, setSettings] = useState<PlatformSettings>(defaultSettings);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [exportingKey, setExportingKey] = useState<string | null>(null);
  const [showDangerDialog, setShowDangerDialog] = useState(false);
  const [activeTab, setActiveTab] = useState('general');

  const getToken = useCallback(async (): Promise<string> => {
    if (auth?.currentUser) {
      return await auth.currentUser.getIdToken();
    }
    for (let i = 0; i < 10; i++) {
      await new Promise(r => setTimeout(r, 300));
      if (auth?.currentUser) {
        return await auth.currentUser.getIdToken();
      }
    }
    throw new Error('Not authenticated');
  }, [auth]);

  const fetchSettings = useCallback(async () => {
    try {
      const token = await getToken();
      const res = await fetch('/api/executive/settings', {
        headers: { Authorization: `Bearer ${token}` },
      });
      if (!res.ok) throw new Error('Failed to fetch');
      const data = await res.json();
      if (data.settings) {
        const fetched = data.settings;
        const resolvedTheme = typeof fetched.theme === 'string' ? fetched.theme : defaultSettings.theme;
        setSettings({
          institutionName: typeof fetched.institutionName === 'string' ? fetched.institutionName : defaultSettings.institutionName,
          institutionLogo: typeof fetched.institutionLogo === 'string' ? fetched.institutionLogo : defaultSettings.institutionLogo,
          theme: resolvedTheme,
          workspaceName: typeof fetched.workspaceName === 'string' ? fetched.workspaceName : defaultSettings.workspaceName,
          auth: {
            allowCommanderSelfRegistration: fetched.auth?.allowCommanderSelfRegistration ?? defaultSettings.auth.allowCommanderSelfRegistration,
            allowGladiatorRegistration: fetched.auth?.allowGladiatorRegistration ?? defaultSettings.auth.allowGladiatorRegistration,
          },
          battle: {
            questionTimerDefault: fetched.battle?.questionTimerDefault ?? defaultSettings.battle.questionTimerDefault,
            maxQuestions: fetched.battle?.maxQuestions ?? defaultSettings.battle.maxQuestions,
            defaultDifficulty: fetched.battle?.defaultDifficulty ?? defaultSettings.battle.defaultDifficulty,
            autoEndBattle: fetched.battle?.autoEndBattle ?? defaultSettings.battle.autoEndBattle,
          },
          ai: {
            enabled: fetched.ai?.enabled ?? defaultSettings.ai.enabled,
            spacedRepetitionEnabled: fetched.ai?.spacedRepetitionEnabled ?? defaultSettings.ai.spacedRepetitionEnabled,
            defaultModel: resolveModel(fetched.ai?.defaultModel),
            maxPdfSize: fetched.ai?.maxPdfSize ?? defaultSettings.ai.maxPdfSize,
          },
          messaging: {
            enableAnnouncements: fetched.messaging?.enableAnnouncements ?? defaultSettings.messaging.enableAnnouncements,
            enableChat: fetched.messaging?.enableChat ?? defaultSettings.messaging.enableChat,
          },
          exportPreferences: {
            includeStudentNames: fetched.exportPreferences?.includeStudentNames ?? defaultSettings.exportPreferences.includeStudentNames,
            includeScores: fetched.exportPreferences?.includeScores ?? defaultSettings.exportPreferences.includeScores,
            includeTimestamps: fetched.exportPreferences?.includeTimestamps ?? defaultSettings.exportPreferences.includeTimestamps,
          },
        });
        if (isValidThemeMode(resolvedTheme)) {
          setTheme(resolvedTheme);
        }
      }
    } catch {
      toast({ variant: 'destructive', title: 'Error', description: 'Failed to load settings.' });
    } finally {
      setLoading(false);
    }
  }, [toast, getToken, setTheme]);

  useEffect(() => {
    if (user) fetchSettings();
  }, [user, fetchSettings]);

  const handleSave = async () => {
    setSaving(true);
    try {
      const token = await getToken();
      const res = await fetch('/api/executive/settings', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ settings }),
      });
      if (!res.ok) throw new Error('Failed to save');
      if (isValidThemeMode(settings.theme)) {
        setTheme(settings.theme);
      }
      toast({ title: 'Settings Saved', description: 'Platform settings have been updated.' });
    } catch {
      toast({ variant: 'destructive', title: 'Error', description: 'Failed to save settings.' });
    } finally {
      setSaving(false);
    }
  };

  const handleReset = async () => {
    setShowDangerDialog(false);
    try {
      const token = await getToken();
      setSettings(defaultSettings);
      await fetch('/api/executive/settings', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ settings: defaultSettings }),
      });
      toast({ title: 'Settings Reset', description: 'Platform settings have been reset to defaults.' });
    } catch {
      toast({ variant: 'destructive', title: 'Error', description: 'Reset failed.' });
    }
  };

  const handleServerExport = async (
    type: 'users' | 'questions' | 'battles' | 'audit-logs' | 'analytics',
    format: 'csv' | 'json',
    deidentified = false,
  ) => {
    const key = `${type}:${format}:${deidentified ? 'anon' : 'std'}`;
    if (exportingKey) return;
    setExportingKey(key);
    try {
      const token = await getToken();
      const params = new URLSearchParams({ type, format });
      if (deidentified) params.set('mode', 'deidentified');
      const res = await fetch(`/api/executive/export?${params.toString()}`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({} as { error?: string }));
        throw new Error(err.error || `Export failed (${res.status})`);
      }
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const disp = res.headers.get('Content-Disposition');
      const match = disp ? /filename="([^"]+)"/i.exec(disp) : null;
      const filename = match?.[1] || `${type}${deidentified ? '-deidentified' : ''}-export.${format}`;
      const a = document.createElement('a');
      a.href = url;
      a.download = filename;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      toast({ title: 'Export Complete', description: `Downloaded ${filename}` });
    } catch (e) {
      toast({
        variant: 'destructive',
        title: 'Export failed',
        description: e instanceof Error ? e.message : 'Unable to export dataset.',
      });
    } finally {
      setExportingKey(null);
    }
  };

  if (loading) {
    return (
      <div className="page-container animate-in space-y-6">
        <div className="space-y-1.5">
          <Skeleton className="h-10 w-44" />
          <Skeleton className="h-4 w-72 max-w-full" />
        </div>
        <Skeleton className="h-11 w-full sm:w-40 rounded-[12px]" />
        <Skeleton className="h-10 w-full sm:w-auto rounded-[10px]" />
        <Skeleton className="h-80 w-full" />
        <Skeleton className="h-36 w-full" />
      </div>
    );
  }

  return (
    <div className="page-container animate-in space-y-6 safe-bottom">
      <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-3">
        <div className="space-y-1.5">
          <h1 className="text-page-title font-headline tracking-tight">Settings</h1>
          <p className="text-base text-muted-foreground">Platform configuration and preferences.</p>
        </div>
        <Button onClick={handleSave} disabled={saving} className="w-full sm:w-auto">
          <Save className="w-4 h-4 mr-2" />
          {saving ? 'Saving...' : 'Save Changes'}
        </Button>
      </div>

      <Tabs value={activeTab} onValueChange={setActiveTab}>
        <TabsList className="w-full h-auto grid grid-cols-2 sm:grid-cols-3 lg:inline-flex lg:w-auto gap-1 p-1">
          <TabsTrigger value="general" className="gap-1.5 justify-center min-h-10 lg:min-h-8"><Palette className="w-4 h-4 shrink-0" /> General</TabsTrigger>
          <TabsTrigger value="auth" className="gap-1.5 justify-center min-h-10 lg:min-h-8"><Shield className="w-4 h-4 shrink-0" /> Authentication</TabsTrigger>
          <TabsTrigger value="battle" className="gap-1.5 justify-center min-h-10 lg:min-h-8"><Clock className="w-4 h-4 shrink-0" /> Battle</TabsTrigger>
          <TabsTrigger value="ai" className="gap-1.5 justify-center min-h-10 lg:min-h-8"><BrainCircuit className="w-4 h-4 shrink-0" /> AI</TabsTrigger>
          <TabsTrigger value="messaging" className="gap-1.5 justify-center min-h-10 lg:min-h-8"><MessageSquare className="w-4 h-4 shrink-0" /> Messaging</TabsTrigger>
          <TabsTrigger value="export" className="gap-1.5 justify-center min-h-10 lg:min-h-8"><DownloadCloud className="w-4 h-4 shrink-0" /> Export</TabsTrigger>
        </TabsList>

        <TabsContent value="general" className="space-y-6 mt-6">
          <Card>
            <CardHeader>
              <CardTitle className="flex items-center gap-2 text-lg">
                <Building2 className="w-5 h-5 text-primary" />
                Institution
              </CardTitle>
            </CardHeader>
            <CardContent className="space-y-4">
              <div className="space-y-2">
                <Label htmlFor="workspaceName">Workspace Name</Label>
                <Input id="workspaceName" value={settings.workspaceName} onChange={e => setSettings({ ...settings, workspaceName: e.target.value })} placeholder="Quorena" />
              </div>
              <div className="space-y-2">
                <Label htmlFor="institutionName">Institution Name</Label>
                <Input id="institutionName" value={settings.institutionName} onChange={e => setSettings({ ...settings, institutionName: e.target.value })} placeholder="e.g. Springfield University" />
              </div>
              <div className="space-y-2">
                <Label htmlFor="institutionLogo">Institution Logo URL</Label>
                <Input id="institutionLogo" value={settings.institutionLogo} onChange={e => setSettings({ ...settings, institutionLogo: e.target.value })} placeholder="https://example.com/logo.png" />
              </div>
              <div className="space-y-2">
                <Label htmlFor="theme">Theme</Label>
                <Select value={settings.theme} onValueChange={v => { setSettings({ ...settings, theme: v }); if (isValidThemeMode(v)) setTheme(v); }}>
                  <SelectTrigger><SelectValue /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value="system">System</SelectItem>
                    <SelectItem value="light">Light</SelectItem>
                    <SelectItem value="dark">Dark</SelectItem>
                  </SelectContent>
                </Select>
              </div>
            </CardContent>
          </Card>
        </TabsContent>

        <TabsContent value="auth" className="space-y-6 mt-6">
          <Card>
            <CardHeader>
              <CardTitle className="flex items-center gap-2 text-lg">
                <Shield className="w-5 h-5 text-primary" />
                Authentication
              </CardTitle>
            </CardHeader>
            <CardContent className="space-y-3">
              <div className="flex items-center justify-between p-2.5 -mx-2.5 rounded-[10px] hover:bg-muted/30 transition-colors duration-300 ease-out">
                <div><Label>Allow Commander Self-Registration</Label><p className="text-xs text-muted-foreground">Commanders can create their own accounts.</p></div>
                <Switch checked={settings.auth.allowCommanderSelfRegistration} onCheckedChange={c => setSettings({ ...settings, auth: { ...settings.auth, allowCommanderSelfRegistration: c } })} />
              </div>
              <div className="flex items-center justify-between gap-4 p-2.5 -mx-2.5 rounded-[10px] hover:bg-muted/30 transition-colors duration-300 ease-out">
                <div>
                  <Label htmlFor="allowGladiatorRegistration">Allow Gladiator Self-Registration</Label>
                  <p className="text-xs text-muted-foreground">
                    Disabled by default for Dedicated Credentials provisioning. Executives and Commanders provision student accounts directly.
                  </p>
                </div>
                <Switch
                  id="allowGladiatorRegistration"
                  checked={settings.auth.allowGladiatorRegistration}
                  onCheckedChange={c => setSettings({ ...settings, auth: { ...settings.auth, allowGladiatorRegistration: c } })}
                />
              </div>
            </CardContent>
          </Card>
        </TabsContent>

        <TabsContent value="battle" className="space-y-6 mt-6">
          <Card>
            <CardHeader>
              <CardTitle className="flex items-center gap-2 text-lg">
                <Clock className="w-5 h-5 text-primary" />
                Battle Defaults
              </CardTitle>
            </CardHeader>
            <CardContent className="space-y-4">
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
                <div className="space-y-2">
                  <Label htmlFor="questionTimer">Question Timer (seconds)</Label>
                  <Input id="questionTimer" type="number" min={5} max={300} value={settings.battle.questionTimerDefault} onChange={e => setSettings({ ...settings, battle: { ...settings.battle, questionTimerDefault: parseInt(e.target.value) || 30 } })} />
                </div>
                <div className="space-y-2">
                  <Label htmlFor="maxQuestions">Maximum Questions</Label>
                  <Input id="maxQuestions" type="number" min={1} max={200} value={settings.battle.maxQuestions} onChange={e => setSettings({ ...settings, battle: { ...settings.battle, maxQuestions: parseInt(e.target.value) || 50 } })} />
                </div>
                <div className="space-y-2">
                  <Label htmlFor="defaultDifficulty">Default Difficulty</Label>
                  <Select value={settings.battle.defaultDifficulty} onValueChange={v => setSettings({ ...settings, battle: { ...settings.battle, defaultDifficulty: v } })}>
                    <SelectTrigger><SelectValue /></SelectTrigger>
                    <SelectContent>
                      <SelectItem value="easy">Easy</SelectItem>
                      <SelectItem value="medium">Medium</SelectItem>
                      <SelectItem value="hard">Hard</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
              </div>
              <div className="flex items-center justify-between p-2.5 -mx-2.5 rounded-[10px] hover:bg-muted/30 transition-colors duration-300 ease-out">
                <div><Label>Auto-End Battle</Label><p className="text-xs text-muted-foreground">Automatically end battles when all participants finish.</p></div>
                <Switch checked={settings.battle.autoEndBattle} onCheckedChange={c => setSettings({ ...settings, battle: { ...settings.battle, autoEndBattle: c } })} />
              </div>
            </CardContent>
          </Card>
        </TabsContent>

        <TabsContent value="ai" className="space-y-6 mt-6">
          <Card>
            <CardHeader>
              <CardTitle className="flex items-center gap-2 text-lg">
                <BrainCircuit className="w-5 h-5 text-primary" />
                AI Services
              </CardTitle>
            </CardHeader>
            <CardContent className="space-y-4">
              <div className="flex items-center justify-between gap-4 p-2.5 -mx-2.5 rounded-[10px] hover:bg-muted/30 transition-colors duration-300 ease-out">
                <div>
                  <Label htmlFor="aiEnabled">Enable AI</Label>
                  <p className="text-xs text-muted-foreground">Allow AI-powered question generation and analysis.</p>
                </div>
                <Switch id="aiEnabled" checked={settings.ai.enabled} onCheckedChange={c => setSettings({ ...settings, ai: { ...settings.ai, enabled: c } })} />
              </div>
              <div className="flex items-center justify-between gap-4 p-2.5 -mx-2.5 rounded-[10px] hover:bg-muted/30 transition-colors duration-300 ease-out">
                <div>
                  <Label htmlFor="spacedRepetitionEnabled">Nightly Spaced-Repetition Practice Bot</Label>
                  <p className="text-xs text-muted-foreground">Automatically generate zero-AI-quota daily practice arenas from the question bank targeting recent gladiator weak areas.</p>
                </div>
                <Switch
                  id="spacedRepetitionEnabled"
                  checked={settings.ai.spacedRepetitionEnabled}
                  onCheckedChange={c => setSettings({ ...settings, ai: { ...settings.ai, spacedRepetitionEnabled: c } })}
                />
              </div>
              <div className="space-y-2">
                <div className="flex items-center gap-2">
                  <Label htmlFor="aiModel">Default AI Model</Label>
                  <TooltipProvider>
                    <Tooltip>
                      <TooltipTrigger type="button">
                        <Info className="w-3.5 h-3.5 text-muted-foreground" />
                      </TooltipTrigger>
                      <TooltipContent side="right" className="max-w-64">
                        <p className="text-xs">Select the Gemini model used for AI-powered question generation and analysis. Models retiring October 2026 will continue working until then.</p>
                      </TooltipContent>
                    </Tooltip>
                  </TooltipProvider>
                </div>
                <Select value={settings.ai.defaultModel} onValueChange={v => setSettings({ ...settings, ai: { ...settings.ai, defaultModel: v } })}>
                  <SelectTrigger><SelectValue /></SelectTrigger>
                  <SelectContent>
                    {getAvailableModels().map(model => (
                      <SelectItem key={model.id} value={model.id} title={model.bestFor}>
                        <div className="flex flex-col gap-0.5 py-0.5">
                          <div className="flex items-center gap-2 flex-wrap">
                            <span className="text-sm font-medium">{model.displayName}</span>
                            {model.recommended && (
                              <Badge variant="default" className="text-[10px] px-1.5 py-0 h-4 leading-none">Recommended</Badge>
                            )}
                            {model.badges.map(badge => (
                              <Badge key={badge} variant="outline" className="text-[10px] px-1.5 py-0 h-4 leading-none font-normal">{badge}</Badge>
                            ))}
                          </div>
                          <p className="text-xs text-muted-foreground leading-tight">{model.description}</p>
                        </div>
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              <div className="space-y-2">
                <Label htmlFor="maxPdfSize">Max PDF Size (MB)</Label>
                <Input id="maxPdfSize" type="number" min={1} max={50} value={settings.ai.maxPdfSize} onChange={e => setSettings({ ...settings, ai: { ...settings.ai, maxPdfSize: parseInt(e.target.value) || 10 } })} />
              </div>
            </CardContent>
          </Card>
        </TabsContent>

        <TabsContent value="messaging" className="space-y-6 mt-6">
          <Card>
            <CardHeader>
              <CardTitle className="flex items-center gap-2 text-lg">
                <MessageSquare className="w-5 h-5 text-primary" />
                Messaging
              </CardTitle>
            </CardHeader>
            <CardContent className="space-y-4">
              <div className="flex items-center justify-between p-2.5 -mx-2.5 rounded-[10px] hover:bg-muted/30 transition-colors duration-300 ease-out">
                <div><Label>Enable Announcements</Label><p className="text-xs text-muted-foreground">Allow sending broadcast announcements.</p></div>
                <Switch checked={settings.messaging.enableAnnouncements} onCheckedChange={c => setSettings({ ...settings, messaging: { ...settings.messaging, enableAnnouncements: c } })} />
              </div>
              <div className="flex items-center justify-between p-2.5 -mx-2.5 rounded-[10px] hover:bg-muted/30 transition-colors duration-300 ease-out">
                <div><Label>Enable Chat</Label><p className="text-xs text-muted-foreground">Allow commanders and gladiators to send messages.</p></div>
                <Switch checked={settings.messaging.enableChat} onCheckedChange={c => setSettings({ ...settings, messaging: { ...settings.messaging, enableChat: c } })} />
              </div>
            </CardContent>
          </Card>
        </TabsContent>

        <TabsContent value="export" className="space-y-6 mt-6">
          <Card>
            <CardHeader>
              <CardTitle className="flex items-center gap-2 text-lg">
                <DownloadCloud className="w-5 h-5 text-primary" />
                Export Preferences
              </CardTitle>
            </CardHeader>
            <CardContent className="space-y-4">
              <div className="flex items-center justify-between p-2.5 -mx-2.5 rounded-[10px] hover:bg-muted/30 transition-colors duration-300 ease-out">
                <div><Label>Include Student Names</Label><p className="text-xs text-muted-foreground">Include student names in exported reports.</p></div>
                <Switch checked={settings.exportPreferences.includeStudentNames} onCheckedChange={c => setSettings({ ...settings, exportPreferences: { ...settings.exportPreferences, includeStudentNames: c } })} />
              </div>
              <div className="flex items-center justify-between p-2.5 -mx-2.5 rounded-[10px] hover:bg-muted/30 transition-colors duration-300 ease-out">
                <div><Label>Include Scores</Label><p className="text-xs text-muted-foreground">Include scores in exported reports.</p></div>
                <Switch checked={settings.exportPreferences.includeScores} onCheckedChange={c => setSettings({ ...settings, exportPreferences: { ...settings.exportPreferences, includeScores: c } })} />
              </div>
              <div className="flex items-center justify-between p-2.5 -mx-2.5 rounded-[10px] hover:bg-muted/30 transition-colors duration-300 ease-out">
                <div><Label>Include Timestamps</Label><p className="text-xs text-muted-foreground">Include timestamps in exported reports.</p></div>
                <Switch checked={settings.exportPreferences.includeTimestamps} onCheckedChange={c => setSettings({ ...settings, exportPreferences: { ...settings.exportPreferences, includeTimestamps: c } })} />
              </div>
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle className="flex items-center gap-2 text-lg">
                <DownloadCloud className="w-5 h-5 text-primary" />
                Allowlisted Data Exports
              </CardTitle>
              <p className="text-xs text-muted-foreground">
                Downloads strictly allowlisted fields scoped to your institution domain (when configured).
              </p>
            </CardHeader>
            <CardContent className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
              {([
                { type: 'users', label: 'Users', canDeidentify: true },
                { type: 'questions', label: 'Question Bank', canDeidentify: true },
                { type: 'battles', label: 'Battles', canDeidentify: true },
                { type: 'audit-logs', label: 'Audit Logs', canDeidentify: true },
                { type: 'analytics', label: 'Analytics Snapshot', canDeidentify: true },
              ] as const).map((item) => (
                <div key={item.type} className="rounded-[10px] border border-border/50 bg-muted/20 p-3 space-y-2">
                  <p className="text-sm font-medium">{item.label}</p>
                  <div className="flex flex-wrap gap-1.5">
                    <Button
                      variant="outline"
                      size="sm"
                      disabled={exportingKey !== null}
                      onClick={() => void handleServerExport(item.type, 'csv', false)}
                    >
                      CSV
                    </Button>
                    <Button
                      variant="outline"
                      size="sm"
                      disabled={exportingKey !== null}
                      onClick={() => void handleServerExport(item.type, 'json', false)}
                    >
                      JSON
                    </Button>
                    {item.canDeidentify && (
                      <Button
                        variant="secondary"
                        size="sm"
                        disabled={exportingKey !== null}
                        onClick={() => void handleServerExport(item.type, 'csv', true)}
                      >
                        De-id CSV
                      </Button>
                    )}
                  </div>
                </div>
              ))}
            </CardContent>
          </Card>
        </TabsContent>
      </Tabs>

      <Card className="border-destructive/30">
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-lg text-destructive">
            <AlertTriangle className="w-5 h-5" />
            Danger Zone
          </CardTitle>
        </CardHeader>
        <CardContent className="space-y-3">
          <p className="text-sm text-muted-foreground">Resetting will clear all settings back to defaults. This action cannot be undone.</p>
          <Button variant="destructive" onClick={() => setShowDangerDialog(true)}>
            <Trash2 className="w-4 h-4 mr-2" />
            Reset All Settings
          </Button>
        </CardContent>
      </Card>

      <AlertDialog open={showDangerDialog} onOpenChange={setShowDangerDialog}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Are you sure?</AlertDialogTitle>
            <AlertDialogDescription>This will reset all platform settings to their defaults. This action cannot be undone.</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction onClick={handleReset} className="bg-destructive hover:bg-destructive/90">Confirm Reset</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
