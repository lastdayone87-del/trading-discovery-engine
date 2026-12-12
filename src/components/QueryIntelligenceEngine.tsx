import { apiFetch } from '../apiClient';
import { formatQueryGenerationTooltip, parseQueryGenerationProvenance, queryGenerationLabel } from '../queryGenerationProvenance';
import React, { useState, useEffect, useRef } from 'react';
import { QueryRecord, QueryExecutionLog, CountryVocabulary, CanonicalTradingTerm } from '../types';
import { SUPPORTED_DORMANT_COUNTRIES } from '../data/initial_countries';
import {
  Brain,
  Sparkles,
  Zap,
  TrendingUp,
  RotateCw,
  Search,
  BookOpen,
  History,
  Layers,
  Award,
  Filter,
  CheckCircle2,
  AlertCircle,
  XCircle,
  Plus,
  Play,
  Pause,
  Globe,
  Flag,
  Check,
  Save,
  ShieldAlert
} from 'lucide-react';

interface Props {
  countryVocabularies: CountryVocabulary[];
  onManualCycleTriggered?: () => void;
}

interface QueryIntelligenceSummary {
  queryCount: number;
  provenCount: number;
  experimentalCount: number;
  rejectedCount: number;
  vocabularyCount: number;
  terminologyCount: number;
  searchEligibleTerminologyCount: number;
  executionLogCount: number;
}

interface ExtractedCandidateLCB {
  id: number;
  candidateText: string;
  sourceKind: string;
  sourceTitle: string | null;
  country: string;
  language: string;
  script: string;
  intent: string;
  confidence: number;
  decision: 'ACCEPTED' | 'REJECTED';
  rejectionReasons: string[];
  standaloneEligible: boolean;
  duplicateCount: number;
  collection: string | null;
  runs: number;
  quota: number;
  newChannels: number;
  qualityCreators: number;
  createdAt: string;
}

interface QualityDashboardRun {
  runId: string;
  queryId: number;
  query: string;
  country: string;
  status: string;
  selectionStrategy: string;
  selectionReason: string;
  stopReason?: string | null;
  quotaUsed: number;
  completedAt?: string | null;
  accounted: boolean;
  qualityVector: {
    newConfirmedCreators: number;
    newQualityCreators: number;
    confirmedNewCreatorsPer100Quota: number;
    quotaUsed: number;
    quotaUnits: number;
    targetMarketPrecision: number | null;
    duplicateRatio: number;
    providerDegraded: boolean;
    failedRun: boolean;
  } | null;
  admission?: { tier?: string; compositionFamily?: string; reasonCodes?: string[]; source?: string; eligible?: boolean } | null;
}

interface QualityDashboard {
  version: string;
  generatedAt: string;
  /** Maximum number of run rows the projection returns. */
  rowLimit: number;
  /** True when older runs were omitted; every total covers the visible rows. */
  truncated: boolean;
  portfolio: { dailyQuotaUnits: number; portfolioRatio: number; portfolioUnitsReserved: number; portfolioUnitsUsed: number; countryUnitsUsed: number | null; portfolioShareUsed: number; withinBudget: boolean };
  totals: { runs: number; completedRuns: number; pendingRuns: number; failedRuns: number; accountedRuns: number; unaccountedCompletedRuns: number; newConfirmedCreators: number; newQualityCreators: number; zeroQuotaRuns: number; zeroQuotaNewConfirmedCreators: number; zeroQuotaNewQualityCreators: number; quotaUnits: number; confirmedNewCreatorsPer100Quota: number; zeroConfirmRuns: number; zeroConfirmShare: number; targetMarketPrecision: number | null; duplicateRatio: number; providerDegradedRuns: number };
  selection: { strategies: Record<string, number>; stopReasons: Array<{ reason: string; count: number }>; stopReasonCoverage: number; admissionRejections: Array<{ reason: string; count: number }>; admissionTiers: Record<string, number>; compositionFamilies: Record<string, number> };
  rows: QualityDashboardRun[];
}

export const QueryIntelligenceEngine: React.FC<Props> = ({ countryVocabularies }) => {
  const [queries, setQueries] = useState<QueryRecord[]>([]);
  const [terminology, setTerminology] = useState<CanonicalTradingTerm[]>([]);
  const [extractedCandidates, setExtractedCandidates] = useState<ExtractedCandidateLCB[]>([]);
  const [extractedCandidatesError, setExtractedCandidatesError] = useState<string | null>(null);
  const [extractedOffset, setExtractedOffset] = useState(0);
  const [extractedSnapshot, setExtractedSnapshot] = useState<string | null>(null);
  const [logs, setLogs] = useState<QueryExecutionLog[]>([]);
  const [summary, setSummary] = useState<QueryIntelligenceSummary | null>(null);
  const [qualityDashboardState, setQualityDashboard] = useState<QualityDashboard | null>(null);
  const [qualityDashboardCountry, setQualityDashboardCountry] = useState<string | null>(null);
  // A failed dashboard request must surface as an error with retry, not leave
  // the tab on its loading message forever (apiFetch resolves on 4xx/5xx).
  const [qualityDashboardError, setQualityDashboardError] = useState<string | null>(null);
  const [status, setStatus] = useState<{
    isRunning: boolean;
    isPaused?: boolean;
    scope?: 'GLOBAL' | 'SELECTED_COUNTRIES';
    selectedCountries?: string[];
    lastRunTime?: string;
    nextScheduledTime?: string;
    lastReport?: any;
    schedulerIntervalMinutes?: number;
    effectiveSchedulerIntervalMinutes?: number;
    batchSize?: number;
    targetQueueDepth?: number;
    dailyQuotaBudget?: number;
  }>({ isRunning: false, isPaused: false, scope: 'GLOBAL', selectedCountries: [] });

  const [selectedCountry, setSelectedCountry] = useState<string>('All');
  // Only expose a projection that belongs to the active filter. The effect
  // that clears it runs after the country-change render, so gating the view
  // on the country it was loaded for prevents a one-frame stale country view.
  const qualityDashboard = qualityDashboardCountry === selectedCountry ? qualityDashboardState : null;
  const [selectedCollection, setSelectedCollection] = useState<string>('ALL');
  const [isCycleRunning, setIsCycleRunning] = useState(false);
  const [isPauseToggling, setIsPauseToggling] = useState(false);
  const [isGeneratingCandidates, setIsGeneratingCandidates] = useState(false);
  const [activeSubTab, setActiveSubTab] = useState<'library' | 'vocabulary' | 'quality' | 'logs' | 'settings'>('library');

  // Discovery Scope State
  const [scopeMode, setScopeMode] = useState<'GLOBAL' | 'SELECTED_COUNTRIES'>('GLOBAL');
  const [scopeCountries, setScopeCountries] = useState<string[]>([]);
  const [countryToAdd, setCountryToAdd] = useState<string>('');
  const [isSavingScope, setIsSavingScope] = useState(false);
  const [scopeSaveMessage, setScopeSaveMessage] = useState<string | null>(null);

  // Only the latest fetch may commit non-quality state. A slower response for
  // a previously selected country must never overwrite the current filter.
  const fetchSequence = useRef(0);
  // The quality projection polls on the same 10s tick as the full fetch. Give
  // it its own sequence so a slow full fetch cannot discard every quality
  // response, while still letting a newer quality request win.
  const qualitySequence = useRef(0);
  // The summary is independent of list requests: a slow/hung list must never
  // block authoritative tab/KPI counts or be invalidated by the next poll.
  const summarySequence = useRef(0);
  const selectedCountryRef = useRef(selectedCountry);
  selectedCountryRef.current = selectedCountry;
  // The quality projection is an expensive read. Poll it only while its tab is
  // visible; the ref keeps the interval callback on the current tab.
  const activeSubTabRef = useRef(activeSubTab);
  activeSubTabRef.current = activeSubTab;

  // Fetch data
  const fetchData = async () => {
    const requestId = ++fetchSequence.current;
    const qualityRequestId = ++qualitySequence.current;
    const summaryRequestId = ++summarySequence.current;
    const requestCountry = selectedCountry;
    const requestCollection = selectedCollection;
    const activeTab = activeSubTabRef.current;
    const includeQuality = activeTab === 'quality';
    const includeLibrary = activeTab === 'library';
    const includeTerminology = activeTab === 'vocabulary';
    const includeExtraction = activeTab === 'vocabulary';
    const includeLogs = activeTab === 'logs';
    try {
      const qualityUrl = requestCountry === 'All'
        ? '/api/query-intelligence/quality-dashboard'
        : `/api/query-intelligence/quality-dashboard?country=${encodeURIComponent(requestCountry)}`;
      const libraryParams = new URLSearchParams({ limit: '1000' });
      if (requestCountry !== 'All') libraryParams.set('country', requestCountry);
      if (requestCollection !== 'ALL') libraryParams.set('collection', requestCollection);
      // The summary has its own commit path. It must not wait for, or be
      // invalidated by, a slow active-tab list request.
      const summaryPromise = apiFetch('/api/query-intelligence/summary')
        .then(async response => {
          if (!response.ok) return null;
          const data = await response.json().catch(() => null);
          if (summaryRequestId === summarySequence.current && data) setSummary(data);
          return data;
        })
        .catch(() => null);
      // Isolate every request: a network failure in an unrelated projection
      // must not discard a healthy quality response and show the wrong error.
      // Heavy lists are fetched only for the visible tab; the small summary
      // supplies the tab counts even if a list request fails.
      const extractionParams = new URLSearchParams({ limit: '50', offset: String(extractedOffset) });
      if (extractedSnapshot) extractionParams.set('before', extractedSnapshot);
      if (requestCountry !== 'All') extractionParams.set('country', requestCountry);
      const [libRes, terminologyRes, extractionRes, logRes, statusRes, scopeRes, qualityRes] = await Promise.all([
        includeLibrary ? apiFetch(`/api/query-intelligence/library?${libraryParams.toString()}`).catch(() => null) : Promise.resolve(null),
        includeTerminology ? apiFetch('/api/query-intelligence/terminology?limit=200').catch(() => null) : Promise.resolve(null),
        includeExtraction ? apiFetch(`/api/query-intelligence/extracted-candidates?${extractionParams.toString()}`).catch(() => null) : Promise.resolve(null),
        includeLogs ? apiFetch('/api/query-intelligence/logs?limit=50').catch(() => null) : Promise.resolve(null),
        apiFetch('/api/query-intelligence/status').catch(() => null),
        apiFetch('/api/query-intelligence/scope').catch(() => null),
        includeQuality ? apiFetch(qualityUrl).catch(() => null) : Promise.resolve(null)
      ]);

      // The quality projection carries its own error state: apiFetch resolves
      // on HTTP 4xx/5xx, so checking `ok` alone would silently drop the error.
      if (includeQuality) {
        let quality: QualityDashboard | null = null;
        let qualityError: string | null = null;
        if (!qualityRes) {
          qualityError = 'Unable to reach the query-quality projection.';
        } else if (qualityRes.ok) {
          try {
            quality = await qualityRes.json();
          } catch {
            qualityError = 'The query-quality projection returned an unreadable response.';
          }
        } else {
          let detail: string | null = null;
          try {
            const body = await qualityRes.json();
            if (body && typeof body.error === 'string') detail = body.error;
          } catch {
            // Non-JSON error bodies fall back to the HTTP status below.
          }
          qualityError = detail
            || `The query-quality projection failed (${qualityRes.status}${qualityRes.statusText ? ` ${qualityRes.statusText}` : ''}).`;
        }
        // Quality commits independently of the full-fetch sequence. A stale
        // country response still loses: both its request sequence and the live
        // selected country must match.
        if (qualityRequestId === qualitySequence.current && requestCountry === selectedCountryRef.current) {
          if (quality) {
            setQualityDashboard(quality);
            setQualityDashboardCountry(requestCountry);
            setQualityDashboardError(null);
          } else {
            setQualityDashboardError(qualityError);
          }
        }
      }

      if (requestId !== fetchSequence.current) return;
      const read = (response: Response | null) => response?.ok
        ? response.json().catch(() => null)
        : Promise.resolve(null);
      const [lib, terminologyData, extractionData, logData, statusData, scopeData] = await Promise.all([
        read(libRes),
        read(terminologyRes),
        read(extractionRes),
        read(logRes),
        read(statusRes),
        read(scopeRes),
      ]);
      // Parsing is asynchronous too; re-check before committing the batch.
      if (requestId !== fetchSequence.current) return;
      if (lib) setQueries(lib);
      if (terminologyData) setTerminology(terminologyData);
      if (includeExtraction) {
        if (!extractedSnapshot && extractionRes?.ok) {
          const issuedSnapshot = extractionRes.headers.get('x-extracted-snapshot');
          if (issuedSnapshot) setExtractedSnapshot(issuedSnapshot);
        }
        if (!extractionRes || !extractionRes.ok) {
          setExtractedCandidates([]);
          setExtractedCandidatesError('Unable to load extraction candidates.');
        } else if (Array.isArray(extractionData)) {
          setExtractedCandidates(extractionData);
          setExtractedCandidatesError(null);
        } else {
          setExtractedCandidates([]);
          setExtractedCandidatesError('The extraction candidate projection returned an unreadable response.');
        }
      }
      if (logData) setLogs(logData);
      if (statusData) setStatus(statusData);
      if (scopeData) {
        setScopeMode(scopeData.scope || 'GLOBAL');
        setScopeCountries(scopeData.selectedCountries || []);
      }
      await summaryPromise;
    } catch (err) {
      if (requestId !== fetchSequence.current) return;
      console.error('Error fetching Query Intelligence data:', err);
      setQualityDashboardError(
        err instanceof Error ? err.message : 'Unable to reach the query-intelligence API.'
      );
    }
  };

  useEffect(() => {
    // The old projection belongs to the previous country filter. Clear it so
    // stale figures are never shown while the new dashboard request loads.
    setQualityDashboard(null);
    setQualityDashboardCountry(null);
    setQualityDashboardError(null);
    setExtractedCandidates([]);
    setExtractedCandidatesError(null);
    fetchData();
    const interval = setInterval(fetchData, 10000); // refresh every 10s
    return () => clearInterval(interval);
  }, [selectedCountry, selectedCollection, activeSubTab, extractedOffset, extractedSnapshot]);

  // Handle Pause / Resume toggle
  const handleTogglePause = async () => {
    setIsPauseToggling(true);
    try {
      const endpoint = status.isPaused ? '/api/query-intelligence/resume' : '/api/query-intelligence/pause';
      const res = await apiFetch(endpoint, { method: 'POST' });
      if (res.ok) {
        await fetchData();
      }
    } catch (err) {
      console.error('Error toggling pause state:', err);
    } finally {
      setIsPauseToggling(false);
    }
  };

  // Save Discovery Scope Setting
  const handleSaveScope = async (mode = scopeMode, countries = scopeCountries) => {
    setIsSavingScope(true);
    setScopeSaveMessage(null);
    try {
      const res = await apiFetch('/api/query-intelligence/scope', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ scope: mode, selectedCountries: countries })
      });
      if (res.ok) {
        const updated = await res.json();
        setScopeMode(updated.scope);
        setScopeCountries(updated.selectedCountries);
        setScopeSaveMessage('Discovery Scope saved successfully.');
        setTimeout(() => setScopeSaveMessage(null), 3000);
        await fetchData();
      }
    } catch (err) {
      console.error('Error saving discovery scope:', err);
      setScopeSaveMessage('Failed to save Discovery Scope.');
    } finally {
      setIsSavingScope(false);
    }
  };

  const handleAddScopeCountry = (country: string) => {
    if (!country || scopeCountries.includes(country)) return;
    const newCountries = [...scopeCountries, country];
    setScopeCountries(newCountries);
    setCountryToAdd('');
    handleSaveScope(scopeMode, newCountries);
  };

  const handleRemoveScopeCountry = (country: string) => {
    const newCountries = scopeCountries.filter(c => c.toLowerCase() !== country.toLowerCase());
    setScopeCountries(newCountries);
    handleSaveScope(scopeMode, newCountries);
  };

  // Trigger manual discovery cycle
  const handleTriggerCycle = async () => {
    setIsCycleRunning(true);
    try {
      const res = await apiFetch('/api/query-intelligence/run-cycle', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ country: selectedCountry !== 'All' ? selectedCountry : undefined })
      });
      if (res.ok) {
        await fetchData();
      }
    } catch (err) {
      console.error('Error triggering cycle:', err);
    } finally {
      setIsCycleRunning(false);
    }
  };

  // Generate candidate queries using AI
  const handleGenerateCandidates = async () => {
    if (selectedCountry === 'All') return;
    setIsGeneratingCandidates(true);
    try {
      const res = await apiFetch('/api/query-intelligence/generate-candidates', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ country: selectedCountry, count: 3 })
      });
      if (res.ok) {
        await fetchData();
      }
    } catch (err) {
      console.error('Error generating candidates:', err);
    } finally {
      setIsGeneratingCandidates(false);
    }
  };

  // Change query collection manually
  const handleMoveCollection = async (queryId: number, collection: 'PROVEN' | 'EXPERIMENTAL' | 'REJECTED') => {
    try {
      const res = await apiFetch(`/api/query-intelligence/queries/${queryId}/collection`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ collection })
      });
      if (res.ok) {
        await fetchData();
      }
    } catch (err) {
      console.error('Error updating collection:', err);
    }
  };

  // Filter queries
  const filteredQueries = queries.filter(q => {
    const matchCountry = selectedCountry === 'All' || q.country.toLowerCase() === selectedCountry.toLowerCase();
    const matchCollection = selectedCollection === 'ALL' || q.collection === selectedCollection;
    return matchCountry && matchCollection;
  });

  // Calculate statistics. The small summary is authoritative for tab/KPI
  // counts so a failed heavy-list request cannot render a false zero.
  // Bounded lists are never totals. If the summary has not loaded, show an
  // unknown marker rather than undercounting from a page.
  const provenCount = summary?.provenCount ?? '—';
  const experimentalCount = summary?.experimentalCount ?? '—';
  const rejectedCount = summary?.rejectedCount ?? '—';
  const queryCount = summary?.queryCount ?? '—';
  const vocabularyCount = summary?.vocabularyCount ?? '—';
  const terminologyCount = summary?.terminologyCount ?? '—';
  const logCount = summary?.executionLogCount ?? '—';

  return (
    <div className="space-y-6">
      {/* Top Banner Header */}
      <div className="bg-gradient-to-r from-slate-900 via-indigo-950 to-slate-900 border border-slate-800 rounded-2xl p-6 text-white shadow-xl">
        <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-6">
          <div className="space-y-2">
            <div className="flex items-center gap-3">
              <div className="p-3 bg-indigo-600/30 border border-indigo-500/40 rounded-xl text-indigo-400">
                <Brain className="w-7 h-7" />
              </div>
              <div>
                <div className="flex items-center gap-2">
                  <h2 className="text-xl font-black tracking-tight">Query Intelligence Engine</h2>
                  <span className="px-2.5 py-0.5 text-xs font-mono font-bold bg-indigo-500/20 text-indigo-300 border border-indigo-500/30 rounded-full flex items-center gap-1">
                    <Sparkles className="w-3 h-3 text-indigo-400" /> Self-Learning MAB
                  </span>
                  {status.isPaused && (
                    <span className="px-2.5 py-0.5 text-xs font-mono font-bold bg-amber-500/20 text-amber-300 border border-amber-500/40 rounded-full flex items-center gap-1">
                      <Pause className="w-3 h-3 text-amber-400" /> PAUSED
                    </span>
                  )}
                </div>
                <p className="text-xs text-slate-300 mt-0.5">
                  Multi-Armed Bandit (UCB1) query selection, non-engagement creator scoring, and native trading vocabulary learning feedback loop.
                </p>
              </div>
            </div>
          </div>

          {/* Autonomous Controls: Pause / Resume & On-Demand Execution */}
          <div className="flex flex-wrap items-center gap-3">
            {/* Status indicator */}
            <div className="px-4 py-2 bg-slate-800/80 border border-slate-700 rounded-xl flex items-center gap-3 text-xs">
              <div className="flex items-center gap-2">
                <span className={`w-2.5 h-2.5 rounded-full ${
                  status.isPaused
                    ? 'bg-amber-400'
                    : status.isRunning || isCycleRunning
                    ? 'bg-emerald-400 animate-ping'
                    : 'bg-emerald-400'
                }`}></span>
                <span className="text-slate-300 font-medium">
                  {status.isPaused
                    ? 'Engine Paused (State Preserved)'
                    : status.isRunning || isCycleRunning
                    ? 'Executing Cycle...'
                    : `${(status.effectiveSchedulerIntervalMinutes ?? status.schedulerIntervalMinutes) ?? 5}-Min Scheduler Active`}
                </span>
              </div>
              {!status.isPaused && status.nextScheduledTime && (
                <span className="text-slate-400 font-mono text-[11px] border-l border-slate-700 pl-3">
                  Next: {new Date(status.nextScheduledTime).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                </span>
              )}
            </div>

            {/* Pause / Resume Button */}
            <button
              onClick={handleTogglePause}
              disabled={isPauseToggling}
              className={`px-4 py-2.5 font-bold text-xs rounded-xl shadow-lg transition-all flex items-center gap-2 cursor-pointer disabled:opacity-50 ${
                status.isPaused
                  ? 'bg-emerald-600 hover:bg-emerald-500 text-white'
                  : 'bg-amber-600/90 hover:bg-amber-500 text-white border border-amber-500/40'
              }`}
              title={status.isPaused ? 'Resume discovery from saved state' : 'Safely finish current creator and pause engine'}
            >
              {status.isPaused ? <Play className="w-4 h-4" /> : <Pause className="w-4 h-4" />}
              <span>{isPauseToggling ? 'Updating...' : status.isPaused ? 'Resume Engine' : 'Pause Engine'}</span>
            </button>

            {/* On-Demand Cycle Trigger */}
            <button
              onClick={handleTriggerCycle}
              disabled={isCycleRunning || status.isRunning || status.isPaused}
              className="px-4 py-2.5 bg-indigo-600 hover:bg-indigo-500 active:bg-indigo-700 text-white font-bold text-xs rounded-xl shadow-lg transition-all flex items-center gap-2 disabled:opacity-50 cursor-pointer"
            >
              <Play className={`w-4 h-4 ${isCycleRunning ? 'animate-spin' : ''}`} />
              <span>{isCycleRunning ? 'Running Intelligence Cycle...' : 'Run Cycle On-Demand'}</span>
            </button>
          </div>
        </div>

        {/* Persistent Discovery Scope Bar */}
        <div className="mt-5 p-4 bg-slate-800/60 border border-slate-700/80 rounded-xl text-xs space-y-3">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div className="flex items-center gap-2 font-bold text-slate-200">
              <Globe className="w-4 h-4 text-indigo-400" />
              <span>Persistent Discovery Scope:</span>
              <span className={`px-2.5 py-0.5 rounded-full text-[11px] font-mono font-black uppercase ${
                scopeMode === 'GLOBAL' ? 'bg-indigo-500/20 text-indigo-300 border border-indigo-500/40' : 'bg-emerald-500/20 text-emerald-300 border border-emerald-500/40'
              }`}>
                {scopeMode === 'GLOBAL' ? 'Global (Automatic)' : `Selected Countries (${scopeCountries.length})`}
              </span>
            </div>

            {/* Scope Mode Switcher */}
            <div className="flex items-center gap-2 bg-slate-900/80 p-1 rounded-lg border border-slate-700">
              <button
                onClick={() => {
                  setScopeMode('GLOBAL');
                  handleSaveScope('GLOBAL', scopeCountries);
                }}
                className={`px-3 py-1 rounded-md font-bold text-[11px] transition-all flex items-center gap-1.5 cursor-pointer ${
                  scopeMode === 'GLOBAL' ? 'bg-indigo-600 text-white shadow-xs' : 'text-slate-400 hover:text-white'
                }`}
              >
                <Globe className="w-3.5 h-3.5" />
                <span>Global</span>
              </button>

              <button
                onClick={() => {
                  setScopeMode('SELECTED_COUNTRIES');
                  handleSaveScope('SELECTED_COUNTRIES', scopeCountries);
                }}
                className={`px-3 py-1 rounded-md font-bold text-[11px] transition-all flex items-center gap-1.5 cursor-pointer ${
                  scopeMode === 'SELECTED_COUNTRIES' ? 'bg-indigo-600 text-white shadow-xs' : 'text-slate-400 hover:text-white'
                }`}
              >
                <Flag className="w-3.5 h-3.5" />
                <span>Selected Countries</span>
              </button>
            </div>
          </div>

          {/* Scope model: Active Autonomous vs Supported Dormant (display only) */}
          <div className="pt-2 border-t border-slate-700/60 grid grid-cols-1 md:grid-cols-2 gap-2">
            <div className="rounded-lg border border-emerald-700/50 bg-emerald-950/40 p-2.5">
              <div className="text-emerald-300 font-bold text-xs mb-1.5">
                Active Autonomous ({countryVocabularies.filter(v => !SUPPORTED_DORMANT_COUNTRIES.some(d => d.toLowerCase() === v.country.toLowerCase())).length})
              </div>
              <div className="flex flex-wrap gap-1.5">
                {countryVocabularies
                  .filter(v => !SUPPORTED_DORMANT_COUNTRIES.some(d => d.toLowerCase() === v.country.toLowerCase()))
                  .map(v => (
                    <span key={v.country} className="px-2 py-0.5 bg-emerald-900/60 border border-emerald-700/50 text-emerald-200 rounded-md text-[11px] font-medium">{v.country}</span>
                  ))}
              </div>
            </div>
            <div className="rounded-lg border border-slate-600/60 bg-slate-800/40 p-2.5">
              <div className="text-slate-300 font-bold text-xs mb-1.5" title="Fully supported: manual search and cross-border valid; swept autonomously only while explicitly selected">
                Supported Dormant ({countryVocabularies.filter(v => SUPPORTED_DORMANT_COUNTRIES.some(d => d.toLowerCase() === v.country.toLowerCase())).length})
              </div>
              <div className="flex flex-wrap gap-1.5">
                {countryVocabularies
                  .filter(v => SUPPORTED_DORMANT_COUNTRIES.some(d => d.toLowerCase() === v.country.toLowerCase()))
                  .map(v => (
                    <span key={v.country} className="px-2 py-0.5 bg-slate-700/60 border border-slate-600/60 text-slate-300 rounded-md text-[11px] font-medium">{v.country}</span>
                  ))}
              </div>
            </div>
          </div>

          {/* Selected Countries Scope Editor */}
          {scopeMode === 'SELECTED_COUNTRIES' && (
            <div className="pt-2 border-t border-slate-700/60 space-y-2">
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-slate-400 font-medium">Prioritized Countries:</span>
                {scopeCountries.length === 0 ? (
                  <span className="text-amber-400 font-medium italic">No countries selected. Please add target countries below!</span>
                ) : (
                  scopeCountries.map(c => (
                    <span key={c} className="px-2.5 py-1 bg-indigo-950/80 border border-indigo-600/50 text-indigo-200 rounded-lg text-xs font-bold flex items-center gap-1.5">
                      <Flag className="w-3 h-3 text-indigo-400" />
                      <span>{c}</span>
                      <button
                        onClick={() => handleRemoveScopeCountry(c)}
                        className="hover:text-rose-400 ml-1 cursor-pointer font-black"
                        title="Remove from scope"
                      >
                        ×
                      </button>
                    </span>
                  ))
                )}
              </div>
              {scopeCountries.some(c => SUPPORTED_DORMANT_COUNTRIES.some(d => d.toLowerCase() === c.toLowerCase())) && (
                <div className="text-amber-300/90 text-[11px] font-medium">
                  Note: dormant selections ({scopeCountries.filter(c => SUPPORTED_DORMANT_COUNTRIES.some(d => d.toLowerCase() === c.toLowerCase())).join(', ')}) sweep autonomously while selected — removing them restores dormant (manual search and cross-border only) behavior.
                </div>
              )}

              <div className="flex items-center gap-2 pt-1">
                <select
                  value={countryToAdd}
                  onChange={e => {
                    const val = e.target.value;
                    setCountryToAdd(val);
                    if (val) handleAddScopeCountry(val);
                  }}
                  className="px-3 py-1.5 bg-slate-900 border border-slate-700 text-slate-200 text-xs rounded-lg focus:outline-hidden focus:ring-2 focus:ring-indigo-500"
                >
                  <option value="">+ Add Country to Persistent Scope...</option>
                  {countryVocabularies
                    .filter(v => !scopeCountries.some(sc => sc.toLowerCase() === v.country.toLowerCase()))
                    .map(v => {
                      const dormant = SUPPORTED_DORMANT_COUNTRIES.some(d => d.toLowerCase() === v.country.toLowerCase());
                      return (
                        <option key={v.country} value={v.country}>{v.country}{dormant ? ' (dormant unless selected)' : ''}</option>
                      );
                    })}
                </select>

                {scopeSaveMessage && (
                  <span className="text-emerald-400 font-mono text-[11px] font-bold flex items-center gap-1">
                    <Check className="w-3.5 h-3.5" /> {scopeSaveMessage}
                  </span>
                )}
              </div>
            </div>
          )}
        </div>

        {/* Quick KPI Bar */}
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 mt-6 pt-5 border-t border-slate-800/80 text-xs">
          <div className="bg-slate-800/40 p-3 rounded-xl border border-slate-700/50">
            <div className="text-slate-400 flex items-center gap-1.5 mb-1">
              <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400" />
              <span>Proven Queries</span>
            </div>
            <div className="text-lg font-black font-mono text-emerald-400">{provenCount}</div>
          </div>

          <div className="bg-slate-800/40 p-3 rounded-xl border border-slate-700/50">
            <div className="text-slate-400 flex items-center gap-1.5 mb-1">
              <Zap className="w-3.5 h-3.5 text-amber-400" />
              <span>Experimental Queries</span>
            </div>
            <div className="text-lg font-black font-mono text-amber-400">{experimentalCount}</div>
          </div>

          <div className="bg-slate-800/40 p-3 rounded-xl border border-slate-700/50">
            <div className="text-slate-400 flex items-center gap-1.5 mb-1">
              <XCircle className="w-3.5 h-3.5 text-rose-400" />
              <span>Rejected Queries</span>
            </div>
            <div className="text-lg font-black font-mono text-rose-400">{rejectedCount}</div>
          </div>

          <div className="bg-slate-800/40 p-3 rounded-xl border border-slate-700/50">
            <div className="text-slate-400 flex items-center gap-1.5 mb-1">
              <BookOpen className="w-3.5 h-3.5 text-indigo-400" />
              <span>Extracted Local Terms</span>
            </div>
            <div className="text-lg font-black font-mono text-indigo-300">{vocabularyCount}</div>
          </div>
        </div>
      </div>

      {/* Navigation Sub-Tabs & Filters Bar */}
      <div className="bg-white dark:bg-slate-900 p-4 rounded-2xl border border-slate-200 dark:border-slate-800 shadow-xs space-y-4">
        <div className="flex flex-col md:flex-row md:items-center justify-between gap-4">
          <div className="flex items-center gap-1.5 bg-slate-100 dark:bg-slate-800/80 p-1 rounded-xl">
            <button
              onClick={() => setActiveSubTab('library')}
              className={`px-3.5 py-1.5 rounded-lg text-xs font-bold transition-all flex items-center gap-1.5 ${
                activeSubTab === 'library'
                  ? 'bg-indigo-600 text-white shadow-xs'
                  : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
              }`}
            >
              <Layers className="w-3.5 h-3.5" />
              <span>Query Library ({queryCount})</span>
            </button>

            <button
              onClick={() => setActiveSubTab('vocabulary')}
              className={`px-3.5 py-1.5 rounded-lg text-xs font-bold transition-all flex items-center gap-1.5 ${
                activeSubTab === 'vocabulary'
                  ? 'bg-indigo-600 text-white shadow-xs'
                  : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
              }`}
            >
              <BookOpen className="w-3.5 h-3.5" />
              <span>Terminology Intelligence ({terminologyCount})</span>
            </button>

            <button
              onClick={() => setActiveSubTab('quality')}
              className={`px-3.5 py-1.5 rounded-lg text-xs font-bold transition-all flex items-center gap-1.5 ${
                activeSubTab === 'quality'
                  ? 'bg-indigo-600 text-white shadow-xs'
                  : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
              }`}
            >
              <TrendingUp className="w-3.5 h-3.5" />
              <span>Quality &amp; Admission</span>
            </button>

            <button
              onClick={() => setActiveSubTab('logs')}
              className={`px-3.5 py-1.5 rounded-lg text-xs font-bold transition-all flex items-center gap-1.5 ${
                activeSubTab === 'logs'
                  ? 'bg-indigo-600 text-white shadow-xs'
                  : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
              }`}
            >
              <History className="w-3.5 h-3.5" />
              <span>Discovery Cycle History ({logCount})</span>
            </button>
          </div>

          {/* Filters */}
          <div className="flex flex-wrap items-center gap-2">
            <div className="flex items-center gap-2 text-xs">
              <span className="text-slate-500 dark:text-slate-400 flex items-center gap-1 font-medium">
                <Filter className="w-3.5 h-3.5" /> Country:
              </span>
              <select
                value={selectedCountry}
                onChange={e => {
                  // Batch the filter and ledger-page resets so country changes
                  // issue one dashboard fetch, not an old-page fetch plus a reset.
                  setSelectedCountry(e.target.value);
                  setExtractedOffset(0);
                  setExtractedSnapshot(null);
                }}
                className="px-3 py-1.5 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-slate-900 dark:text-white text-xs font-semibold rounded-xl focus:outline-hidden focus:ring-2 focus:ring-indigo-500"
              >
                <option value="All">All Countries</option>
                {countryVocabularies.map(v => (
                  <option key={v.country} value={v.country}>{v.country}</option>
                ))}
              </select>
            </div>

            {activeSubTab === 'library' && (
              <div className="flex items-center gap-2 text-xs">
                <span className="text-slate-500 dark:text-slate-400 font-medium">Collection:</span>
                <select
                  value={selectedCollection}
                  onChange={e => setSelectedCollection(e.target.value)}
                  className="px-3 py-1.5 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-slate-900 dark:text-white text-xs font-semibold rounded-xl focus:outline-hidden focus:ring-2 focus:ring-indigo-500"
                >
                  <option value="ALL">All Collections</option>
                  <option value="PROVEN">Proven Only</option>
                  <option value="EXPERIMENTAL">Experimental Only</option>
                  <option value="REJECTED">Rejected Only</option>
                </select>
              </div>
            )}

            {selectedCountry !== 'All' && activeSubTab === 'library' && (
              <button
                onClick={handleGenerateCandidates}
                disabled={isGeneratingCandidates}
                className="px-3 py-1.5 bg-indigo-50 dark:bg-indigo-950/50 border border-indigo-200 dark:border-indigo-800/80 text-indigo-700 dark:text-indigo-300 hover:bg-indigo-100 font-bold text-xs rounded-xl transition-all flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
              >
                <Sparkles className="w-3.5 h-3.5 text-indigo-500" />
                <span>{isGeneratingCandidates ? 'Generating...' : 'AI Generate Candidates'}</span>
              </button>
            )}
          </div>
        </div>

        {/* --- SUB-TAB 1: QUERY LIBRARY TABLE --- */}
        {activeSubTab === 'library' && (
          <div className="overflow-x-auto rounded-xl border border-slate-200 dark:border-slate-800">
            <table className="w-full text-left border-collapse text-xs">
              <thead className="bg-slate-50 dark:bg-slate-800/80 text-slate-600 dark:text-slate-300 font-extrabold uppercase tracking-wider">
                <tr>
                  <th className="p-3">Query & Intent</th>
                  <th className="p-3">Country</th>
                  <th className="p-3">Collection</th>
                  <th className="p-3 text-center">UCB Score</th>
                  <th className="p-3 text-center">Executions</th>
                  <th className="p-3 text-center">Unique Creators</th>
                  <th className="p-3 text-center">Avg Quality</th>
                  <th className="p-3 text-center">Perf Rating</th>
                  <th className="p-3 text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 dark:divide-slate-800 text-slate-700 dark:text-slate-300">
                {filteredQueries.length === 0 ? (
                  <tr>
                    <td colSpan={9} className="p-8 text-center text-slate-400 dark:text-slate-500">
                      No queries found matching the selected filters. Trigger an autonomous cycle or generate AI candidates!
                    </td>
                  </tr>
                ) : (
                  filteredQueries.map(q => {
                    const badgeColor =
                      q.collection === 'PROVEN'
                        ? 'bg-emerald-100 text-emerald-800 border-emerald-200 dark:bg-emerald-950 dark:text-emerald-300 dark:border-emerald-800/60'
                        : q.collection === 'EXPERIMENTAL'
                        ? 'bg-amber-100 text-amber-800 border-amber-200 dark:bg-amber-950 dark:text-amber-300 dark:border-amber-800/60'
                        : 'bg-rose-100 text-rose-800 border-rose-200 dark:bg-rose-950 dark:text-rose-300 dark:border-rose-800/60';

                    const provenance = parseQueryGenerationProvenance(q.generation_metadata?.generationProvenance);
                    const provenanceTone = provenance?.source === 'AUTOCOMPLETE'
                      ? 'bg-cyan-100 text-cyan-800 border-cyan-200 dark:bg-cyan-950 dark:text-cyan-300 dark:border-cyan-800/60'
                      : provenance?.mode === 'OPEN_WORLD'
                        ? 'bg-indigo-100 text-indigo-800 border-indigo-200 dark:bg-indigo-950 dark:text-indigo-300 dark:border-indigo-800/60'
                        : provenance?.mode === 'REAL_SIGNAL'
                          ? 'bg-emerald-100 text-emerald-800 border-emerald-200 dark:bg-emerald-950 dark:text-emerald-300 dark:border-emerald-800/60'
                          : 'bg-amber-100 text-amber-800 border-amber-200 dark:bg-amber-950 dark:text-amber-300 dark:border-amber-800/60';
                    return (
                      <tr key={q.id} className="hover:bg-slate-50/80 dark:hover:bg-slate-800/40 transition-colors">
                        <td className="p-3 font-semibold text-slate-900 dark:text-white">
                          <div className="font-mono text-xs">{q.query}</div>
                          <div className="mt-1 flex flex-wrap items-center gap-1">
                            <span className="inline-block px-2 py-0.5 text-[10px] font-medium bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-400 rounded-md">
                              {q.intent.replace('_', ' ')}
                            </span>
                            {provenance && (
                              <span
                                className={`inline-flex items-center gap-1 px-2 py-0.5 text-[10px] font-bold border rounded-md ${provenanceTone}`}
                                title={formatQueryGenerationTooltip(provenance)}
                                aria-label={formatQueryGenerationTooltip(provenance)}
                              >
                                <Sparkles className="w-2.5 h-2.5" />
                                {queryGenerationLabel(provenance)} · {provenance.language}
                              </span>
                            )}
                          </div>
                        </td>
                        <td className="p-3 font-medium text-slate-600 dark:text-slate-400">{q.country}</td>
                        <td className="p-3">
                          <span className={`px-2.5 py-1 text-[10px] font-extrabold uppercase tracking-wider rounded-md border ${badgeColor}`}>
                            {q.collection}
                          </span>
                        </td>
                        <td className="p-3 text-center font-mono font-bold text-indigo-600 dark:text-indigo-400">
                          {q.ucb_score ?? '--'}
                        </td>
                        <td className="p-3 text-center font-mono">{q.times_executed}</td>
                        <td className="p-3 text-center font-mono font-semibold text-emerald-600 dark:text-emerald-400">
                          {q.unique_channels_found}
                        </td>
                        <td className="p-3 text-center font-mono font-bold">
                          <span className={q.avg_quality_score >= 60 ? 'text-emerald-600 dark:text-emerald-400' : 'text-slate-500'}>
                            {q.avg_quality_score}/100
                          </span>
                        </td>
                        <td className="p-3 text-center font-mono font-black text-slate-900 dark:text-white">
                          {q.performance_score}/100
                        </td>
                        <td className="p-3 text-right">
                          <select
                            value={q.collection}
                            onChange={e => handleMoveCollection(q.id, e.target.value as any)}
                            className="px-2 py-1 text-[11px] bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-lg text-slate-700 dark:text-slate-300 focus:outline-hidden"
                          >
                            <option value="PROVEN">Set PROVEN</option>
                            <option value="EXPERIMENTAL">Set EXPERIMENTAL</option>
                            <option value="REJECTED">Set REJECTED</option>
                          </select>
                        </td>
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>
        )}

        {/* --- SUB-TAB 2: EXTRACTED VOCABULARY --- */}
        {activeSubTab === 'vocabulary' && (
          <div className="space-y-4">
            <div className="rounded-2xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900/40 p-3">
              <div className="flex items-center justify-between gap-3 pb-2">
                <div>
                  <h4 className="text-xs font-black text-slate-900 dark:text-white">Extraction LCB — accepted and rejected query candidates</h4>
                  <p className="text-[10px] text-slate-500">Source title, extraction decision, standalone eligibility and actual discovery/quota outcomes.</p>
                </div>
                <div className="flex items-center gap-2">
                  {extractedCandidatesError ? (
                    <span className="text-[10px] text-rose-600 dark:text-rose-400">{extractedCandidatesError}</span>
                  ) : (
                    <span className="text-[10px] font-mono text-slate-500">{extractedCandidates.length} rows · page {Math.floor(extractedOffset / 50) + 1}</span>
                  )}
                  <button
                    type="button"
                    onClick={() => setExtractedOffset(Math.max(0, extractedOffset - 50))}
                    disabled={extractedOffset === 0}
                    className="rounded border border-slate-300 px-1.5 py-0.5 text-[10px] disabled:opacity-40 dark:border-slate-600"
                  >Prev</button>
                  <button
                    type="button"
                    onClick={() => setExtractedOffset(extractedOffset + 50)}
                    disabled={extractedCandidates.length < 50}
                    className="rounded border border-slate-300 px-1.5 py-0.5 text-[10px] disabled:opacity-40 dark:border-slate-600"
                  >Next</button>
                  <button
                    type="button"
                    onClick={() => {
                      setExtractedOffset(0);
                      setExtractedSnapshot(null);
                    }}
                    className="rounded border border-slate-300 px-1.5 py-0.5 text-[10px] dark:border-slate-600"
                  >Refresh</button>
                </div>
              </div>
              <div className="max-h-72 overflow-auto rounded-lg border border-slate-200 dark:border-slate-800">
                <table className="w-full text-left text-[10px]">
                  <thead className="sticky top-0 bg-slate-100 dark:bg-slate-800 text-slate-500">
                    <tr><th className="p-1.5">Candidate</th><th className="p-1.5">Market</th><th className="p-1.5">Decision</th><th className="p-1.5">Standalone</th><th className="p-1.5">Sightings (sample)</th><th className="p-1.5">Runs / quota</th><th className="p-1.5">New / quality</th></tr>
                  </thead>
                  <tbody>
                    {extractedCandidatesError ? (
                      <tr><td className="p-2 text-rose-500" colSpan={7}>{extractedCandidatesError}</td></tr>
                    ) : extractedCandidates.length === 0 ? (
                      <tr><td className="p-2 text-slate-500" colSpan={7}>No extraction candidates recorded for this page.</td></tr>
                    ) : extractedCandidates.map(item => (
                      <tr key={item.id} className="border-t border-slate-100 dark:border-slate-800 align-top">
                        <td className="p-1.5">
                          <div className="font-mono font-bold text-slate-800 dark:text-slate-200">{item.candidateText}</div>
                          {item.sourceTitle && <div className="text-[9px] text-slate-400 truncate max-w-[260px]" title={item.sourceTitle}>Source: {item.sourceTitle}</div>}
                        </td>
                        <td className="p-1.5">{item.country}<div className="text-slate-400">{item.language} · {item.script}</div></td>
                        <td className="p-1.5">
                          <span className={item.decision === 'ACCEPTED' ? 'text-emerald-600 dark:text-emerald-400 font-bold' : 'text-rose-600 dark:text-rose-400 font-bold'}>{item.decision}</span>
                          {item.rejectionReasons.length > 0 && <div className="text-[9px] text-rose-500">{item.rejectionReasons.join(', ')}</div>}
                        </td>
                        <td className="p-1.5">{item.standaloneEligible ? 'yes' : 'no'}</td>
                        <td className="p-1.5 font-mono">{item.duplicateCount + 1}</td>
                        <td className="p-1.5 font-mono">{item.runs} / {item.quota}</td>
                        <td className="p-1.5 font-mono">{item.newChannels} / {item.qualityCreators}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
            <p className="text-xs text-slate-500 dark:text-slate-400">
              Canonical terminology is learned from durable production evidence. Promotion requires creator and community diversity; search performance is time-decayed and all lifecycle changes remain auditable.
            </p>
            <p className="text-[11px] text-slate-400 dark:text-slate-500">
              Showing the top {terminology.length} of {terminologyCount} canonical terms. The summary count is independent of this bounded list request.
            </p>
            <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-3">
              {terminology.length === 0 ? (
                <div className="col-span-full p-8 text-center text-slate-400 dark:text-slate-500 border border-dashed border-slate-200 dark:border-slate-800 rounded-2xl">
                  No canonical observations yet. Terms appear after normalized creator, video, enrichment, or human-review evidence is recorded.
                </div>
              ) : (
                terminology.map(item => (
                  <div key={item.id} className="p-3.5 bg-slate-50 dark:bg-slate-800/60 border border-slate-200 dark:border-slate-700/70 rounded-xl space-y-1">
                    <div className="flex items-center justify-between">
                      <span className="text-xs font-black text-slate-900 dark:text-white font-mono">{item.canonical_term}</span>
                      <span className="px-2 py-0.5 text-[10px] font-bold uppercase tracking-wider bg-indigo-100 text-indigo-800 dark:bg-indigo-950 dark:text-indigo-300 rounded-md">
                        {item.lifecycle_status.replaceAll('_', ' ')}
                      </span>
                    </div>
                    <div className="flex items-center justify-between text-[11px] text-slate-500 dark:text-slate-400 pt-1">
                      <span>Country: <strong className="text-slate-700 dark:text-slate-300">{item.country}</strong></span>
                      <span className="font-mono">Trust: <strong className="text-indigo-600 dark:text-indigo-400">T{item.trust_tier}</strong></span>
                    </div>
                    <div className="text-[10px] text-slate-500">{item.language} · {item.script} · {item.term_type} · {item.search_eligible ? 'search eligible' : 'evidence only'}</div>
                    {item.aliases.length > 0 && <div className="text-[10px] text-slate-500">Aliases: {item.aliases.map(alias => alias.alias).join(', ')}</div>}
                    <div className="grid grid-cols-3 gap-1 pt-1 text-center text-[10px] font-mono">
                      <span>{item.distinct_creator_count} creators</span><span>{item.executions} runs</span><span>{Math.round(item.decayed_yield_score * 100)}% yield</span>
                    </div>
                    {item.lifecycle_history[0] && <div className="text-[10px] text-slate-400 pt-1" title={item.lifecycle_history[0].reason}>Last {item.lifecycle_history[0].type.toLowerCase()}: {item.lifecycle_history[0].reason}</div>}
                  </div>
                ))
              )}
            </div>
          </div>
        )}

        {/* --- SUB-TAB 3: QUALITY & ADMISSION (Q6) --- */}
        {activeSubTab === 'quality' && (
          <div className="space-y-4">
            {!qualityDashboard ? (
              qualityDashboardError ? (
                <div className="p-8 text-center border border-dashed border-rose-300 dark:border-rose-800 rounded-2xl space-y-3">
                  <p className="text-sm font-bold text-rose-600 dark:text-rose-400">Could not load the query-quality projection.</p>
                  <p className="text-xs text-slate-500 dark:text-slate-400">{qualityDashboardError}</p>
                  <button
                    onClick={() => fetchData()}
                    className="px-4 py-2 bg-indigo-600 hover:bg-indigo-500 text-white font-bold text-xs rounded-xl shadow-lg transition-all cursor-pointer"
                  >
                    Retry
                  </button>
                </div>
              ) : (
                <div className="p-8 text-center text-slate-400 dark:text-slate-500 border border-dashed border-slate-200 dark:border-slate-800 rounded-2xl">
                  Loading the query-quality projection…
                </div>
              )
            ) : (
              <>
                {qualityDashboardError && (
                  <div className="p-3 text-xs bg-rose-50 dark:bg-rose-900/20 border border-rose-200 dark:border-rose-800 rounded-xl text-rose-700 dark:text-rose-300">
                    Showing the last successful projection. Refresh failed: {qualityDashboardError}
                  </div>
                )}
                {qualityDashboard.truncated && (
                  <div className="p-3 text-xs bg-amber-50 dark:bg-amber-900/20 border border-amber-200 dark:border-amber-800 rounded-xl text-amber-700 dark:text-amber-300">
                    Showing the most recent {qualityDashboard.rowLimit} runs. Older runs are omitted, and every figure above covers only these rows.
                  </div>
                )}
                <p className="text-xs text-slate-500 dark:text-slate-400">
                  Result-level reward is <strong>globally new, in-scope, target-market confirmed creators per 100 quota</strong>.
                  Completed runs without a persisted quality vector are reported as unaccounted, never as zero yield. Admission
                  reasons come from the stored admission; stop reasons come from the persisted page observation.
                </p>

                <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
                  {[
                    { label: 'Confirmed / 100 quota', value: qualityDashboard.totals.confirmedNewCreatorsPer100Quota.toFixed(2), tone: 'text-emerald-600 dark:text-emerald-400' },
                    { label: 'New confirmed creators', value: qualityDashboard.totals.newConfirmedCreators, tone: 'text-emerald-600 dark:text-emerald-400' },
                    { label: 'New quality creators', value: qualityDashboard.totals.newQualityCreators, tone: 'text-indigo-600 dark:text-indigo-400' },
                    { label: 'Zero-quota new confirmed', value: qualityDashboard.totals.zeroQuotaNewConfirmedCreators, tone: 'text-teal-600 dark:text-teal-400' },
                    { label: 'Zero-quota new quality', value: qualityDashboard.totals.zeroQuotaNewQualityCreators, tone: 'text-cyan-600 dark:text-cyan-400' },
                    { label: 'Zero-confirm share', value: `${Math.round(qualityDashboard.totals.zeroConfirmShare * 100)}%`, tone: 'text-amber-600 dark:text-amber-400' },
                    { label: 'Target-market precision', value: qualityDashboard.totals.targetMarketPrecision === null ? 'unknown' : `${Math.round(qualityDashboard.totals.targetMarketPrecision * 100)}%`, tone: 'text-slate-900 dark:text-white' },
                    { label: 'Duplicate ratio', value: `${Math.round(qualityDashboard.totals.duplicateRatio * 100)}%`, tone: 'text-slate-900 dark:text-white' },
                    { label: 'Accounted runs', value: `${qualityDashboard.totals.accountedRuns}/${qualityDashboard.totals.completedRuns}`, tone: 'text-slate-900 dark:text-white' },
                    { label: 'Provider-degraded runs', value: qualityDashboard.totals.providerDegradedRuns, tone: 'text-rose-600 dark:text-rose-400' },
                    // The budget decision is shared across countries. Show the
                    // selected country's own spend separately rather than
                    // comparing it with the global reservation.
                    ...(qualityDashboard.portfolio.countryUnitsUsed == null ? [] : [{
                      label: 'Selected-country portfolio units',
                      value: qualityDashboard.portfolio.countryUnitsUsed.toFixed(2),
                      tone: 'text-slate-900 dark:text-white',
                    }]),
                  ].map(card => (
                    <div key={card.label} className="p-3 bg-slate-50 dark:bg-slate-800/60 border border-slate-200 dark:border-slate-700/70 rounded-xl">
                      <div className="text-[10px] uppercase tracking-wider font-bold text-slate-500 dark:text-slate-400">{card.label}</div>
                      <div className={`text-lg font-black font-mono ${card.tone}`}>{card.value}</div>
                    </div>
                  ))}
                </div>

                <div className="grid grid-cols-1 lg:grid-cols-3 gap-3 text-xs">
                  <div className="p-3.5 bg-slate-50 dark:bg-slate-800/60 border border-slate-200 dark:border-slate-700/70 rounded-xl space-y-1.5">
                    <div className="font-bold text-slate-800 dark:text-slate-200">Portfolio quota</div>
                    <div className="flex justify-between text-slate-500 dark:text-slate-400"><span>Daily quota units</span><span className="font-mono">{qualityDashboard.portfolio.dailyQuotaUnits.toFixed(0)}</span></div>
                    <div className="flex justify-between text-slate-500 dark:text-slate-400"><span>Portfolio reserve</span><span className="font-mono">{qualityDashboard.portfolio.portfolioUnitsReserved.toFixed(1)} ({Math.round(qualityDashboard.portfolio.portfolioRatio * 100)}%)</span></div>
                    <div className="flex justify-between text-slate-500 dark:text-slate-400"><span>Portfolio spent</span><span className="font-mono">{qualityDashboard.portfolio.portfolioUnitsUsed.toFixed(1)}</span></div>
                    <div className={`font-bold ${qualityDashboard.portfolio.withinBudget ? 'text-emerald-600 dark:text-emerald-400' : 'text-rose-600 dark:text-rose-400'}`}>
                      {qualityDashboard.portfolio.withinBudget ? 'Within reserved exploration budget' : 'Exploration budget exceeded'}
                    </div>
                  </div>

                  <div className="p-3.5 bg-slate-50 dark:bg-slate-800/60 border border-slate-200 dark:border-slate-700/70 rounded-xl space-y-1.5">
                    <div className="font-bold text-slate-800 dark:text-slate-200">Selection strategies</div>
                    {Object.entries(qualityDashboard.selection.strategies).length === 0 ? (
                      <div className="text-slate-400">No runs yet.</div>
                    ) : Object.entries(qualityDashboard.selection.strategies).map(([strategy, count]) => (
                      <div key={strategy} className="flex justify-between text-slate-500 dark:text-slate-400"><span className="font-mono">{strategy}</span><span className="font-mono font-bold">{count}</span></div>
                    ))}
                  </div>

                  <div className="p-3.5 bg-slate-50 dark:bg-slate-800/60 border border-slate-200 dark:border-slate-700/70 rounded-xl space-y-1.5">
                    <div className="font-bold text-slate-800 dark:text-slate-200">Stop &amp; admission reasons</div>
                    {qualityDashboard.selection.stopReasons.length === 0 ? (
                      <div className="text-slate-400">No persisted stop reason yet.</div>
                    ) : qualityDashboard.selection.stopReasons.slice(0, 4).map(item => (
                      <div key={`stop-${item.reason}`} className="flex justify-between text-slate-500 dark:text-slate-400"><span className="truncate pr-2" title={item.reason}>{item.reason}</span><span className="font-mono font-bold">{item.count}</span></div>
                    ))}
                    {qualityDashboard.selection.admissionRejections.slice(0, 4).map(item => (
                      <div key={`adm-${item.reason}`} className="flex justify-between text-amber-600 dark:text-amber-400"><span className="truncate pr-2" title={item.reason}>{item.reason}</span><span className="font-mono font-bold">{item.count}</span></div>
                    ))}
                  </div>
                </div>

                <div className="overflow-x-auto rounded-xl border border-slate-200 dark:border-slate-800">
                  <table className="w-full text-left border-collapse text-xs">
                    <thead className="bg-slate-50 dark:bg-slate-800/80 text-slate-600 dark:text-slate-300 font-extrabold uppercase tracking-wider">
                      <tr>
                        <th className="p-3">Query / Country</th>
                        <th className="p-3">Status</th>
                        <th className="p-3">Strategy</th>
                        <th className="p-3">Admission</th>
                        <th className="p-3 text-center">Confirmed / 100</th>
                        <th className="p-3">Stop reason</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100 dark:divide-slate-800 text-slate-700 dark:text-slate-300">
                      {qualityDashboard.rows.length === 0 ? (
                        <tr><td colSpan={6} className="p-8 text-center text-slate-400">No query runs recorded yet.</td></tr>
                      ) : qualityDashboard.rows.slice(0, 50).map(run => (
                        <tr key={run.runId} className="hover:bg-slate-50/80 dark:hover:bg-slate-800/40">
                          <td className="p-3">
                            <div className="font-mono font-semibold text-slate-900 dark:text-white">{run.query || `#${run.queryId}`}</div>
                            <div className="text-[10px] text-slate-500">{run.country}</div>
                          </td>
                          <td className="p-3">
                            <span className={`px-2 py-0.5 text-[10px] font-bold rounded-md ${
                              run.status === 'COMPLETED' ? 'bg-emerald-100 text-emerald-800 dark:bg-emerald-950 dark:text-emerald-300'
                                : run.status === 'FAILED' ? 'bg-rose-100 text-rose-800 dark:bg-rose-950 dark:text-rose-300'
                                  : 'bg-amber-100 text-amber-800 dark:bg-amber-950 dark:text-amber-300'
                            }`}>{run.status}</span>
                            {run.status === 'COMPLETED' && !run.accounted && <div className="text-[10px] text-amber-600 mt-1">unaccounted</div>}
                          </td>
                          <td className="p-3 font-mono text-[11px]">{run.selectionStrategy}</td>
                          <td className="p-3 text-[10px]">
                            <div className="font-mono">{run.admission?.tier || 'NO ADMISSION'}</div>
                            <div className="text-slate-500 truncate max-w-[180px]" title={run.admission?.compositionFamily || ''}>{run.admission?.compositionFamily || '—'}</div>
                          </td>
                          <td className="p-3 text-center font-mono font-bold">
                            {run.accounted && run.qualityVector && !run.qualityVector.failedRun && !run.qualityVector.providerDegraded && run.qualityVector.quotaUsed > 0
                              ? run.qualityVector.confirmedNewCreatorsPer100Quota.toFixed(2)
                              : '—'}
                          </td>
                          <td className="p-3 text-[10px] text-slate-500 max-w-[220px] truncate" title={run.stopReason || run.selectionReason}>
                            {run.stopReason || '—'}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </>
            )}
          </div>
        )}

        {/* --- SUB-TAB 4: DISCOVERY CYCLE LOGS --- */}
        {activeSubTab === 'logs' && (
          <div className="space-y-3">
            <p className="text-xs text-slate-500 dark:text-slate-400">
              Complete execution history of quota-paced autonomous producer cycles running every {(status.effectiveSchedulerIntervalMinutes ?? status.schedulerIntervalMinutes) ?? 5} minutes.
            </p>
            <div className="space-y-2">
              {logs.length === 0 ? (
                <div className="p-8 text-center text-slate-400 dark:text-slate-500 border border-dashed border-slate-200 dark:border-slate-800 rounded-2xl">
                  No execution logs recorded yet. Trigger a manual cycle or wait for the {(status.effectiveSchedulerIntervalMinutes ?? status.schedulerIntervalMinutes) ?? 5}-minute autonomous producer.
                </div>
              ) : (
                logs.map(log => (
                  <div key={log.id} className="p-4 bg-slate-50 dark:bg-slate-800/50 border border-slate-200 dark:border-slate-700/60 rounded-xl space-y-2 text-xs">
                    <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 border-b border-slate-200 dark:border-slate-700/50 pb-2">
                      <div className="flex items-center gap-2">
                        <span className="font-extrabold text-slate-900 dark:text-white font-mono">"{log.query}"</span>
                        <span className="px-2 py-0.5 text-[10px] font-semibold bg-slate-200 dark:bg-slate-700 text-slate-700 dark:text-slate-300 rounded-md">
                          {log.country}
                        </span>
                      </div>
                      <span className="text-[11px] font-mono text-slate-400">
                        {new Date(log.executed_at).toLocaleString()}
                      </span>
                    </div>

                    <div className="flex flex-wrap items-center gap-4 text-slate-600 dark:text-slate-300 font-mono text-[11px]">
                      <span>Discovered: <strong>{log.channels_discovered}</strong></span>
                      <span>Unique New: <strong className="text-emerald-600 dark:text-emerald-400">{log.unique_new_channels}</strong></span>
                      <span>Quality Creators: <strong className="text-indigo-600 dark:text-indigo-400">{log.quality_creators_discovered}</strong></span>
                      <span>Communities Found: <strong className="text-amber-600 dark:text-amber-400">{log.communities_discovered}</strong></span>
                      <span>Cycle Score: <strong className="text-slate-900 dark:text-white">{log.cycle_quality_score}/100</strong></span>
                    </div>

                    {log.logs && log.logs.length > 0 && (
                      <div className="p-2.5 bg-slate-900 text-slate-300 font-mono text-[11px] rounded-lg overflow-x-auto space-y-0.5">
                        {log.logs.map((l, i) => (
                          <div key={i}>{l}</div>
                        ))}
                      </div>
                    )}
                  </div>
                ))
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  );
};
