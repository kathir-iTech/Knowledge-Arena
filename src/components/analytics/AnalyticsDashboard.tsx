'use client';

import React, { useCallback, useEffect, useState, Suspense } from 'react';
import dynamic from 'next/dynamic';
import { useAuth } from '@/hooks/useAuth';
import { useAnalytics } from '@/hooks/useAnalytics';
import { QuizOverviewCards } from './QuizOverviewCards';
import { StudentAnalyticsSection } from './StudentAnalyticsSection';
import { QuestionAnalyticsSection } from './QuestionAnalyticsSection';
import { QuizAnalyticsSection } from './QuizAnalyticsSection';
import { SystemInsightsSection } from './SystemInsightsSection';
import { CommanderPerformanceTable } from './CommanderPerformanceTable';
import { DifficultyCalibrationTable } from './DifficultyCalibrationTable';
import { AiInsightsSummaryPanel } from '@/components/ai/AiInsightsSummaryPanel';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { LoadingScreen } from '@/components/LoadingScreen';
import { RefreshCw, Download, FileText, BarChart3, Users, MessageSquare, Swords } from 'lucide-react';
import {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuItem,
} from "@/components/ui/dropdown-menu";
import { exportAnalyticsCSV, exportAnalyticsHTML, type ExportPreferences } from '@/services/analytics.service';
import { useFirebase } from '@/firebase';
import { useToast } from '@/hooks/use-toast';

interface AnalyticsChartData {
  dailyBattles: { date: string; value: number }[];
  weeklyBattles: { date: string; value: number }[];
  monthlyUsers: { date: string; value: number }[];
  commanderActivity: { name: string; value: number }[];
  gladiatorParticipation: { date: string; value: number }[];
  categoryUsage: { name: string; value: number }[];
  aiUsage: { date: string; value: number }[];
  messageActivity: { date: string; value: number }[];
  summary: {
    totalBattles: number;
    totalUsers: number;
    totalCommanders: number;
    totalGladiators: number;
    totalQuestions: number;
    totalConversations: number;
  };
}

const defaultExportPrefs: ExportPreferences = {
  includeStudentNames: true,
  includeScores: true,
  includeTimestamps: true,
};

const AnalyticsCharts = dynamic(
  () => import('./AnalyticsCharts').then(m => ({ default: m.AnalyticsCharts })),
  { ssr: false, loading: () => <LoadingScreen /> }
);

export function AnalyticsDashboard() {
  const { user } = useAuth();
  const { auth } = useFirebase();
  const { toast } = useToast();
  const { data, isLoading, error, refetch } = useAnalytics(user?.id, user?.role);
  const [exportPrefs, setExportPrefs] = useState<ExportPreferences>(defaultExportPrefs);
  const [chartData, setChartData] = useState<AnalyticsChartData | null>(null);
  const [chartsLoading, setChartsLoading] = useState(true);
  const [chartsError, setChartsError] = useState<string | null>(null);
  const [serverExporting, setServerExporting] = useState(false);

  useEffect(() => {
    if (user?.role !== 'executive') return;
    auth.currentUser?.getIdToken()
      .then(token => {
        if (!token) return null;
        return fetch('/api/executive/settings', {
          headers: { Authorization: `Bearer ${token}` },
        });
      })
      .then(res => (res ? res.json() : null))
      .then(data => {
        if (data?.settings?.exportPreferences) {
          setExportPrefs(data.settings.exportPreferences);
        }
      })
      .catch(() => {});
  }, [user, auth]);

  const fetchCharts = useCallback(async () => {
    if (!user || user.role !== 'executive') return;
    try {
      setChartsLoading(true);
      setChartsError(null);
      const token = await auth.currentUser?.getIdToken();
      if (!token) {
        setChartsError('You are not signed in.');
        return;
      }
      const res = await fetch('/api/executive/analytics-data', {
        headers: { Authorization: `Bearer ${token}` },
      });
      if (res.ok) {
        const d = await res.json();
        setChartData(d);
      } else {
        const d = await res.json().catch(() => null);
        setChartsError(d?.error || 'Failed to load chart data.');
        setChartData(null);
      }
    } catch {
      setChartsError('Network error. Check your connection and try again.');
      setChartData(null);
    } finally {
      setChartsLoading(false);
    }
  }, [user, auth]);

  useEffect(() => {
    fetchCharts();
  }, [fetchCharts]);

  if (isLoading) return <LoadingScreen />;

  if (error) {
    return (
      <Card>
        <CardContent className="py-12 text-center">
          <p className="text-destructive mb-4 text-sm" role="alert">{error}</p>
          <Button onClick={refetch} variant="outline" size="sm"><RefreshCw className="h-4 w-4 mr-2" aria-hidden="true" /> Retry</Button>
        </CardContent>
      </Card>
    );
  }

  if (!data) return null;

  const handleExportCSV = () => {
    const csv = exportAnalyticsCSV(data, exportPrefs);
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'analytics-report.csv';
    a.click();
    URL.revokeObjectURL(url);
  };

  const handleExportHTML = () => {
    const html = exportAnalyticsHTML(data, exportPrefs);
    const blob = new Blob([html], { type: 'text/html;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'analytics-report.html';
    a.click();
    URL.revokeObjectURL(url);
  };

  const handleServerExport = async (type: 'users' | 'battles' | 'questions' | 'audit-logs', format: 'csv' | 'json', deidentified = false) => {
    if (serverExporting) return;
    setServerExporting(true);
    try {
      const token = await auth.currentUser?.getIdToken();
      if (!token) return;
      const params = new URLSearchParams({ type, format });
      if (deidentified) params.set('mode', 'deidentified');
      const res = await fetch(`/api/executive/export?${params.toString()}`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({} as { error?: string }));
        toast({
          variant: 'destructive',
          title: 'Export failed',
          description: err.error || `Unable to export ${type} (${res.status}).`,
        });
        return;
      }
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const disp = res.headers.get('Content-Disposition');
      const match = disp ? /filename="([^"]+)"/i.exec(disp) : null;
      const a = document.createElement('a');
      a.href = url;
      a.download = match?.[1] || `${type}${deidentified ? '-deidentified' : ''}-export.${format}`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      toast({ title: 'Export complete', description: `Downloaded ${a.download}` });
    } catch (e) {
      toast({
        variant: 'destructive',
        title: 'Export failed',
        description: e instanceof Error ? e.message : 'Unable to export data.',
      });
    } finally {
      setServerExporting(false);
    }
  };

  return (
    <div className="space-y-8 animate-in">
      <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4">
        <div className="space-y-1.5">
          <h1 className="text-page-title font-headline tracking-tight">Analytics</h1>
          <p className="text-base text-muted-foreground">
            Last updated: {new Date(data.fetchedAt).toLocaleString()}
          </p>
        </div>
        <div className="flex gap-2">
          <Button onClick={refetch} variant="outline" size="sm" aria-label="Refresh analytics data">
            <RefreshCw className="h-4 w-4 mr-1.5" />
            Refresh
          </Button>
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button variant="outline" size="sm" aria-label="Export options">
                <Download className="h-4 w-4 mr-1.5" />
                Export
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-56">
              <DropdownMenuItem onClick={handleExportCSV}>
                <Download className="w-4 h-4 mr-2" /> CSV
              </DropdownMenuItem>
              <DropdownMenuItem onClick={handleExportHTML}>
                <FileText className="w-4 h-4 mr-2" /> Report
              </DropdownMenuItem>
              {user?.role === 'executive' && (
                <>
                  <DropdownMenuItem disabled={serverExporting} onClick={() => void handleServerExport('users', 'csv', true)}>
                    <Download className="w-4 h-4 mr-2" /> Users De-id CSV
                  </DropdownMenuItem>
                  <DropdownMenuItem disabled={serverExporting} onClick={() => void handleServerExport('battles', 'csv', false)}>
                    <Download className="w-4 h-4 mr-2" /> Battles CSV
                  </DropdownMenuItem>
                  <DropdownMenuItem disabled={serverExporting} onClick={() => void handleServerExport('questions', 'csv', false)}>
                    <Download className="w-4 h-4 mr-2" /> Question Bank CSV
                  </DropdownMenuItem>
                  <DropdownMenuItem disabled={serverExporting} onClick={() => void handleServerExport('audit-logs', 'json', false)}>
                    <FileText className="w-4 h-4 mr-2" /> Audit Logs JSON
                  </DropdownMenuItem>
                </>
              )}
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </div>

      <Tabs defaultValue="overview" className="w-full">
        <TabsList className="w-full justify-start overflow-x-auto">
          <TabsTrigger value="overview">Overview</TabsTrigger>
          <TabsTrigger value="commander">Commander Performance</TabsTrigger>
          <TabsTrigger value="difficulty">Difficulty Calibration</TabsTrigger>
        </TabsList>

        <TabsContent value="overview" className="mt-6 space-y-8">
          <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-3">
            <MiniChartStat icon={Swords} label="Total Battles" value={chartData?.summary.totalBattles ?? 0} />
            <MiniChartStat icon={Users} label="Total Users" value={chartData?.summary.totalUsers ?? 0} />
            <MiniChartStat icon={Users} label="Commanders" value={chartData?.summary.totalCommanders ?? 0} />
            <MiniChartStat icon={Users} label="Gladiators" value={chartData?.summary.totalGladiators ?? 0} />
            <MiniChartStat icon={BarChart3} label="Questions" value={chartData?.summary.totalQuestions ?? 0} />
            <MiniChartStat icon={MessageSquare} label="Conversations" value={chartData?.summary.totalConversations ?? 0} />
          </div>

          <Suspense fallback={<LoadingScreen />}>
            <AnalyticsCharts chartData={chartData} chartsLoading={chartsLoading} chartsError={chartsError} />
          </Suspense>

          <QuizOverviewCards overview={data.overview} />
          <AiInsightsSummaryPanel />
          <SystemInsightsSection getToken={async () => auth.currentUser?.getIdToken() ?? null} />
          <StudentAnalyticsSection students={data.students} />
          <QuestionAnalyticsSection questions={data.questions} />
          <QuizAnalyticsSection quizzes={data.quizzes} />
        </TabsContent>

        <TabsContent value="commander" className="mt-6">
          <CommanderPerformanceTable />
        </TabsContent>

        <TabsContent value="difficulty" className="mt-6">
          <DifficultyCalibrationTable />
        </TabsContent>
      </Tabs>
    </div>
  );
}

function MiniChartStat({ icon: Icon, label, value }: { icon: React.ElementType; label: string; value: number }) {
  return (
    <Card>
      <CardContent className="p-3 flex items-center gap-2">
        <Icon className="w-4 h-4 text-muted-foreground shrink-0" />
        <div>
          <p className="text-lg font-bold leading-tight">{value}</p>
          <p className="text-[10px] text-muted-foreground">{label}</p>
        </div>
      </CardContent>
    </Card>
  );
}
