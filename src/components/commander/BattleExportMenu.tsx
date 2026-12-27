'use client';

import React, { useState } from 'react';
import { Download, FileArchive, FileCode2, FileSpreadsheet, Loader2, ShieldCheck } from 'lucide-react';
import { useFirebase } from '@/firebase';
import { useToast } from '@/hooks/use-toast';
import { Button } from '@/components/ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';

export interface BattleExportMenuProps {
  quizId: string;
  className?: string;
}

type ExportFormatKey = 'moodle-xml' | 'qti12' | 'gradebook-csv' | 'gradebook-deidentified';

interface ExportOption {
  key: ExportFormatKey;
  label: string;
  query: string;
  fallbackFilename: (quizId: string) => string;
  successTitle: string;
  icon: React.ComponentType<{ className?: string }>;
}

const EXPORT_OPTIONS: readonly ExportOption[] = [
  {
    key: 'moodle-xml',
    label: 'Moodle XML (.xml)',
    query: 'format=moodle-xml',
    fallbackFilename: (quizId) => `battle-${quizId}-moodle.xml`,
    successTitle: 'Moodle XML exported',
    icon: FileCode2,
  },
  {
    key: 'qti12',
    label: 'Canvas / QTI 1.2 (.zip)',
    query: 'format=qti12',
    fallbackFilename: (quizId) => `battle-${quizId}-qti12.zip`,
    successTitle: 'QTI 1.2 package exported',
    icon: FileArchive,
  },
  {
    key: 'gradebook-csv',
    label: 'Gradebook CSV (.csv)',
    query: 'format=gradebook-csv',
    fallbackFilename: (quizId) => `battle-${quizId}-gradebook.csv`,
    successTitle: 'Gradebook CSV exported',
    icon: FileSpreadsheet,
  },
  {
    key: 'gradebook-deidentified',
    label: 'De-identified CSV (.csv)',
    query: 'format=gradebook-csv&deidentified=1',
    fallbackFilename: (quizId) => `battle-${quizId}-gradebook-deidentified.csv`,
    successTitle: 'De-identified CSV exported',
    icon: ShieldCheck,
  },
];

function extractFilename(contentDisposition: string | null, fallback: string): string {
  if (!contentDisposition) return fallback;
  const match = /filename="([^"]+)"/i.exec(contentDisposition);
  return match?.[1] ? match[1] : fallback;
}

export function BattleExportMenu({ quizId, className }: BattleExportMenuProps) {
  const { auth } = useFirebase();
  const { toast } = useToast();
  const [downloading, setDownloading] = useState<ExportFormatKey | null>(null);

  const handleDownload = async (option: ExportOption) => {
    if (downloading) return;
    setDownloading(option.key);
    try {
      const token = await auth.currentUser?.getIdToken();
      if (!token) {
        throw new Error('Please sign in again before exporting.');
      }

      const res = await fetch(`/api/battle/${encodeURIComponent(quizId)}/export?${option.query}`, {
        headers: {
          Authorization: `Bearer ${token}`,
        },
      });

      if (!res.ok) {
        const errBody = await res.json().catch(() => ({} as { error?: string }));
        throw new Error(errBody.error || `Export failed (${res.status})`);
      }

      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const filename = extractFilename(
        res.headers.get('Content-Disposition'),
        option.fallbackFilename(quizId),
      );
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = filename;
      anchor.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);

      toast({
        title: option.successTitle,
        description: `Downloaded ${filename}`,
      });
    } catch (err) {
      toast({
        variant: 'destructive',
        title: 'Export failed',
        description: err instanceof Error ? err.message : 'Unable to export battle data.',
      });
    } finally {
      setDownloading(null);
    }
  };

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          variant="outline"
          size="sm"
          className={className}
          disabled={downloading !== null}
        >
          {downloading ? (
            <Loader2 className="mr-2 h-4 w-4 animate-spin" />
          ) : (
            <Download className="mr-2 h-4 w-4" />
          )}
          Export LMS
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-56">
        <DropdownMenuLabel>Export formats</DropdownMenuLabel>
        <DropdownMenuSeparator />
        {EXPORT_OPTIONS.map((option) => {
          const Icon = option.icon;
          const isActive = downloading === option.key;
          return (
            <DropdownMenuItem
              key={option.key}
              disabled={downloading !== null}
              onSelect={() => {
                void handleDownload(option);
              }}
            >
              {isActive ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : (
                <Icon className="h-4 w-4" />
              )}
              <span>{option.label}</span>
            </DropdownMenuItem>
          );
        })}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
