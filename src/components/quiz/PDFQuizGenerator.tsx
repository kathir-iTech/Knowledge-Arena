"use client";

import React, { useState, useRef, useEffect } from 'react';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Slider } from '@/components/ui/slider';
import { FileText, Loader2, Upload, X, Sparkles, AlertCircle, Key, RefreshCw, Check, Clock, ShieldAlert } from 'lucide-react';
import { cn } from '@/lib/utils';
import { prepareDocuments, PrepareError, formatCharCount, type PreparedDocument, type PrepareProgressEvent } from '@/lib/prepare-documents';
import { scanTextForPii, type PiiScanResult } from '@/lib/pii-scanner';
import type { ForgeTickOutput } from '@/ai/flows/generate-quiz-pdf-flow';
import { FORGE_JOB_TTL_MS } from '@/lib/constants';
import { useToast } from '@/hooks/use-toast';
import { useFirebase } from '@/firebase';
import { useAuth } from '@/hooks/useAuth';
import { useAiReadinessStatus } from '@/hooks/useAiReadinessStatus';

interface StoredForgeJob {
  jobId: string;
  updatedAt: number | null;
  questionCount?: number;
  difficulty?: 'easy' | 'moderate' | 'hard';
  generatedCount?: number;
  legacy?: boolean;
}

function readStoredForgeJob(key: string): StoredForgeJob | null {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return null;
    if (raw.startsWith('{')) {
      const parsed = JSON.parse(raw) as Partial<StoredForgeJob>;
      if (typeof parsed?.jobId === 'string' && parsed.jobId.trim()) {
        return {
          jobId: parsed.jobId.trim(),
          updatedAt: typeof parsed.updatedAt === 'number' && Number.isFinite(parsed.updatedAt) ? parsed.updatedAt : null,
          questionCount: typeof parsed.questionCount === 'number' ? parsed.questionCount : undefined,
          difficulty: parsed.difficulty === 'easy' || parsed.difficulty === 'moderate' || parsed.difficulty === 'hard' ? parsed.difficulty : undefined,
          generatedCount: typeof parsed.generatedCount === 'number' ? parsed.generatedCount : undefined,
        };
      }
      return null;
    }
    return { jobId: raw.trim(), updatedAt: null, legacy: true };
  } catch {
    return null;
  }
}

function writeStoredForgeJob(key: string, entry: { jobId: string; questionCount: number; difficulty: 'easy' | 'moderate' | 'hard'; generatedCount?: number }): void {
  try {
    localStorage.setItem(
      key,
      JSON.stringify({
        jobId: entry.jobId,
        updatedAt: Date.now(),
        questionCount: entry.questionCount,
        difficulty: entry.difficulty,
        generatedCount: entry.generatedCount ?? 0,
      })
    );
  } catch {}
}

function clearStoredForgeJob(key: string | null): void {
  if (!key) return;
  try { localStorage.removeItem(key); } catch {}
}

interface GeneratedQuestion {
  text: string;
  options: string[];
  correctAnswerIndex: number;
  explanation: string;
}

interface PDFQuizGeneratorProps {
  onQuestionsGenerated: (questions: GeneratedQuestion[], difficulty: string, documents?: PreparedDocument[], questionCount?: number, category?: string, documentName?: string) => void;
  onDirtyChange?: (dirty: boolean) => void;
  initialCategory?: string;
  showCategorySelector?: boolean;
}

type GenerationStage = 'idle' | 'reading' | 'generating' | 'complete' | 'error';

const STAGE_LABELS: Record<GenerationStage, string> = {
  idle: 'Ready',
  reading: 'Reading file(s)...',
  generating: 'Processing with AI forge...',
  complete: 'Generation complete!',
  error: 'Generation failed',
};

// Async job pipeline: the tab can stay open for the full generation (progress
// is streamed back per tick) but even closing it won't lose the work — the
// /api/cron/forge-worker backstop keeps ticking queued jobs.
const CLIENT_TIMEOUT_MS = 15 * 60 * 1000;

const PIPELINE_STEPS = [
  'Extracting text',
  'Sending to AI',
  'Generating questions',
  'Reviewing answers',
] as const;

type PipelineStepStatus = 'pending' | 'active' | 'done' | 'error';

const ACCEPTED_TYPES = '.pdf,.docx,.txt,.md,.png,.jpg,.jpeg,.gif,.webp';
const MAX_FILE_SIZE_BYTES = 10 * 1024 * 1024;

export function PDFQuizGenerator({ onQuestionsGenerated, onDirtyChange, initialCategory, showCategorySelector }: PDFQuizGeneratorProps) {
  const { toast } = useToast();
  const { auth } = useFirebase();
  const { user } = useAuth();
  const [files, setFiles] = useState<File[]>([]);
  const [difficulty, setDifficulty] = useState<'easy' | 'moderate' | 'hard' | null>(null);
  const [questionCount, setQuestionCount] = useState(10);
  const [isGenerating, setIsGenerating] = useState(false);
  const [stage, setStage] = useState<GenerationStage>('idle');
  const [error, setError] = useState<string | null>(null);
  const [aiStatus, setAiStatus] = useAiReadinessStatus(auth, user?.id);
  const [category, setCategory] = useState(initialCategory || 'General');
  const [activeStep, setActiveStep] = useState<number>(-1);
  const [stepError, setStepError] = useState<number | null>(null);
  const [fileStatuses, setFileStatuses] = useState<Array<{ name: string; status: 'pending' | 'reading' | 'done' | 'error' }>>([]);
  const [failedStepInfo, setFailedStepInfo] = useState<{ step: number; guidance: string } | null>(null);
  const [extractionDetail, setExtractionDetail] = useState<string | null>(null);
  const [extractionProgress, setExtractionProgress] = useState<PrepareProgressEvent | null>(null);
  const [genProgress, setGenProgress] = useState<{
    generatedCount: number;
    questionCount: number;
    progressNote: string;
    isRetrying: boolean;
  } | null>(null);
  const [truncationNote, setTruncationNote] = useState<string | null>(null);
  const [piiWarning, setPiiWarning] = useState<PiiScanResult | null>(null);
  const pendingDocumentsRef = useRef<PreparedDocument[] | null>(null);
  const [resumableJob, setResumableJob] = useState<{ jobId: string; generatedCount: number; questionCount: number; difficulty: 'easy' | 'moderate' | 'hard' } | null>(null);
  const mountedRef = useRef(true);
  const activeJobKey = user?.id ? `quorena_forge_job_${user.id}` : null;

  useEffect(() => { return () => { mountedRef.current = false; }; }, []);

  useEffect(() => {
    if (!activeJobKey || !auth.currentUser || isGenerating) return;
    let cancelled = false;
    const stored = readStoredForgeJob(activeJobKey);
    if (!stored) return;
    // Skip network request completely for entries past FORGE_JOB_TTL_MS (zero 404 noise).
    if (stored.updatedAt !== null && Date.now() - stored.updatedAt > FORGE_JOB_TTL_MS) {
      clearStoredForgeJob(activeJobKey);
      return;
    }
    (async () => {
      try {
        const token = await auth.currentUser?.getIdToken();
        if (!token || cancelled) return;
        const res = await fetch(`/api/forge/jobs/${encodeURIComponent(stored.jobId)}`, {
          headers: { Authorization: `Bearer ${token}` },
        });
        if (!res.ok) {
          if (res.status === 404 || res.status === 403) {
            clearStoredForgeJob(activeJobKey);
          }
          return;
        }
        const data = await res.json().catch(() => null);
        if (cancelled || !data) return;
        if (data.expired === true) {
          clearStoredForgeJob(activeJobKey);
          return;
        }
        if (data.status === 'queued' || data.status === 'running' || (data.status === 'done' && Array.isArray(data.questions) && data.questions.length > 0)) {
          const resolvedDiff = (data.difficulty === 'easy' || data.difficulty === 'hard') ? data.difficulty : 'moderate';
          const resolvedCount = Number(data.questionCount || 10);
          const resolvedGenerated = Number(data.generatedCount || 0);
          writeStoredForgeJob(activeJobKey, {
            jobId: stored.jobId,
            questionCount: resolvedCount,
            difficulty: resolvedDiff,
            generatedCount: resolvedGenerated,
          });
          setResumableJob({
            jobId: stored.jobId,
            generatedCount: resolvedGenerated,
            questionCount: resolvedCount,
            difficulty: resolvedDiff,
          });
        } else {
          clearStoredForgeJob(activeJobKey);
        }
      } catch {
        // ignore transient resume check failures
      }
    })();
    return () => { cancelled = true; };
  }, [activeJobKey, auth, isGenerating]);

  useEffect(() => {
    onDirtyChange?.(Boolean(files.length || difficulty || isGenerating));
  }, [files, difficulty, isGenerating, onDirtyChange]);

  const validateAndAddFile = (selectedFile: File): boolean => {
    const name = selectedFile.name.toLowerCase();
    const isPdf = name.endsWith('.pdf') || selectedFile.type === 'application/pdf';
    const isDocx = name.endsWith('.docx') || selectedFile.type === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
    const isTxt = name.endsWith('.txt') || selectedFile.type === 'text/plain';
    const isMd = name.endsWith('.md') || selectedFile.type === 'text/markdown';
    const isImage = name.match(/\.(png|jpg|jpeg|gif|webp)$/) || selectedFile.type.startsWith('image/');

    if (!isPdf && !isDocx && !isTxt && !isMd && !isImage) {
      setError("Unsupported file type. Please upload PDF, DOCX, TXT, MD, or image files (PNG, JPG, GIF, WebP).");
      return false;
    }
    if (selectedFile.size > MAX_FILE_SIZE_BYTES) {
      setError(`${selectedFile.name} exceeds the 10MB size limit.`);
      return false;
    }
    if (selectedFile.size === 0) {
      setError(`${selectedFile.name} is empty.`);
      return false;
    }
    return true;
  };

  const handleFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const selectedFiles = e.target.files;
    setError(null);
    if (!selectedFiles || selectedFiles.length === 0) return;

    const validFiles: File[] = [];
    for (let i = 0; i < selectedFiles.length; i++) {
      if (validateAndAddFile(selectedFiles[i])) {
        validFiles.push(selectedFiles[i]);
      }
    }

    if (validFiles.length > 0) {
      setFiles(prev => [...prev, ...validFiles]);
      setPiiWarning(null);
      pendingDocumentsRef.current = null;
    }
    e.target.value = '';
  };

  const removeFile = (index: number) => {
    setFiles(prev => prev.filter((_, i) => i !== index));
    setError(null);
    setPiiWarning(null);
    pendingDocumentsRef.current = null;
  };

  const pollForgeJobTicks = async (
    jobId: string,
    targetDifficulty: 'easy' | 'moderate' | 'hard',
    targetCount: number,
    isTimedOut: () => boolean
  ): Promise<ForgeTickOutput | null> => {
    let tick: ForgeTickOutput | null = null;
    let transportRetries = 0;
    const MAX_TRANSPORT_RETRIES = 3;

    while (mountedRef.current && !isTimedOut()) {
      try {
        const freshToken = auth.currentUser ? await auth.currentUser.getIdToken() : null;
        if (!freshToken) throw new Error('UNAUTHORIZED');
        const res = await fetch(`/api/forge/jobs/${encodeURIComponent(jobId)}/tick`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${freshToken}`,
          },
        });
        if (res.status === 502 || res.status === 503 || res.status === 504) {
          throw new Error(`HTTP_${res.status}`);
        }
        const data = (await res.json().catch(() => null)) as ForgeTickOutput | null;
        if (!data) {
          throw new Error(`unexpected response (HTTP ${res.status})`);
        }
        if (!res.ok && res.status !== 404) {
          throw new Error(data.error || `HTTP_${res.status}`);
        }
        tick = data;
        transportRetries = 0;
      } catch (tickErr) {
        const msg = tickErr instanceof Error ? tickErr.message : String(tickErr);
        const isTransientTransport =
          /unexpected response|failed to fetch|load failed|networkerror|network error|HTTP_504|HTTP_502|HTTP_503/i.test(msg);
        if (isTransientTransport && transportRetries < MAX_TRANSPORT_RETRIES && mountedRef.current && !isTimedOut()) {
          transportRetries++;
          const reconnectMsg = `AI Forge reconnecting (${transportRetries}/${MAX_TRANSPORT_RETRIES})...`;
          setExtractionDetail(reconnectMsg);
          setGenProgress((prev) => ({
            generatedCount: prev?.generatedCount ?? 0,
            questionCount: prev?.questionCount ?? targetCount,
            progressNote: reconnectMsg,
            isRetrying: true,
          }));
          await new Promise(r => setTimeout(r, 2500));
          continue;
        }
        throw tickErr;
      }
      if (tick.status === 'done' || tick.status === 'failed' || tick.status === 'not_found') {
        if (tick.status === 'not_found') clearStoredForgeJob(activeJobKey);
        break;
      }
      if (!mountedRef.current || isTimedOut()) break;
      if (activeJobKey) {
        writeStoredForgeJob(activeJobKey, {
          jobId,
          questionCount: tick.questionCount || targetCount,
          difficulty: targetDifficulty,
          generatedCount: tick.generatedCount,
        });
      }
      const diag = tick.diagnostics;
      const diagHint = diag
        ? ` · ${diag.model}${diag.keyIndex >= 0 ? ` (Key ${diag.keyIndex + 1}/${diag.keyCount})` : ''}`
        : '';
      const note = tick.progressNote && tick.progressNote !== 'Working…'
        ? `AI Forge: ${tick.progressNote}${diagHint}`
        : `AI Forge: ${tick.generatedCount}/${tick.questionCount} questions${diagHint}`;
      setExtractionDetail(note);
      setGenProgress({
        generatedCount: tick.generatedCount,
        questionCount: tick.questionCount || targetCount,
        progressNote: note,
        isRetrying: /retrying|reconnecting|switching/i.test(note),
      });
      const delay = Math.min(Math.max(tick.retryAfterMs ?? 1500, 1000), 60000);
      await new Promise(r => setTimeout(r, delay));
    }

    return tick;
  };

  const handleResumeJob = async () => {
    if (!resumableJob) return;
    const saved = resumableJob;
    setResumableJob(null);
    setIsGenerating(true);
    setError(null);
    setFailedStepInfo(null);
    setStepError(null);
    setExtractionDetail(null);
    setExtractionProgress(null);
    setGenProgress({
      generatedCount: saved.generatedCount,
      questionCount: saved.questionCount,
      progressNote: `Resuming job (${saved.generatedCount}/${saved.questionCount} questions)…`,
      isRetrying: false,
    });
    setTruncationNote(null);
    setStage('generating');
    setActiveStep(2);
    let timedOut = false;
    const timerId = setTimeout(() => {
      timedOut = true;
      setIsGenerating(false);
      setStage('error');
      setStepError(2);
      setFailedStepInfo({ step: 2, guidance: 'The request timed out. Try reducing the question count or using smaller files.' });
      setExtractionDetail(null);
      setExtractionProgress(null);
      setGenProgress(null);
      setError('Generation timed out after 15 minutes.');
    }, CLIENT_TIMEOUT_MS);
    try {
      const tickResult = await pollForgeJobTicks(saved.jobId, saved.difficulty, saved.questionCount, () => timedOut);
      clearTimeout(timerId);
      if (timedOut || !mountedRef.current) return;
      clearStoredForgeJob(activeJobKey);
      if (tickResult && tickResult.status === 'done' && tickResult.questions?.length > 0) {
        setStage('complete');
        setActiveStep(-1);
        setExtractionDetail(null);
        setGenProgress(null);
        toast({ title: 'Generation Resumed & Complete', description: `Loaded ${tickResult.questions.length} questions.` });
        onQuestionsGenerated(tickResult.questions, saved.difficulty, undefined, saved.questionCount, category, 'Resumed PDF Forge Job');
      } else {
        throw new Error(tickResult?.error || 'AI_FAILED');
      }
    } catch (err) {
      clearTimeout(timerId);
      if (!mountedRef.current) return;
      clearStoredForgeJob(activeJobKey);
      setStage('error');
      setStepError(2);
      setExtractionDetail(null);
      setGenProgress(null);
      setFailedStepInfo({ step: 2, guidance: 'Please retry or start a new generation job.' });
      setError(err instanceof Error ? err.message : 'Could not resume job.');
    } finally {
      setIsGenerating(false);
    }
  };

  const runGeneration = async (skipPiiConfirm = false) => {
    if (!files.length || !difficulty) return;

    setIsGenerating(true);
    setError(null);
    setFailedStepInfo(null);
    setStepError(null);
    setResumableJob(null);
    if (!skipPiiConfirm) {
      setPiiWarning(null);
      pendingDocumentsRef.current = null;
    }
    setStage(skipPiiConfirm ? 'generating' : 'reading');
    setActiveStep(skipPiiConfirm ? 1 : 0);
    if (!skipPiiConfirm) {
      setFileStatuses(files.map(f => ({ name: f.name, status: 'pending' as const })));
    }

    let timedOut = false;
    const timerId = setTimeout(() => {
      timedOut = true;
      setIsGenerating(false);
      setStage('error');
      setStepError(2);
      setExtractionProgress(null);
      setGenProgress(null);
      setExtractionDetail(null);
      setFailedStepInfo({ step: 2, guidance: 'The request timed out. Try reducing the question count or using smaller files.' });
      setError("Generation timed out after 15 minutes. Try with fewer questions or smaller files.");
    }, CLIENT_TIMEOUT_MS);

    try {
      let documents: PreparedDocument[];
      if (skipPiiConfirm && pendingDocumentsRef.current) {
        documents = pendingDocumentsRef.current;
        pendingDocumentsRef.current = null;
        setPiiWarning(null);
      } else {
        setStage('reading');
        setActiveStep(0);
        setExtractionDetail(null);
        setExtractionProgress(null);
        setGenProgress(null);
        setTruncationNote(null);

        // Step 0: Client-side document preparation with real time-throttled progress events.
        documents = await prepareDocuments(
          files,
          (msg) => {
            if (mountedRef.current && !timedOut) setExtractionDetail(msg);
          },
          (evt) => {
            if (!mountedRef.current || timedOut) return;
            setExtractionProgress(evt);
            setExtractionDetail(evt.message);
            setFileStatuses((prev) =>
              prev.map((entry, idx) => {
                if (idx !== evt.fileIndex) return entry;
                if (evt.phase === 'done') return { ...entry, status: 'done' as const };
                if (evt.phase === 'skipped') return { ...entry, status: 'error' as const };
                return { ...entry, status: 'reading' as const };
              })
            );
          }
        );
        if (mountedRef.current && !timedOut) {
          setFileStatuses((prev) => prev.map((entry) => (entry.status === 'error' ? entry : { ...entry, status: 'done' as const })));
        }
      }

      const hasContent = documents.some(d => d.text.trim().length > 0 || d.imageDataUris.length > 0);
      if (!hasContent) throw new Error("PDF_CONTENT_TOO_SHORT");

      const notes = [
        ...documents.map(d => d.truncatedNote).filter(Boolean),
        ...documents.map(d => d.chunkWarning).filter(Boolean),
      ] as string[];
      const localTruncationNote = notes.length > 0 ? notes.join(' ') : null;
      if (localTruncationNote && mountedRef.current && !timedOut) {
        setTruncationNote(localTruncationNote);
      }

      // Privacy gate: scan extracted text for personal data (returns counts + redacted snippets only).
      if (!skipPiiConfirm) {
        const piiScan = scanTextForPii(documents.map((d) => d.text).filter(Boolean).join('\n\n'));
        if (piiScan.hasPii) {
          clearTimeout(timerId);
          pendingDocumentsRef.current = documents;
          if (mountedRef.current) {
            setPiiWarning(piiScan);
            setStage('idle');
            setActiveStep(-1);
            setExtractionProgress(null);
            setExtractionDetail(null);
            setIsGenerating(false);
          }
          return;
        }
      }

      // Step 1: Sending to AI
      if (!mountedRef.current || timedOut) { clearTimeout(timerId); return; }
      setActiveStep(1);
      const idToken = auth.currentUser ? await auth.currentUser.getIdToken() : null;
      if (!idToken) throw new Error("UNAUTHORIZED");

      // Step 2: Generating questions via dedicated REST routes (real HTTP status
      // codes, structured diagnostics, and job persistence across reloads).
      setStage('generating');
      setActiveStep(2);
      setExtractionProgress(null);
      setGenProgress({
        generatedCount: 0,
        questionCount,
        progressNote: 'Starting AI Forge job…',
        isRetrying: false,
      });
      const createRes = await fetch('/api/forge/jobs', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${idToken}`,
        },
        body: JSON.stringify({
          documents,
          difficulty,
          questionCount,
        }),
      });
      const created = await createRes.json().catch(() => null) as {
        jobId?: string;
        status?: 'queued' | 'done';
        questions?: GeneratedQuestion[];
        questionCount?: number;
        warnings?: string[];
        error?: string;
        keyCount?: number;
      } | null;
      if (!createRes.ok || !created) {
        throw new Error(created?.error || `FORGE_HTTP_${createRes.status}: Failed to start generation job.`);
      }
      if (created.error) {
        throw new Error(created.error);
      }

      let generated: GeneratedQuestion[] | null = null;
      let forgeWarnings: string[] | undefined = created.warnings;

      if (created.status === 'done' && created.questions && created.questions.length > 0) {
        // Cache hit — identical source material was generated recently.
        generated = created.questions;
        if (mountedRef.current && !timedOut) setExtractionDetail(`Loaded ${created.questionCount} questions from cache`);
      } else if (created.jobId) {
        const jobId = created.jobId;
        if (activeJobKey) {
          writeStoredForgeJob(activeJobKey, {
            jobId,
            questionCount,
            difficulty,
            generatedCount: 0,
          });
        }
        setResumableJob(null);
        const tickResult = await pollForgeJobTicks(jobId, difficulty, questionCount, () => timedOut);
        if (timedOut) { clearTimeout(timerId); return; }
        if (mountedRef.current && tickResult && tickResult.status === 'done' && tickResult.questions && tickResult.questions.length > 0) {
          generated = tickResult.questions;
          forgeWarnings = tickResult.warnings ?? forgeWarnings;
          clearStoredForgeJob(activeJobKey);
        } else {
          const diag = tickResult?.diagnostics;
          const diagSuffix = diag
            ? ` [${diag.model}, key ${diag.keyIndex >= 0 ? diag.keyIndex + 1 : '?'}/${diag.keyCount}, section ${diag.chunkIndex + 1}/${diag.totalChunks}]`
            : '';
          if (activeJobKey && (tickResult?.status === 'failed' || tickResult?.status === 'not_found')) {
            clearStoredForgeJob(activeJobKey);
          }
          throw new Error(`${tickResult?.error || 'AI_FAILED'}${diagSuffix}`);
        }
      } else {
        throw new Error("AI_FAILED");
      }

      if (generated && generated.length > 0) {
        if (!mountedRef.current || timedOut) { clearTimeout(timerId); return; }
        setActiveStep(3);
        clearTimeout(timerId);
        setStage('complete');
        setActiveStep(-1);
        setFileStatuses([]);
        setExtractionDetail(null);
        setExtractionProgress(null);
        setGenProgress(null);
        const truncatedHint = localTruncationNote ? ` (${localTruncationNote})` : '';
        const warningHint = forgeWarnings && forgeWarnings.length > 0 ? ` · ${forgeWarnings.length} quality note(s)` : '';
        toast({ title: "Generation Complete", description: `Created ${generated.length} questions from ${files.length} document(s).${truncatedHint}${warningHint}` });
        onQuestionsGenerated(generated, difficulty, documents, questionCount, category, files.length > 1 ? `${files[0].name} +${files.length - 1} more` : files[0]?.name);
      } else {
        throw new Error("AI_FAILED");
      }
    } catch (err: unknown) {
      clearTimeout(timerId);
      if (!mountedRef.current || timedOut) return;
      setStage('error');
      const raw = err instanceof Error ? err.message : "Unable to generate questions. Please retry.";
      const errorCode = err instanceof PrepareError ? err.code : '';
      let msg = raw;
      let failedStep = 2;
      let guidance = 'Please retry. If it persists, try a different PDF or reduce the question count.';

      if (raw.includes("AI_FAILED")) {
        msg = "Unable to generate questions. Please retry.";
        failedStep = 2; guidance = 'The AI could not produce usable questions. Retry, or try reducing the question count.';
      } else if (raw.includes("413") || raw.includes("FUNCTION_PAYLOAD_TOO_LARGE") || raw.includes("payload too large")) {
        msg = "The extracted content still exceeded the server's 4.5 MB data limit. This usually means a very large scanned document. Try a shorter document or fewer scanned/image pages.";
        failedStep = 1; guidance = 'Use a shorter document, or reduce the number of scanned/image pages.';
      } else if (errorCode === 'PDF_READER_OFFLINE' || raw.toLowerCase().includes('appear to be offline')) {
        msg = raw;
        failedStep = 0; guidance = 'Reconnect to the internet (and ensure DevTools Network throttling is not set to Offline), then click Retry.';
      } else if (errorCode === 'PDF_READER_LOAD_FAILED' || errorCode === 'CLIENT_EXTRACT' || raw.includes("CLIENT_EXTRACT") || raw.includes("Could not unzip") || raw.includes("Could not load the PDF reader")) {
        msg = raw;
        failedStep = 0; guidance = errorCode === 'PDF_READER_LOAD_FAILED'
          ? 'Check your connection or refresh the page, then click Retry.'
          : 'Try a different file or re-export the document.';
      } else if (raw.includes("PDF_IMAGE_ONLY")) {
        msg = "This PDF appears to be scanned images with no text — try a text-based PDF or a different file.";
        failedStep = 0; guidance = 'This PDF has no selectable text layer (scanned images). Export the document as a text-based PDF or upload a different file.';
      } else if (raw.includes("PDF_CONTENT_TOO_SHORT")) {
        msg = "Not enough content was extracted. Ensure your files contain sufficient text for question generation.";
        failedStep = 0; guidance = 'Add more text content or try a different file.';
      } else if (raw.includes("PDF_EXTRACTION_TIMEOUT")) {
        msg = "Content extraction timed out. Try smaller or simpler files.";
        failedStep = 0; guidance = 'Use smaller files or split the document.';
      } else if (raw.includes("PDF_EXTRACTION_FAILED")) {
        msg = "Unable to read a file. It may be corrupted or use an unsupported format.";
        failedStep = 0; guidance = 'Try a different file or re-export the PDF.';
      } else if (raw.includes("PDF_ENCRYPTED")) {
        msg = "A PDF is encrypted or password-protected. Please upload unencrypted files.";
        failedStep = 0; guidance = 'Remove the password or export without encryption.';
      } else if (raw.includes("PDF_CORRUPTED")) {
        msg = "A file appears to be corrupted. Please try a different file.";
        failedStep = 0; guidance = 'Re-export or try a different file.';
      } else if (raw.includes("PDF_UNSUPPORTED")) {
        msg = "An unsupported file format was uploaded. Please check the files and try again.";
        failedStep = 0; guidance = 'Upload PDF, DOCX, TXT, MD, or images only.';
      } else if (raw.includes("UNAUTHORIZED")) {
        msg = "Your session has expired. Please log out and log back in.";
        failedStep = 1; guidance = 'Log out and sign back in, then retry.';
      } else if (raw.includes("PDF_TOO_LARGE")) {
        msg = "A file exceeds the maximum size limit on the server.";
        failedStep = 0; guidance = 'Use files under 10MB each.';
      } else if (raw.includes("PDF_FORGE_RATE_LIMITED") || raw.includes("FORGE_RATE_LIMITED")) {
        msg = raw.includes("PDF_FORGE_RATE_LIMITED")
          ? "Rate limit reached (5 per minute). Please wait before trying again."
          : "Rate limit reached (10 per minute). Please wait before trying again.";
        failedStep = 1; guidance = 'Wait a minute before retrying.';
      } else if (raw.includes("INVALID_PDF_DATA")) {
        msg = "Invalid file data. Please try uploading the file again.";
        failedStep = 0; guidance = 'Re-upload the file.';
      } else if (raw.includes("ALL_GEMINI_KEYS_EXHAUSTED") || raw.includes("GEMINI_QUOTA_EXCEEDED") || raw.includes("quota_exceeded") || raw.includes("quota") || raw.includes("429") || raw.includes("RESOURCE_EXHAUSTED")) {
        // Check for retryAfter in message
        const retryMatch = raw.match(/retry after ~?(\d+)s/i);
        const retryHint = retryMatch ? ` Retry after ~${retryMatch[1]}s.` : '';
        if (raw.includes("ALL_GEMINI_KEYS_EXHAUSTED")) {
          msg = `All AI capacity exhausted — all configured Gemini keys are temporarily quota-limited.${retryHint} Please wait a few minutes before retrying.`;
        } else {
          msg = `AI generation quota temporarily exhausted.${retryHint} Please wait a few minutes before retrying.`;
        }
        failedStep = 2; guidance = 'Wait a few minutes for the Free Tier quota to reset, reduce question count, or configure a single paid-tier Gemini API key.';
      } else if (raw.includes("GEMINI_API_KEY_MISSING")) {
        setAiStatus('missing_key');
        msg = "AI is not configured — Gemini API key missing. Contact your administrator.";
        failedStep = 1; guidance = 'Ask an admin to set GEMINI_API_KEYS in the environment.';
      } else if (raw.includes("FORGE_AUTH") || raw.includes("invalid API key") || raw.includes("API key")) {
        msg = "Gemini API key was rejected or invalid. Contact your administrator to rotate or verify keys.";
        failedStep = 1; guidance = 'Check GEMINI_API_KEYS validity and Generative Language API permissions.';
      } else if (raw.includes("AI_DISABLED")) {
        setAiStatus('ai_disabled');
        msg = "AI quiz generation is currently disabled by an administrator.";
        failedStep = 1; guidance = 'Enable AI features in Executive Workspace Settings.';
      } else if (raw.includes("PARSE_FAILED_")) {
        msg = "The AI returned unparseable output. Please retry.";
        failedStep = 3; guidance = 'Retry generation; the AI may succeed on a second attempt.';
      } else if (raw.includes("FORGE_JOB_NOT_FOUND")) {
        msg = "This generation job is no longer available. Please retry.";
        failedStep = 1; guidance = 'Start a new generation.';
      } else if (raw.includes("FORGE_OTHER")) {
        if (/503|high demand|overloaded|service unavailable/i.test(raw)) {
          msg = "AI models are temporarily experiencing high demand. Please retry in a moment.";
          failedStep = 2; guidance = 'Retry in a few seconds — another fast model will be tried automatically.';
        } else if (/404|not found|no longer available/i.test(raw)) {
          msg = "Configured AI model is currently unavailable. Please retry or contact your administrator.";
          failedStep = 2; guidance = 'An executive can switch the default model in Workspace Settings.';
        } else {
          msg = "The AI could not produce questions this round. Please retry in a moment.";
          failedStep = 2; guidance = 'Retry generation; if it persists, try fewer questions or smaller files.';
        }
      } else if (/unexpected response|FUNCTION_INVOCATION_TIMEOUT|504/i.test(raw)) {
        msg = "The AI server took too long to respond on that batch. Click Retry to resume with 5 questions or a smaller section.";
        failedStep = 2; guidance = 'Click Retry or reduce to 5 questions.';
      } else if (raw.includes("TIMEOUT:") || raw.includes("timed out") || raw.includes("timed out after") || raw.includes("FORGE_TIMEOUT")) {
        const timeoutMatch = raw.match(/exceeded\s*(\d+)ms/i);
        const secHint = timeoutMatch ? ` after ${Math.round(parseInt(timeoutMatch[1],10)/1000)}s` : '';
        msg = `AI generation timed out${secHint}. Try with fewer questions or smaller files.`;
        failedStep = 2; guidance = 'Try fewer questions or smaller files.';
      }

      setStepError(failedStep);
      setFailedStepInfo({ step: failedStep, guidance });
      setExtractionDetail(null);
      setExtractionProgress(null);
      setGenProgress(null);
      // Mark per-file error if extraction failed
      if (failedStep === 0) {
        setFileStatuses(prev => prev.map(s => s.status === 'reading' ? { ...s, status: 'error' as const } : s));
      }

      setError(msg);
      toast({ variant: 'destructive', title: `Failed at: ${PIPELINE_STEPS[failedStep]}`, description: msg });
    } finally {
      clearTimeout(timerId);
      setIsGenerating(false);
    }
  };

  const handleGenerate = () => runGeneration(false);

  const isMissingKeyError = Boolean(error && /API key missing|Gemini API key missing|GEMINI_API_KEY_MISSING/i.test(error));
  const isAiDisabledError = Boolean(error && /AI_DISABLED|disabled by an administrator/i.test(error));
  const showMissingKeyBanner = isMissingKeyError || (Boolean(auth.currentUser) && aiStatus === 'missing_key');
  const showAiDisabledBanner = !showMissingKeyBanner && (isAiDisabledError || (Boolean(auth.currentUser) && aiStatus === 'ai_disabled'));

  return (
    <Card className="overflow-hidden">
      <CardHeader className="bg-primary/5 border-b border-primary/10">
        <div className="flex items-center gap-3">
          <Sparkles className="w-6 h-6 text-primary" />
          <div>
            <CardTitle className="text-2xl font-headline text-primary uppercase">AI PDF Forge</CardTitle>
            <CardDescription>Upload documents (PDF, DOCX, TXT, MD, images) to automatically generate quiz questions.</CardDescription>
          </div>
        </div>
      </CardHeader>
      <CardContent className="space-y-8 pt-8">
        {resumableJob && !isGenerating && (
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 rounded-lg border border-primary/25 bg-primary/5 p-4 animate-in" role="status">
            <div className="text-sm">
              <p className="font-semibold text-foreground">Previous AI Forge job found</p>
              <p className="text-xs text-muted-foreground">
                Progress: {resumableJob.generatedCount}/{resumableJob.questionCount} questions ({resumableJob.difficulty}).
              </p>
            </div>
            <div className="flex gap-2 shrink-0">
              <Button type="button" size="sm" onClick={handleResumeJob}>Resume</Button>
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => {
                  clearStoredForgeJob(activeJobKey);
                  setResumableJob(null);
                }}
              >
                Dismiss
              </Button>
            </div>
          </div>
        )}
        {showMissingKeyBanner && (
            <div className="flex flex-col gap-4 bg-destructive/5 p-6 rounded-lg border border-destructive/10 animate-in" role="status">
                <div className="flex items-center gap-3 text-destructive">
                    <Key className="w-8 h-8" />
                    <h3 className="text-lg font-bold uppercase tracking-tight">Gemini API Key Missing</h3>
                </div>
                <p className="text-sm text-muted-foreground leading-relaxed">
                    To use AI PDF Forge, configure <code className="bg-background/50 px-1 rounded">GEMINI_API_KEYS</code> or{' '}
                    <code className="bg-background/50 px-1 rounded">GOOGLE_GENERATIVE_AI_API_KEY</code> in <code className="bg-background/50 px-1 rounded">.env.local</code> or your deployment environment variables.
                </p>
                <div className="bg-background/50 p-3 rounded font-mono text-xs border border-destructive/10 select-all">
                    GEMINI_API_KEYS=your_key_here
                </div>
                <Button type="button" variant="outline" size="sm" className="w-fit" onClick={() => window.open('https://aistudio.google.com/apikey', '_blank')}>
                    Get API Key
                </Button>
            </div>
        )}
        {showAiDisabledBanner && (
            <div className="flex items-start gap-3 bg-warning/10 p-5 rounded-lg border border-warning/30 animate-in" role="status">
                <AlertCircle className="w-6 h-6 text-warning shrink-0 mt-0.5" />
                <div className="space-y-1">
                    <h3 className="text-base font-bold tracking-tight">AI Features Disabled</h3>
                    <p className="text-sm text-muted-foreground leading-relaxed">
                        AI quiz generation is currently disabled by an Executive administrator. Enable AI features in Executive Workspace Settings to use AI PDF Forge.
                    </p>
                </div>
            </div>
        )}

        <div className="space-y-4">
          <Label className="text-lg font-medium">
            1. Source Material{files.length > 0 ? ` (${files.length} file(s))` : ''}
          </Label>
          {files.length === 0 ? (
            <div className={cn(
              "border-2 border-dashed border-border/30 rounded-lg p-12 transition-all hover:border-primary/30 cursor-pointer flex flex-col items-center justify-center gap-4 text-center relative focus-within:outline-none focus-within:ring-2 focus-within:ring-ring",
              error && !isMissingKeyError && !isAiDisabledError && "border-destructive/30 bg-destructive/5"
            )}>
              <input 
                type="file" 
                accept={ACCEPTED_TYPES}
                multiple
                onChange={handleFileChange} 
                className="absolute inset-0 w-full h-full opacity-0 cursor-pointer" 
                disabled={isGenerating}
              />
              <div className="bg-primary/5 p-4 rounded-full">
                <Upload className="w-8 h-8 text-primary" />
              </div>
              <div>
                <p className="font-semibold text-lg">Upload document(s)</p>
                <p className="text-sm text-muted-foreground">Max 10MB each. Supports PDF, DOCX, TXT, MD, and images (PNG, JPG, GIF, WebP).</p>
              </div>
            </div>
          ) : (
            <div className="space-y-2">
              {files.map((f, idx) => (
                <div key={idx} className="flex items-center justify-between p-4 bg-background/50 border border-border/20 rounded-lg">
                  <div className="flex items-center gap-3 overflow-hidden">
                    <div className="bg-primary/5 p-2 rounded-lg">
                      <FileText className="w-6 h-6 text-primary" />
                    </div>
                    <div className="flex flex-col truncate">
                      <span className="font-medium truncate">{f.name}</span>
                      <span className="text-xs text-muted-foreground">{(f.size / 1024 / 1024).toFixed(2)} MB</span>
                    </div>
                  </div>
                  <Button 
                    variant="ghost" 
                    size="icon" 
                    onClick={() => removeFile(idx)} 
                    disabled={isGenerating}
                    className="text-muted-foreground hover:text-destructive"
                  >
                    <X className="w-5 h-5" />
                  </Button>
                </div>
              ))}
              <label className="flex items-center gap-2 px-4 py-2.5 border border-dashed border-border/30 rounded-lg cursor-pointer hover:bg-accent/30 text-sm text-muted-foreground transition-colors focus-within:outline-none focus-within:ring-2 focus-within:ring-ring">
                <Upload className="w-4 h-4" />
                <span>Add more files</span>
                <input type="file" accept={ACCEPTED_TYPES} multiple onChange={handleFileChange} className="hidden" disabled={isGenerating} />
              </label>
            </div>
          )}
          <p className="text-[11px] text-muted-foreground">
            Free Tier notice: Open-licensed / non-personal demo PDFs only.
          </p>
        </div>

        {piiWarning && piiWarning.hasPii && (
          <div className="flex flex-col gap-3 rounded-lg border border-warning/40 bg-warning/10 p-4 animate-in" role="alert">
            <div className="flex items-start gap-2.5">
              <ShieldAlert className="w-5 h-5 text-warning shrink-0 mt-0.5" />
              <div className="space-y-1 min-w-0">
                <p className="text-sm font-semibold text-foreground">
                  Potential personal data detected ({piiWarning.totalCount} match{piiWarning.totalCount === 1 ? '' : 'es'})
                </p>
                <p className="text-xs text-muted-foreground leading-relaxed">
                  Extracted text appears to include personal identifiers. Free Tier API requests should use open-licensed / non-personal demo PDFs only. Raw matches are redacted below and are not saved locally.
                </p>
              </div>
            </div>
            <ul className="space-y-1.5 text-xs">
              {piiWarning.findings.map((finding) => (
                <li key={finding.category} className="rounded border border-border/30 bg-background/60 px-2.5 py-1.5">
                  <span className="font-semibold uppercase tracking-wide text-[10px] text-foreground">
                    {finding.category.replace('_', ' ')} ({finding.count})
                  </span>
                  {finding.redactedSnippets[0] && (
                    <p className="font-mono text-[11px] text-muted-foreground truncate mt-0.5">
                      {finding.redactedSnippets[0]}
                    </p>
                  )}
                </li>
              ))}
            </ul>
            <div className="flex flex-wrap gap-2">
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => {
                  setFiles([]);
                  setPiiWarning(null);
                  pendingDocumentsRef.current = null;
                }}
              >
                Choose another file
              </Button>
              <Button
                type="button"
                size="sm"
                variant="default"
                onClick={() => runGeneration(true)}
                disabled={isGenerating}
              >
                Continue anyway
              </Button>
            </div>
          </div>
        )}

        {showCategorySelector && (
          <div className="space-y-4">
            <Label className="text-lg font-medium">Category</Label>
            <Input
              value={category}
              onChange={e => setCategory(e.target.value)}
              placeholder="e.g. General, Physics, History"
              className="max-w-md"
            />
          </div>
        )}

        <div className="space-y-4">
          <Label className="text-lg font-medium">{showCategorySelector ? '3' : '2'}. Difficulty</Label>
          <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
            {[
              { id: 'easy', label: 'Easy', emoji: '🟢', desc: 'Recall & Terminology' },
              { id: 'moderate', label: 'Moderate', emoji: '🟡', desc: 'Application & Inference' },
              { id: 'hard', label: 'Hard', emoji: '🔴', desc: 'Analysis & critical logic' }
            ].map((d) => (
              <button
                key={d.id}
                onClick={() => setDifficulty(d.id as 'easy' | 'moderate' | 'hard')}
                disabled={isGenerating}
                aria-pressed={difficulty === d.id}
                className={cn(
                  "flex flex-col items-center gap-2 p-4 rounded-lg border-2 transition-all duration-300 ease-out text-center min-h-[7.5rem] touch-manipulation focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-card",
                  difficulty === d.id 
                    ? "bg-primary/5 border-primary" 
                    : "bg-background/30 border-border/40 hover:border-primary/30 hover:bg-primary/5"
                )}
              >
                <span className="text-3xl mb-1 transition-transform duration-300 group-hover:scale-110">{d.emoji}</span>
                <span className="font-bold uppercase tracking-widest text-sm">{d.label}</span>
                <span className="text-xs text-muted-foreground leading-tight">{d.desc}</span>
              </button>
            ))}
          </div>
        </div>

        <div className="space-y-6">
          <div className="flex justify-between items-center">
            <Label className="text-lg font-medium">{showCategorySelector ? '4' : '3'}. Question Count</Label>
            <span className="bg-primary/10 text-primary font-bold px-3 py-1 rounded text-sm">
              {questionCount} QUESTIONS
            </span>
          </div>
          <Slider
            value={[questionCount]}
            onValueChange={(val) => setQuestionCount(val[0])}
            min={5}
            max={25}
            step={1}
            disabled={isGenerating}
          />
        </div>

        <div className="pt-4">
          <Button
            onClick={handleGenerate}
            disabled={isGenerating || !files.length || !difficulty}
            size="lg"
            aria-busy={isGenerating}
            className={cn(
              "w-full h-20 text-xl font-headline",
              isGenerating
                ? "disabled:opacity-95 disabled:bg-primary disabled:text-primary-foreground"
                : "disabled:opacity-100 disabled:bg-muted disabled:text-foreground/70 disabled:border disabled:border-border disabled:shadow-none"
            )}
          >
            {isGenerating ? (
              <div className="flex flex-col items-center">
                <Loader2 className="animate-spin mb-1" />
                <span className="text-xs tracking-widest uppercase">
                  {activeStep >= 0 && activeStep < PIPELINE_STEPS.length ? PIPELINE_STEPS[activeStep] : STAGE_LABELS[stage]}
                </span>
              </div>
            ) : (
              <div className="flex items-center gap-2">
                <Sparkles className="w-6 h-6" />
                <span>Generate Questions</span>
              </div>
            )}
          </Button>

          {isGenerating && (
            <div className="mt-4 rounded-xl border bg-background/60 p-4 animate-in space-y-4" role="status" aria-live="polite">
              <div className="flex items-center gap-2">
                <Sparkles className="w-4 h-4 text-primary animate-pulse" />
                <p className="text-xs font-semibold text-foreground">Forging questions — {activeStep >= 0 ? PIPELINE_STEPS[activeStep] : STAGE_LABELS[stage]}</p>
                <span className="ml-auto text-[10px] text-muted-foreground">{activeStep >= 0 ? `Step ${activeStep + 1} of ${PIPELINE_STEPS.length}` : ''}</span>
              </div>
              {/* Pipeline steps */}
              <div className="grid grid-cols-4 gap-2">
                {PIPELINE_STEPS.map((label, idx) => {
                  const status: PipelineStepStatus = stepError === idx ? 'error' : idx < activeStep ? 'done' : idx === activeStep ? 'active' : 'pending';
                  return (
                    <div key={label} className={cn('flex flex-col items-center gap-1.5 rounded-lg border p-2 text-center transition-all', status === 'active' ? 'border-primary bg-primary/5' : status === 'done' ? 'border-success/40 bg-success/5' : status === 'error' ? 'border-destructive bg-destructive/5' : 'border-border/50 bg-muted/20')}>
                      <div className={cn('flex items-center justify-center w-6 h-6 rounded-full text-xs', status === 'done' ? 'bg-success text-success-foreground' : status === 'active' ? 'bg-primary text-primary-foreground' : status === 'error' ? 'bg-destructive text-destructive-foreground' : 'bg-muted text-muted-foreground')}>
                        {status === 'done' ? <Check className="w-3.5 h-3.5" /> : status === 'active' ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : status === 'error' ? <AlertCircle className="w-3.5 h-3.5" /> : idx + 1}
                      </div>
                      <span className={cn('text-[10px] font-medium leading-tight', status === 'active' ? 'text-primary' : status === 'error' ? 'text-destructive' : 'text-muted-foreground')}>{label}</span>
                    </div>
                  );
                })}
              </div>
              {/* Per-file extraction status */}
              {fileStatuses.length > 0 && (
                <div className="space-y-1.5">
                  <p className="text-[10px] font-semibold text-muted-foreground uppercase tracking-wider flex items-center gap-1"><FileText className="w-3 h-3" /> Files ({fileStatuses.filter(f => f.status === 'done').length}/{fileStatuses.length})</p>
                  {fileStatuses.map((f, i) => (
                    <div key={i} className="flex items-center gap-2 text-xs bg-background/50 border border-border/20 rounded px-2 py-1.5">
                      <span className="truncate flex-1">{f.name}</span>
                      {f.status === 'pending' && <span className="flex items-center gap-1 text-muted-foreground text-[10px]"><Clock className="w-3 h-3" /> Waiting</span>}
                      {f.status === 'reading' && <span className="flex items-center gap-1 text-primary text-[10px]"><Loader2 className="w-3 h-3 animate-spin" /> Reading</span>}
                      {f.status === 'done' && <span className="flex items-center gap-1 text-success text-[10px]"><Check className="w-3 h-3" /> Done</span>}
                      {f.status === 'error' && <span className="flex items-center gap-1 text-destructive text-[10px]"><AlertCircle className="w-3 h-3" /> Failed</span>}
                    </div>
                  ))}
                </div>
              )}
              {/* Real extraction progress bar (time-throttled page + character count) */}
              {stage === 'reading' && extractionProgress && typeof extractionProgress.page === 'number' && typeof extractionProgress.totalPages === 'number' && extractionProgress.totalPages > 0 && (() => {
                const percent = Math.max(0, Math.min(100, Math.round((extractionProgress.page / extractionProgress.totalPages) * 100)));
                const chars = extractionProgress.charsExtracted ?? 0;
                const scanned = extractionProgress.scannedPages ?? 0;
                return (
                  <div className="space-y-1.5" data-testid="pdf-extraction-progress">
                    <div className="flex items-center justify-between gap-2 text-xs">
                      <span className="font-medium text-foreground truncate">
                        Reading page {extractionProgress.page} of {extractionProgress.totalPages}
                      </span>
                      <span className="font-mono text-[11px] text-muted-foreground shrink-0">
                        {percent}% · {formatCharCount(chars)}
                        {scanned > 0 ? ` · ${scanned} scanned` : ''}
                      </span>
                    </div>
                    <div
                      className="h-2 w-full overflow-hidden rounded-full bg-muted"
                      role="progressbar"
                      aria-label="Document extraction progress"
                      aria-valuenow={percent}
                      aria-valuemin={0}
                      aria-valuemax={100}
                    >
                      <div
                        className="h-full bg-primary transition-[width] duration-150 ease-out"
                        style={{ width: `${percent}%` }}
                      />
                    </div>
                  </div>
                );
              })()}
              {/* Real generation progress bar (from server /tick responses only) */}
              {stage === 'generating' && genProgress && genProgress.questionCount > 0 && (() => {
                const hasCounts = genProgress.generatedCount > 0;
                const percent = hasCounts
                  ? Math.max(0, Math.min(100, Math.round((genProgress.generatedCount / genProgress.questionCount) * 100)))
                  : 0;
                return (
                  <div className="space-y-1.5" data-testid="forge-generation-progress">
                    <div className="flex items-center justify-between gap-2 text-xs">
                      <span className="font-medium text-foreground truncate">
                        {hasCounts ? `Generated ${genProgress.generatedCount} of ${genProgress.questionCount} questions` : 'Waiting for first batch…'}
                      </span>
                      {hasCounts && (
                        <span className="font-mono text-[11px] text-muted-foreground shrink-0">{percent}%</span>
                      )}
                    </div>
                    {hasCounts ? (
                      <div
                        className="h-2 w-full overflow-hidden rounded-full bg-muted"
                        role="progressbar"
                        aria-label="Question generation progress"
                        aria-valuenow={percent}
                        aria-valuemin={0}
                        aria-valuemax={100}
                      >
                        <div
                          className="h-full bg-primary transition-[width] duration-200 ease-out"
                          style={{ width: `${percent}%` }}
                        />
                      </div>
                    ) : (
                      <div
                        className="h-2 w-full overflow-hidden rounded-full bg-muted"
                        role="progressbar"
                        aria-label="Question generation in progress"
                      >
                        <div className="h-full w-1/3 rounded-full bg-primary/60 animate-pulse" />
                      </div>
                    )}
                  </div>
                );
              })()}
              {extractionDetail && stage !== 'reading' && (() => {
                const isRetrying = /retrying|reconnecting|switching/i.test(extractionDetail);
                return (
                  <div className={cn(
                    "flex items-center gap-1.5 text-[11px] font-medium rounded-md px-2.5 py-1.5",
                    isRetrying
                      ? "bg-warning/15 text-foreground border border-warning/40"
                      : "text-primary"
                  )}>
                    <Loader2 className={cn("w-3 h-3 animate-spin shrink-0", isRetrying && "text-warning")} />
                    <span className="min-w-0 break-words">{extractionDetail}</span>
                  </div>
                );
              })()}
              <div className="flex items-center gap-1.5 text-[10px] text-muted-foreground">
                <Loader2 className="w-3 h-3 animate-spin" />
                Processing in small batches — you can keep this tab open for live progress.
              </div>
            </div>
          )}

          {error && !isMissingKeyError && !isAiDisabledError && (
            <div className="mt-4 flex flex-col gap-3 bg-destructive/5 p-4 rounded-lg border border-destructive/10 animate-in">
              <div className="flex items-center gap-2 text-destructive font-bold text-sm">
                <AlertCircle className="w-4 h-4 shrink-0" />
                {failedStepInfo !== null ? `Failed at: ${PIPELINE_STEPS[failedStepInfo.step]}` : 'Generation Failed'}
              </div>
              <p className="text-xs text-muted-foreground leading-relaxed">{error}</p>
              {failedStepInfo && (
                <p className="text-xs bg-background/60 border border-border/20 rounded p-2 leading-relaxed">
                  <span className="font-semibold">What to try: </span>{failedStepInfo.guidance}
                </p>
              )}
              <div className="flex flex-wrap gap-2">
                <Button
                  variant="outline"
                  size="sm"
                  onClick={handleGenerate}
                  disabled={isGenerating || !files.length || !difficulty}
                  className="w-fit font-medium border-foreground/25 bg-card text-foreground hover:bg-secondary disabled:opacity-70"
                >
                  <RefreshCw className="w-3 h-3 mr-2" /> Retry
                </Button>
                {failedStepInfo?.step === 0 && (
                  <Button variant="ghost" size="sm" onClick={() => { setFiles([]); setFileStatuses([]); setError(null); setFailedStepInfo(null); setStepError(null); setActiveStep(-1); }} className="w-fit text-xs">Try a different PDF</Button>
                )}
                {failedStepInfo?.step !== 0 && questionCount > 5 && (
                  <Button variant="ghost" size="sm" onClick={() => { setQuestionCount(v => Math.max(5, v - 5)); }} className="w-fit text-xs">Reduce to {Math.max(5, questionCount - 5)} questions</Button>
                )}
              </div>
            </div>
          )}

          {truncationNote && (
            <div className="flex items-start gap-2 bg-primary/5 p-3 rounded-lg border border-primary/10 text-xs text-muted-foreground animate-in">
              <AlertCircle className="w-4 h-4 shrink-0 text-primary" />
              <span>{truncationNote}</span>
            </div>
          )}
        </div>
      </CardContent>
    </Card>
  );
}
