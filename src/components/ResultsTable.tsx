import { apiFetch } from '../apiClient';
import { discordCandidateDisplayUrl } from '../utils/discordLocator';
import React, { useEffect, useMemo, useState } from 'react';
import { ChannelRecord, ReviewQueueItem } from '../types';
import { communityIntentDisplay } from './communityIntentDisplay';
import { ExternalLink, RefreshCw, Eye, Copy, Check, Search, CheckCircle2, XCircle, ShieldAlert, X, ChevronRight } from 'lucide-react';
import { responseError, submitReviewDecision } from '../reviewDecision';
import { formatFoundAgo, formatLastVerifiedAgo } from '../utils/relativeTime';
import { classifierDisplayLabelWithVersion } from '../classifierLabels';
import { isConfirmedDiscordInvite } from '../discordInviteView';

interface Props {
  channels: ChannelRecord[];
  onRecheck: (channelId: string) => Promise<void>;
  onInspect: (channel: ChannelRecord) => void;
  onReviewCompleted?: () => Promise<void>;
  reviewEnabled?: boolean;
  pendingReviewCount?: number;
  onFiltersChange?: (filters:DashboardChannelFilters)=>void;
}
export interface DashboardChannelFilters {search:string;country:string;countryStatus:string;tradingStatus:string;discordStatus:string;scanStatus:string;recentInvites?:boolean}

type ReviewAction = 'approve' | 'reject' | 'force-rescan' | 'request-rescan';

export const ResultsTable: React.FC<Props> = ({ channels, onRecheck, onInspect, onReviewCompleted, reviewEnabled = false, pendingReviewCount, onFiltersChange }) => {
  const [searchTerm, setSearchTerm] = useState('');
  const [selectedCountry, setSelectedCountry] = useState('ALL');
  const [selectedCountryStatus, setSelectedCountryStatus] = useState('ALL');
  const [selectedTradingStatus, setSelectedTradingStatus] = useState('ALL');
  const [selectedDiscordStatus, setSelectedDiscordStatus] = useState('ALL');
  const [selectedScanStatus, setSelectedScanStatus] = useState('ALL');
  const [recentInvites, setRecentInvites] = useState(false);

  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [recheckingId, setRecheckingId] = useState<string | null>(null);
  const [reviewToken, setReviewToken] = useState(() => localStorage.getItem('review-token') || '');
  const [reviewer, setReviewer] = useState(() => localStorage.getItem('reviewer-id') || '');
  const [reviewerDefaultsAvailable, setReviewerDefaultsAvailable] = useState<boolean | null>(null);
  const [pendingReviewOnly, setPendingReviewOnly] = useState(false);
  const [reviewBusy, setReviewBusy] = useState<string | null>(null);
  const [reviewError, setReviewError] = useState('');
  const [reviewSuccess, setReviewSuccess] = useState('');
  const [reviewDetails, setReviewDetails] = useState<ReviewQueueItem | null>(null);
  const [decidedChannelIds, setDecidedChannelIds] = useState<Set<string>>(() => new Set());
  const [reasonCatalog,setReasonCatalog]=useState<{version:string;actions:Record<'APPROVE'|'REJECT',Array<{code:string;label:string;allowsOther?:boolean}>>}|null>(null);
  const [pendingDecision,setPendingDecision]=useState<{channelId:string;action:'approve'|'reject';details?:ReviewQueueItem}|null>(null);
  const [reasonCode,setReasonCode]=useState('');const [reasonOther,setReasonOther]=useState('');const [decisionNotes,setDecisionNotes]=useState('');

  const countries = useMemo(()=>Array.from(new Set(channels.map(c => c.country))),[channels]);

  useEffect(() => {
    if (!reviewEnabled) return;
    let active = true;
    apiFetch('/api/reviewer-credentials')
      .then(response => response.ok ? response.json() : Promise.reject())
      .then(({ defaultsAvailable }) => { if (active) setReviewerDefaultsAvailable(Boolean(defaultsAvailable)); })
      .catch(() => { if (active) setReviewerDefaultsAvailable(false); });
    return () => { active = false; };
  }, [reviewEnabled]);

  useEffect(()=>{if(!reviewEnabled||(!reviewerDefaultsAvailable&&(!reviewToken||!reviewer)))return;apiFetch('/api/review-reasons',{headers:reviewHeaders()}).then(r=>r.ok?r.json():Promise.reject()).then(setReasonCatalog).catch(()=>setReasonCatalog(null));},[reviewEnabled,reviewerDefaultsAvailable,reviewToken,reviewer]);

  useEffect(()=>{if(!onFiltersChange)return;const timer=setTimeout(()=>onFiltersChange({search:searchTerm,country:selectedCountry,countryStatus:selectedCountryStatus,tradingStatus:selectedTradingStatus,discordStatus:selectedDiscordStatus,scanStatus:selectedScanStatus,recentInvites}),200);return()=>clearTimeout(timer);},[searchTerm,selectedCountry,selectedCountryStatus,selectedTradingStatus,selectedDiscordStatus,selectedScanStatus,recentInvites,onFiltersChange]);

  const filteredChannels = useMemo(()=>channels.filter(c => {
    const matchesSearch = c.channel_name.toLowerCase().includes(searchTerm.toLowerCase()) ||
      c.youtube_url.toLowerCase().includes(searchTerm.toLowerCase());

    const matchesCountry = selectedCountry === 'ALL' || c.country === selectedCountry;
    const matchesCountryStatus = selectedCountryStatus === 'ALL' || c.country_status === selectedCountryStatus;
    const matchesTradingStatus = selectedTradingStatus === 'ALL' || c.trading_status === selectedTradingStatus;
    const matchesDiscordStatus = selectedDiscordStatus === 'ALL'
      || (selectedDiscordStatus === 'INVITE_OWNED_BY_ANOTHER_CHANNEL'
        ? Boolean(c.discord_duplicate_owner_channel_id)
        : c.discord_status === selectedDiscordStatus);
    const matchesScanStatus = selectedScanStatus === 'ALL' || c.scan_status === selectedScanStatus;
    const matchesLowAudienceVisibility = selectedScanStatus === 'SKIPPED_LOW_AUDIENCE' || c.scan_status !== 'SKIPPED_LOW_AUDIENCE';
    const matchesReviewView = !pendingReviewOnly || (c.scan_status === 'NEEDS_REVIEW' && !decidedChannelIds.has(c.channel_id));
    const matchesRecentInvites = !recentInvites || isConfirmedDiscordInvite(c);

    return matchesSearch && matchesCountry && matchesCountryStatus && matchesTradingStatus && matchesDiscordStatus && matchesScanStatus && matchesLowAudienceVisibility && matchesReviewView && matchesRecentInvites;
  }),[channels,searchTerm,selectedCountry,selectedCountryStatus,selectedTradingStatus,selectedDiscordStatus,selectedScanStatus,pendingReviewOnly,decidedChannelIds,recentInvites]);

  const hasLongDiscordInvite = useMemo(()=>filteredChannels.some(c => {
    const invite = c.discord_invite;
    return Boolean(invite && invite.replace(/^https?:\/\//, '').replace(/^www\./, '').length > 24);
  }),[filteredChannels]);

  const visibleChannelIds = useMemo(()=>new Set(filteredChannels.map(c=>c.channel_id)),[filteredChannels]);

  const handleCopyLink = (url: string, id: string) => {
    navigator.clipboard.writeText(url);
    setCopiedId(id);
    setTimeout(() => setCopiedId(null), 2000);
  };

  const reviewHeaders = (): Record<string, string> => reviewerDefaultsAvailable
    ? {}
    : { Authorization: `Bearer ${reviewToken}`, 'X-Reviewer-Id': reviewer };

  const loadReviewDetails = async (channelId: string) => {
    setReviewError('');
    const response = await apiFetch(`/api/reviews/${encodeURIComponent(channelId)}`, { headers: reviewHeaders() });
    if (!response.ok) throw new Error(await responseError(response));
    return response.json() as Promise<ReviewQueueItem>;
  };

  const openReviewDetails = async (channelId: string) => {
    if (!reviewerDefaultsAvailable && (!reviewToken || !reviewer)) {
      setReviewError('Enter a reviewer API token and reviewer identity to inspect or decide reviews.');
      return;
    }
    setReviewBusy(`${channelId}:details`);
    try {
      setReviewDetails(await loadReviewDetails(channelId));
    } catch (error) {
      setReviewError(error instanceof Error ? error.message : 'Unable to load review details.');
    } finally {
      setReviewBusy(null);
    }
  };

  const handleReviewAction = async (channelId: string, action: ReviewAction, currentDetails?: ReviewQueueItem,structured?:{code:string;other?:string;notes?:string}) => {
    if (!reviewerDefaultsAvailable && (!reviewToken || !reviewer)) {
      setReviewError('Enter a reviewer API token and reviewer identity before making a decision.');
      return;
    }

    const reason = action==='force-rescan'||action==='request-rescan'?window.prompt(action==='force-rescan'?'Reason for force rescan':'Reason for requesting more evidence')?.trim():undefined;
    if((action==='force-rescan'||action==='request-rescan')&&!reason)return;
    setReviewError('');
    setReviewSuccess('');
    setReviewBusy(`${channelId}:${action}`);

    try {
      const details = currentDetails || await loadReviewDetails(channelId);
      const result = await submitReviewDecision(
        { channelId, action, reviewVersion: details.reviewVersion, reason,reviewReasonCode:structured?.code,reviewReasonVersion:structured?reasonCatalog?.version:undefined,reviewReasonOther:structured?.other,notes:structured?.notes },
        apiFetch,
        reviewHeaders()
      );
      setReviewDetails(null);
      setPendingDecision(null);
      setDecidedChannelIds(previous => new Set(previous).add(channelId));
      const label = action === 'approve' ? 'approved' : action === 'reject' ? 'rejected' : action === 'request-rescan' ? 'queued for another evidence pass' : 'queued for rescan';
      setReviewSuccess(`${details.channelName} was ${label}. Channel status is ${result.channel.tradingStatus}; it has been removed from the pending review queue.`);
      // Optimistic state above is immediate; server-backed counts and rows follow.
      void onReviewCompleted?.().catch(error => setReviewError(error instanceof Error ? `Decision saved, but refresh failed: ${error.message}` : 'Decision saved, but refresh failed.'));
    } catch (error) {
      setReviewError(error instanceof Error ? error.message : 'Unable to complete the review action.');
      try {
        setReviewDetails(await loadReviewDetails(channelId));
      } catch {
        // The action error remains the useful message if refreshed details are unavailable.
      }
    } finally {
      setReviewBusy(null);
    }
  };
  const beginDecision=(channelId:string,action:'approve'|'reject',details?:ReviewQueueItem)=>{if(!reasonCatalog){setReviewError('The governed review-reason catalog is unavailable. Refresh before deciding.');return;}const first=reasonCatalog.actions[action.toUpperCase() as 'APPROVE'|'REJECT'][0]?.code||'';setReasonCode(first);setReasonOther('');setDecisionNotes('');setPendingDecision({channelId,action,details});};

  const handleRecheckClick = async (channel: ChannelRecord) => {
    if (channel.scan_status === 'LOCKED') return;
    setRecheckingId(channel.channel_id);
    try {
      await onRecheck(channel.channel_id);
    } finally {
      setRecheckingId(null);
    }
  };

  return (
    <div className="space-y-4">
      
      {/* Search & Filter Toolbar */}
      <div className="p-4 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 shadow-xs space-y-3">
        {reviewEnabled && (
          <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3 pb-3 border-b border-slate-100 dark:border-slate-800">
            <div>
              <div className="flex items-center gap-2 font-bold text-sm text-slate-900 dark:text-white">
                <ShieldAlert className="w-4 h-4 text-amber-500" />
                Human review
              </div>
              <p className="text-[11px] text-slate-500 mt-0.5">Review channels awaiting a decision directly in the table.</p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              {reviewerDefaultsAvailable === false && <input
                aria-label="Reviewer API token"
                type="password"
                value={reviewToken}
                onChange={event => {
                  setReviewToken(event.target.value);
                  localStorage.setItem('review-token', event.target.value);
                }}
                placeholder="Reviewer API token"
                className="w-44 px-2.5 py-1.5 text-xs rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800"
              />}
              {reviewerDefaultsAvailable === false && <input
                aria-label="Reviewer identity"
                value={reviewer}
                onChange={event => {
                  setReviewer(event.target.value);
                  localStorage.setItem('reviewer-id', event.target.value);
                }}
                placeholder="Reviewer identity"
                className="w-40 px-2.5 py-1.5 text-xs rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800"
              />}
              <button
                type="button"
                onClick={() => setPendingReviewOnly(value => !value)}
                className={`px-3 py-1.5 text-xs font-semibold rounded-lg border transition-colors ${pendingReviewOnly ? 'bg-violet-600 border-violet-600 text-white' : 'border-violet-200 dark:border-violet-800 text-violet-700 dark:text-violet-300 hover:bg-violet-50 dark:hover:bg-violet-950'}`}
              >
                Pending review ({pendingReviewCount ?? '—'})
              </button>
            </div>
          </div>
        )}
        {reviewEnabled && reviewError && (
          <div role="alert" className="flex items-center justify-between gap-3 rounded-lg bg-rose-50 dark:bg-rose-950/40 px-3 py-2 text-xs text-rose-700 dark:text-rose-300">
            <span>{reviewError}</span>
            <button type="button" onClick={() => setReviewError('')} aria-label="Dismiss review error"><X className="w-3.5 h-3.5" /></button>
          </div>
        )}
        {reviewEnabled && reviewSuccess && (
          <div role="status" className="flex items-center justify-between gap-3 rounded-lg bg-emerald-50 dark:bg-emerald-950/40 px-3 py-2 text-xs text-emerald-700 dark:text-emerald-300">
            <span>{reviewSuccess}</span>
            <button type="button" onClick={() => setReviewSuccess('')} aria-label="Dismiss review success"><X className="w-3.5 h-3.5" /></button>
          </div>
        )}
        <div className="flex flex-col md:flex-row gap-3 items-center justify-between">
          
          {/* Search Input */}
          <div className="relative w-full md:w-72">
            <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
            <input
              type="text"
              value={searchTerm}
              onChange={e => setSearchTerm(e.target.value)}
              placeholder="Filter channels by name..."
              className="w-full pl-9 pr-3 py-2 text-xs rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 text-slate-900 dark:text-white focus:outline-hidden focus:ring-2 focus:ring-indigo-500"
            />
          </div>

          {/* Filters Row */}
          <div className="flex flex-wrap items-center gap-2 w-full md:w-auto">
            {/* Country Filter */}
            <select
              value={selectedCountry}
              onChange={e => setSelectedCountry(e.target.value)}
              className="px-2.5 py-1.5 text-xs rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 text-slate-800 dark:text-slate-200"
            >
              <option value="ALL">All Countries</option>
              {countries.map(c => (
                <option key={c} value={c}>{c}</option>
              ))}
            </select>

            {/* Country Status */}
            <select
              value={selectedCountryStatus}
              onChange={e => setSelectedCountryStatus(e.target.value)}
              className="px-2.5 py-1.5 text-xs rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 text-slate-800 dark:text-slate-200"
            >
              <option value="ALL">Country Status (All)</option>
              <option value="CONFIRMED">CONFIRMED (80%+)</option>
              <option value="LIKELY">LIKELY (60-79%)</option>
              <option value="UNCERTAIN">UNCERTAIN (40-59%)</option>
              <option value="REJECTED">REJECTED (Hard Gate)</option>
            </select>

            {/* Trading Domain Status Filter */}
            <select
              value={selectedTradingStatus}
              onChange={e => setSelectedTradingStatus(e.target.value)}
              className="px-2.5 py-1.5 text-xs rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 text-slate-800 dark:text-slate-200"
            >
              <option value="ALL">Trading Relevance (All)</option>
              <option value="TRADING_CONFIRMED">TRADING CONFIRMED</option>
              <option value="NON_TRADING">NON-TRADING (Filtered Out)</option>
              <option value="UNCERTAIN">UNCERTAIN</option>
              <option value="NEEDS_REVIEW">NEEDS REVIEW</option>
            </select>

            {onFiltersChange && (
              <button
                type="button"
                aria-pressed={recentInvites}
                aria-label="Sort by recently confirmed Discord invites, newest first"
                title="Show only confirmed, validated Discord invites sorted by first successful validation time. The selected Discord category still applies."
                onClick={() => setRecentInvites(value => !value)}
                className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-semibold rounded-lg border transition-colors ${recentInvites ? 'border-indigo-600 bg-indigo-600 text-white' : 'border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 text-slate-700 dark:text-slate-200 hover:border-indigo-300 dark:hover:border-indigo-700'}`}
              >
                <CheckCircle2 className="h-3.5 w-3.5" />
                Recently confirmed
              </button>
            )}

            {/* Discord Status */}
            <select
              value={selectedDiscordStatus}
              onChange={e => setSelectedDiscordStatus(e.target.value)}
              className="px-2.5 py-1.5 text-xs rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 text-slate-800 dark:text-slate-200"
            >
              <option value="ALL">Discord Status (All)</option>
              <option value="ACTIVE">ACTIVE (50+ members)</option>
              <option value="ACTIVE_LOW_VOLUME">ACTIVE LOW VOL (&lt;50 members)</option>
              <option value="UNCERTAIN">UNCERTAIN (Ambiguous Niche)</option>
              <option value="NON_TRADING">NON_TRADING (Irrelevant Niche)</option>
              <option value="NOT_FOUND">NOT FOUND</option>
              <option value="INVITE_OWNED_BY_ANOTHER_CHANNEL">INVITE OWNED BY ANOTHER CHANNEL</option>
              <option value="PENDING">PENDING</option>
              <option value="DEAD">DEAD / Expired</option>
            </select>

            {/* Scan Status */}
            <select
              value={selectedScanStatus}
              onChange={e => setSelectedScanStatus(e.target.value)}
              className="px-2.5 py-1.5 text-xs rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 text-slate-800 dark:text-slate-200"
            >
              <option value="ALL">Scan Status (All)</option>
              <option value="COMPLETED">COMPLETED</option>
              <option value="SKIPPED_EXCLUDED">SKIPPED (Excluded Country)</option>
              <option value="SKIPPED_NON_TRADING">SKIPPED (Non-Trading)</option>
              <option value="SKIPPED_LOW_AUDIENCE">LOW AUDIENCE (Skipped &lt;30)</option>
              <option value="PENDING">PENDING</option>
              <option value="LOCKED">LOCKED</option>
              <option value="ENRICHMENT_PENDING">ENRICHMENT PENDING</option>
              <option value="ENRICHING">ENRICHING</option>
              <option value="PROVIDER_DEFERRED">PROVIDER DEFERRED (Waiting for provider recovery)</option>
              <option value="NEEDS_REVIEW">NEEDS REVIEW</option>
              <option value="FAILED">FAILED</option>
              <option value="FAILED_PERMANENT">FAILED_PERMANENT</option>
            </select>
          </div>

        </div>
      </div>

      {/* Table Section */}
      <div className="rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 overflow-hidden shadow-xs">
        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs">
            
            <thead className="bg-slate-50 dark:bg-slate-800/60 border-b border-slate-200 dark:border-slate-800 text-slate-600 dark:text-slate-400 font-semibold uppercase tracking-wider text-[10px]">
              <tr>
                <th className="py-3 px-4">Channel & YouTube</th>
                <th className="py-3 px-4">Trading Relevance</th>
                <th className="py-3 px-4">Country & Confidence</th>
                <th className="py-3 px-4">Creator Quality</th>
                <th className="py-3 px-4">Discord Status & Invite</th>
                <th className="py-3 px-4">Scan Status</th>
                <th className="py-3 px-4">Last Scanned</th>
                <th className="py-3 px-4 text-right">Actions</th>
              </tr>
            </thead>

            <tbody className="divide-y divide-slate-100 dark:divide-slate-800/80">
              {filteredChannels.length === 0 ? (
                <tr>
                  <td colSpan={8} className="py-12 text-center text-slate-500 dark:text-slate-400">
                    {pendingReviewOnly ? 'No channels are awaiting human review.' : recentInvites ? 'No confirmed, validated Discord invites match the selected filters.' : 'No validated channels match the selected filters.'}
                  </td>
                </tr>
              ) : (
                filteredChannels.map(c => {
                  const foundAge = formatFoundAgo(c.discord_invite_first_validated_at);
                  const lastVerifiedAge = formatLastVerifiedAgo(c.discord_invite_last_verified_at);
                  const revalidationUncertain = Boolean(c.discord_invite_revalidation_uncertain);
                  const retryReconciliationRequired = c.community_retry_job_reconciliation_status === 'RECONCILIATION_REQUIRED';
                  const retryReconciliationReason = c.community_retry_job_reconciliation_reason || 'Legacy community retry was reclassified by the governed reconciliation pass.';
                  const automaticRetryActive = !retryReconciliationRequired && (c.community_retry_job_status === 'PENDING' || c.community_retry_job_status === 'PROCESSING');
                  const automaticRetryDue = !retryReconciliationRequired && c.community_retry_job_status === 'PENDING'
                    && !!c.community_retry_job_run_after
                    && Date.parse(c.community_retry_job_run_after) <= Date.now();
                  const automaticRetryTerminal = c.community_retry_job_status === 'FAILED';
                  const automaticRetryBudgetExhausted = automaticRetryTerminal
                    && c.community_retry_job_attempts != null
                    && c.community_retry_job_max_attempts != null
                    && c.community_retry_job_attempts >= c.community_retry_job_max_attempts;
                  const retryReasonLabel = c.community_retry_job_retry_reason?.replaceAll('_', ' ') || 'LEGACY UNCLASSIFIED';
                  const retryReconciliationLabel = c.community_retry_job_reconciliation_status === 'RECONCILIATION_REQUIRED'
                    ? `${c.community_retry_job_reconciliation_code || 'STALE_RETRY'} · RECONCILIATION REQUIRED`
                    : '';
                  const communityIntent = communityIntentDisplay(c);
                  const selectedInviteConflict = Boolean(c.discord_selected_invite_conflict);
                  const genericDiscordStatus = selectedInviteConflict
                    ? 'Selected invite owned by another channel'
                    : c.discord_duplicate_owner_channel_id
                    ? 'Second invite owned elsewhere'
                    : c.discord_discovery_status === 'DISCOVERED_VALIDATION_FAILED'
                    ? 'Discovered · validation failed'
                    : c.discord_discovery_status === 'VALIDATED' && c.discord_status === 'UNCERTAIN'
                    ? 'Discovered · validation ambiguous'
                    : c.discord_discovery_status === 'VALIDATED'
                    ? 'Discovered · validation completed'
                    : c.discord_status === 'UNCERTAIN' && (c.discord_validation_status === 'RETRY_PENDING' || c.discord_validation_status === 'FAILED_OPERATIONAL') && !c.discord_candidate_locator && !c.discord_invite
                    ? 'Website acquisition incomplete'
                    : (c.discord_validation_status === 'NOT_STARTED' || !c.discord_validation_status) && c.scan_status !== 'COMPLETED' && c.scan_status !== 'FAILED' && c.scan_status !== 'FAILED_PERMANENT' && !c.discord_candidate_locator && !c.discord_invite
                    ? 'Not yet inspected'
                    : communityIntent.present && !c.discord_invite && !c.discord_candidate_locator
                    ? 'No Discord invite · community indicated'
                    : c.scan_status === 'COMPLETED' && c.discord_validation_status === 'COMPLETED' && !c.discord_candidate_locator && !c.discord_invite && !communityIntent.present && !c.discord_duplicate_owner_channel_id
                    ? 'Clean inspection · no community found'
                    : 'Not discovered';
                  const discordExpandedDetails = (
                    <div className="mt-1 space-y-0.5 border-t border-slate-200 pt-1 text-slate-600 dark:border-slate-700 dark:text-slate-300">
                      {c.discord_liveness_status && c.discord_liveness_status !== 'NOT_CHECKED' && <div>Liveness: <b>{c.discord_liveness_status.replaceAll('_', ' ')}</b></div>}
                      {c.discord_relevance_status && c.discord_relevance_status !== 'NOT_CHECKED' && <div>Relevance: <b>{c.discord_relevance_status.replaceAll('_', ' ')}</b></div>}
                      {retryReconciliationRequired && <div className="font-semibold text-rose-600" title={retryReconciliationReason}>{retryReconciliationLabel || 'STALE_RETRY · RECONCILIATION REQUIRED'} · reason: {retryReasonLabel}</div>}
                      {retryReconciliationRequired && <div className="text-slate-500">{retryReconciliationReason}</div>}
                      {!retryReconciliationRequired && (c.scan_status === 'FAILED' || c.scan_status === 'FAILED_PERMANENT' || c.scan_status === 'ENRICHMENT_PENDING') && c.discord_validation_status === 'RETRY_PENDING' && (automaticRetryActive || automaticRetryTerminal) && <div className="font-semibold text-amber-600">{automaticRetryActive ? `Automatic retry ${c.community_retry_job_status === 'PROCESSING' ? 'in progress' : automaticRetryDue ? 'due now' : 'queued'} · reason: ${retryReasonLabel}` : automaticRetryTerminal ? automaticRetryBudgetExhausted ? `Automatic retry budget exhausted · governed recovery available · reason: ${retryReasonLabel}` : `Automatic retry stopped after terminal failure · governed recovery available · reason: ${retryReasonLabel}` : `No automatic retry queued · reason: ${retryReasonLabel} · governed recovery available`}</div>}
                      {!retryReconciliationRequired && c.discord_validation_status === 'RETRY_PENDING' && retryReconciliationLabel && <div className="font-semibold text-rose-600">{retryReconciliationLabel}</div>}
                      {retryReconciliationRequired && c.community_retry_job_attempts != null && c.community_retry_job_max_attempts != null && <div className="text-slate-500">Historical retry attempts preserved: {c.community_retry_job_attempts}/{c.community_retry_job_max_attempts}</div>}
                      {!retryReconciliationRequired && (c.scan_status === 'FAILED' || c.scan_status === 'FAILED_PERMANENT' || c.scan_status === 'ENRICHMENT_PENDING') && c.discord_validation_status === 'RETRY_PENDING' && (automaticRetryActive || automaticRetryTerminal) && c.community_retry_job_attempts != null && c.community_retry_job_max_attempts != null && <div className="text-slate-500">{c.community_retry_job_attempts === 0 && (c.community_retry_job_execution_count || 0) === 0 ? `Pending · not yet executed (0/${c.community_retry_job_max_attempts})${c.community_retry_job_run_after && c.community_retry_job_status === 'PENDING' ? ` · next ${new Date(c.community_retry_job_run_after).toLocaleString()}` : ''}` : `Retry-window attempts: ${c.community_retry_job_attempts}/${c.community_retry_job_max_attempts}`}{c.community_retry_job_attempts > 0 && c.community_retry_job_run_after && c.community_retry_job_status === 'PENDING' ? ` · ${automaticRetryDue ? 'due' : 'next'} ${new Date(c.community_retry_job_run_after).toLocaleString()}` : ''}</div>}
                      {!retryReconciliationRequired && (c.scan_status === 'FAILED' || c.scan_status === 'FAILED_PERMANENT' || c.scan_status === 'ENRICHMENT_PENDING') && c.discord_validation_status === 'RETRY_PENDING' && (automaticRetryActive || automaticRetryTerminal) && c.community_retry_job_execution_count != null && <div className="text-slate-500" title="Worker claims = every time a worker picked up this retry (each claim is recorded). Capacity deferrals = claims rejected before any acquisition ran (browser/quota unavailable; they never consume the attempts budget). Executed attempts = claims carrying durable proof that community inspection actually began (marked at the inspection boundary, then completed or failed with a real error); bare claims, deferrals, stale recoveries, and pre-dispatch failures are never counted.">Worker claims: {c.community_retry_job_execution_count} · capacity deferrals: {c.community_retry_job_deferral_count || 0} · executed attempts: {c.community_retry_job_executed_count ?? Math.max(0, (c.community_retry_job_execution_count || 0) - (c.community_retry_job_deferral_count || 0))}{c.community_retry_job_last_execution_status ? ` · last ${c.community_retry_job_last_execution_status.toLowerCase()}` : ''}</div>}
                      {c.discord_liveness_status === 'INVALID_OBSERVED' && <div className="text-amber-600">Invalid observation awaiting confirmation</div>}
                      {c.discord_candidate_type && <div className="text-slate-400">Locator: {c.discord_candidate_type.replaceAll('_', ' ')}</div>}
                      {c.discord_candidate_locator && !c.discord_invite && c.discord_liveness_status === 'ACTIVE' && <div className="mt-0.5 max-w-48 truncate font-mono text-slate-500" title={c.discord_candidate_locator}>Validated candidate: {c.discord_candidate_locator.replace(/^https?:\/\//, '')}</div>}
                      {(c.discord_candidates?.length || 0) > 0 && <details className="mt-1"><summary className="cursor-pointer font-semibold text-indigo-600">{c.discord_candidates!.length} candidate{c.discord_candidates!.length === 1 ? '' : 's'} · view</summary><div className="mt-1 min-w-0 space-y-1">{c.discord_candidates!.map(candidate => <div key={candidate.candidate_id} className="rounded border border-slate-200 p-1.5 dark:border-slate-700"><div className="font-mono break-all">{discordCandidateDisplayUrl(candidate) || candidate.normalized_locator} {candidate.selected && <b className="text-emerald-600">· SELECTED</b>}</div><div>{candidate.source_observations?.map(item => item.sourceSurface).filter(Boolean).join(', ') || candidate.source_surface || 'Unknown source'} · {candidate.candidate_status} · {candidate.validation_status}</div><div>Liveness: {candidate.liveness_status} · Relevance: {candidate.relevance_status} · Attempts: {candidate.attempt_count}</div><div>{candidate.retryable ? 'Retryable' : 'Terminal'}{candidate.last_checked ? ` · ${new Date(candidate.last_checked).toLocaleString()}` : ''}</div>{candidate.failure_reason && <div className="text-rose-600">{candidate.failure_reason}</div>}</div>)}</div></details>}
                    </div>
                  );
                  const duplicateOwnerName = c.discord_duplicate_owner_channel_id
                    ? (c.discord_duplicate_owner_channel_name
                      || channels.find(item => item.channel_id === c.discord_duplicate_owner_channel_id)?.channel_name
                      || 'another channel')
                    : null;
                  const duplicateOwnerVisible = Boolean(
                    c.discord_duplicate_owner_channel_id && visibleChannelIds.has(c.discord_duplicate_owner_channel_id),
                  );
                  const duplicateOwnerHref = c.discord_duplicate_owner_channel_id && duplicateOwnerVisible
                    ? `#channel-row-${c.discord_duplicate_owner_channel_id}`
                    : undefined;
                  const hasStoredInvite = Boolean(c.discord_invite);
                  const focusDuplicateOwner = (event: React.MouseEvent<HTMLAnchorElement>) => {
                    event.stopPropagation();
                    if (!c.discord_duplicate_owner_channel_id) return;
                    const ownerRow = document.getElementById(`channel-row-${c.discord_duplicate_owner_channel_id}`);
                    if (!ownerRow) return;
                    event.preventDefault();
                    ownerRow.scrollIntoView({ behavior: 'smooth', block: 'center' });
                    ownerRow.classList.add('ring-2', 'ring-amber-400');
                    window.setTimeout(() => ownerRow.classList.remove('ring-2', 'ring-amber-400'), 1600);
                  };
                  return (
                  <tr id={`channel-row-${c.channel_id}`} key={c.channel_id} className="scroll-mt-24 hover:bg-slate-50/70 dark:hover:bg-slate-800/40 transition-colors">
                    
                    {/* Channel & Link */}
                    <td className="py-3 px-4">
                      <div className="flex items-center gap-3">
                        {c.channel_thumbnail_url ? (
                          <img
                            src={c.channel_thumbnail_url}
                            alt={c.channel_name}
                            className="w-9 h-9 rounded-full object-cover border border-slate-200 dark:border-slate-700 bg-slate-100 dark:bg-slate-800 shrink-0"
                            onError={(e) => {
                              // Fallback if image fails to load
                              (e.target as HTMLImageElement).src = `https://ui-avatars.com/api/?name=${encodeURIComponent(c.channel_name)}&background=0f172a&color=38bdf8&bold=true`;
                            }}
                          />
                        ) : (
                          <div className="w-9 h-9 rounded-full bg-slate-200 dark:bg-slate-700 text-slate-700 dark:text-slate-200 font-bold flex items-center justify-center text-xs shrink-0">
                            {c.channel_name.charAt(0)}
                          </div>
                        )}

                        <div>
                          <div className="font-bold text-slate-900 dark:text-white text-xs">
                            {c.channel_name}
                          </div>

                          {c.subscriber_count && (
                            <div className="text-[10px] text-slate-500 dark:text-slate-400 font-medium">
                              {c.subscriber_count}
                            </div>
                          )}

                          <a
                            href={c.youtube_url}
                            target="_blank"
                            rel="noreferrer"
                            className="inline-flex items-center gap-1 text-[11px] text-indigo-600 dark:text-indigo-400 hover:underline mt-0.5 font-medium"
                          >
                            <span>YouTube Link</span>
                            <ExternalLink className="w-3 h-3" />
                          </a>
                        </div>
                      </div>
                    </td>

                    {/* Gate 1: Trading Relevance Classifier */}
                    <td className="py-3 px-4">
                      <div className="flex flex-col gap-1">
                        <div className="flex items-center gap-1.5">
                          <span className={`px-2 py-0.5 rounded-md text-[10px] font-bold ${
                            c.trading_status === 'TRADING_CONFIRMED'
                              ? 'bg-emerald-100 text-emerald-800 dark:bg-emerald-950 dark:text-emerald-300 border border-emerald-300/50 dark:border-emerald-800'
                              : c.trading_status === 'NON_TRADING' || c.trading_status === 'HUMAN_REJECTED'
                              ? 'bg-rose-100 text-rose-800 dark:bg-rose-950 dark:text-rose-300 border border-rose-300/50 dark:border-rose-800'
                              : 'bg-amber-100 text-amber-800 dark:bg-amber-950 dark:text-amber-300'
                          }`}>
                            {c.trading_status === 'TRADING_CONFIRMED' ? 'TRADING CONFIRMED' : c.trading_status === 'HUMAN_REJECTED' ? 'HUMAN REJECTED' : c.trading_status === 'NON_TRADING' ? 'NON-TRADING' : c.trading_status === 'NEEDS_REVIEW' ? 'NEEDS REVIEW' : 'UNCERTAIN'}
                          </span>
                          <span className="text-[10px] font-mono font-semibold text-slate-500 dark:text-slate-400">
                            {c.trading_confidence_score == null ? '—' : `${c.trading_confidence_score}%`}
                            {c.trading_relevance_breakdown?.confidence_basis === 'NEUTRAL_PRIOR'
                              ? ' · Neutral prior'
                              : c.trading_relevance_breakdown?.confidence_basis === 'CALIBRATED'
                                ? ' · Calibrated'
                                : c.trading_relevance_breakdown?.confidence_basis === 'HEURISTIC'
                                  ? ' · Heuristic'
                                  : ''}
                          </span>
                        </div>
                        <div className="text-[10px] font-medium text-slate-600 dark:text-slate-300">
                          {c.trading_category && c.trading_category !== 'General Trading' ? c.trading_category : 'Unclassified'}
                        </div>
                        {(() => {
                          const label = classifierDisplayLabelWithVersion(
                            c.trading_relevance_breakdown?.classification_method,
                            c.trading_relevance_breakdown?.ai_model,
                          ) ?? (c.trading_relevance_breakdown?.ai_reviewed ? 'AI Verified' : null);
                          if (!label) return null;
                          // Sparkle means AI-verified only; deterministic/human
                          // rows show their label without it.
                          const sparkle = c.trading_relevance_breakdown?.ai_reviewed ? '✦ ' : '';
                          return (
                            <span className="text-[9px] text-indigo-600 dark:text-indigo-400 font-semibold">
                              {sparkle}{label}
                            </span>
                          );
                        })()}
                        {c.trading_relevance_breakdown?.classification_route && (
                          <>
                            <span className="block text-[9px] text-slate-500 dark:text-slate-400 font-mono">
                              {c.trading_relevance_breakdown.classification_route.replaceAll('_', ' ')}
                              {c.trading_relevance_breakdown.semantic_used === true
                                ? ' · semantic used'
                                : c.trading_relevance_breakdown.semantic_used === false
                                  ? ' · no semantic'
                                  : ''}
                              {c.trading_relevance_breakdown.semantic_attempted ? ' · attempted' : ''}
                              {c.trading_relevance_breakdown.human_review_candidate ? ' · review' : ''}
                            </span>
                            {c.trading_relevance_breakdown.routing_fallback_reason && (
                              <span className="block text-[9px] text-slate-400 dark:text-slate-500">
                                {c.trading_relevance_breakdown.routing_fallback_reason.replaceAll('_', ' ')}
                              </span>
                            )}
                          </>
                        )}
                      </div>
                    </td>

                    {/* Country & Score */}
                    <td className="py-3 px-4">
                      <div className="flex items-center gap-2">
                        <span className="font-semibold text-slate-800 dark:text-slate-200">{c.country || 'Unknown'}</span>
                        <span className={`px-2 py-0.5 rounded-full text-[10px] font-bold ${
                          c.country_status === 'CONFIRMED'
                            ? 'bg-emerald-100 text-emerald-800 dark:bg-emerald-950 dark:text-emerald-300'
                            : c.country_status === 'LIKELY'
                            ? 'bg-sky-100 text-sky-800 dark:bg-sky-950 dark:text-sky-300'
                            : 'bg-amber-100 text-amber-800 dark:bg-amber-950 dark:text-amber-300'
                        }`}>
                          {c.country_status}
                        </span>
                      </div>

                      {/* Confidence Bar */}
                      <div className="mt-1.5 flex items-center gap-2">
                        <div className="w-20 h-1.5 bg-slate-100 dark:bg-slate-800 rounded-full overflow-hidden">
                          <div
                            className={`h-full ${c.confidence_score >= 80 ? 'bg-emerald-500' : c.confidence_score >= 60 ? 'bg-sky-500' : 'bg-amber-500'}`}
                            style={{ width: `${c.confidence_score}%` }}
                          />
                        </div>
                        <span className="text-[10px] font-mono font-medium text-slate-500">{c.confidence_score}%</span>
                      </div>
                    </td>

                    {/* Creator Quality Score */}
                    <td className="py-3 px-4">
                      <div className="flex items-center gap-2">
                        <span className={`px-2.5 py-1 rounded-lg font-mono font-black text-xs ${
                          (c.quality_score || 0) >= 70
                            ? 'bg-emerald-100 text-emerald-800 dark:bg-emerald-950 dark:text-emerald-300 border border-emerald-300 dark:border-emerald-800'
                            : (c.quality_score || 0) >= 50
                            ? 'bg-amber-100 text-amber-800 dark:bg-amber-950 dark:text-amber-300 border border-amber-300 dark:border-amber-800'
                            : 'bg-slate-100 text-slate-700 dark:bg-slate-800 dark:text-slate-300'
                        }`}>
                          {c.quality_score || 0}/100
                        </span>
                      </div>
                      <div className="text-[10px] text-slate-500 dark:text-slate-400 mt-1">
                        {(c.quality_score || 0) >= 60 ? 'Active Educational' : 'Standard Creator'}
                      </div>
                      <div className="text-[10px] text-slate-500 dark:text-slate-400 mt-1" title={c.latest_upload_at ? `Latest upload ${new Date(c.latest_upload_at).toLocaleString()}` : 'Upload activity has not been observed'}>
                        Activity: <span className="font-semibold">{(c.activity_band || 'UNKNOWN').replaceAll('_',' ')}</span>
                        {c.latest_upload_at ? ` · ${new Date(c.latest_upload_at).toLocaleDateString()}` : ''}
                      </div>
                    </td>

                    {/* Discord Status & Link */}
                    <td className={`${hasLongDiscordInvite ? 'min-w-[280px] max-w-[300px]' : 'min-w-[220px] max-w-[240px]'} py-2 px-3 align-top`}>
                      <div data-testid="discord-cell" className="text-[11px] leading-5">
                        <div className="flex min-w-0 items-start">
                          <span className={`inline-flex shrink-0 items-center rounded-full px-1.5 py-0.5 text-[10px] font-bold leading-none ${
                            c.discord_status === 'ACTIVE'
                              ? 'bg-emerald-100 text-emerald-800 dark:bg-emerald-950/80 dark:text-emerald-300'
                              : c.discord_status === 'ACTIVE_LOW_VOLUME'
                              ? 'bg-teal-100 text-teal-800 dark:bg-teal-950/80 dark:text-teal-300'
                              : c.discord_status === 'UNCERTAIN'
                              ? 'bg-amber-100 text-amber-800 dark:bg-amber-950/80 dark:text-amber-300 border border-amber-200 dark:border-amber-800'
                              : c.discord_status === 'NON_TRADING'
                              ? 'bg-purple-100 text-purple-800 dark:bg-purple-950/80 dark:text-purple-300 border border-purple-200 dark:border-purple-800'
                              : c.discord_status === 'DEAD'
                              ? 'bg-rose-100 text-rose-800 dark:bg-rose-950/80 dark:text-rose-300'
                              : c.discord_status === 'PENDING'
                              ? 'bg-amber-100 text-amber-800 dark:bg-amber-950/80 dark:text-amber-300'
                              : 'bg-slate-100 text-slate-700 dark:bg-slate-800 dark:text-slate-300'
                          }`}>
                            {c.discord_status}
                          </span>
                        </div>

                        {c.discord_invite && (
                          <div className="mt-0.5 flex min-w-0 items-start gap-1.5">
                            <a
                              href={c.discord_invite}
                              target="_blank"
                              rel="noreferrer"
                              title={c.discord_invite}
                              className="min-w-0 break-all font-mono text-[11px] font-semibold text-indigo-600 hover:underline dark:text-indigo-400"
                            >
                              {c.discord_invite.replace(/^https?:\/\//, '').replace(/^www\./, '')}
                            </a>
                            <button
                              onClick={() => handleCopyLink(c.discord_invite!, c.channel_id)}
                              className="mt-0.5 shrink-0 p-0.5 text-slate-400 hover:text-slate-600 dark:hover:text-slate-200"
                              title="Copy link"
                              aria-label="Copy Discord invite"
                            >
                              {copiedId === c.channel_id ? <Check className="h-3.5 w-3.5 text-emerald-500" /> : <Copy className="h-3.5 w-3.5" />}
                            </button>
                          </div>
                        )}

                        {c.discord_invite && (foundAge || recentInvites) && (
                          <div
                            data-testid="discord-found-age"
                            className={`mt-0.5 ${foundAge ? 'font-medium text-emerald-700 dark:text-emerald-400' : 'text-slate-500 dark:text-slate-400'}`}
                            title={c.discord_invite_first_validated_at
                              ? `First successful validation: ${new Date(c.discord_invite_first_validated_at).toLocaleString()}`
                              : 'No trustworthy successful validation timestamp is recorded for this invite.'}
                          >
                            {foundAge || 'Found time unavailable'}
                          </div>
                        )}

                        {c.discord_invite && (lastVerifiedAge || revalidationUncertain) && (
                          <div
                            data-testid="discord-last-verified"
                            className={`mt-0.5 ${revalidationUncertain ? 'font-medium text-amber-700 dark:text-amber-400' : 'font-medium text-sky-700 dark:text-sky-400'}`}
                            title={revalidationUncertain
                              ? `Previously verified but currently uncertain: ${c.discord_invite_last_verified_at ? `last successful serving validation ${new Date(c.discord_invite_last_verified_at).toLocaleString()}` : 'no serving-validation timestamp is available'}. The invite is retained as last-known-good, not freshly validated.`
                              : c.discord_invite_last_verified_at
                                ? `Last successful serving validation: ${new Date(c.discord_invite_last_verified_at).toLocaleString()}`
                                : 'No successful serving-validation timestamp is recorded for this invite.'}
                          >
                            {revalidationUncertain
                              ? `Previously verified${lastVerifiedAge ? ` ${lastVerifiedAge.replace(/^Verified /, '')}` : ''} · currently uncertain`
                              : lastVerifiedAge}
                          </div>
                        )}

                        {communityIntent.present && (
                          <details data-testid="community-intent" className="group border-l-2 border-amber-400 pl-1.5">
                            <summary className="flex cursor-pointer list-none items-center gap-1 [&::-webkit-details-marker]:hidden">
                              <ChevronRight className="h-3.5 w-3.5 shrink-0 text-amber-500 transition-transform group-open:rotate-90" aria-hidden="true" />
                              <span className={`truncate font-bold ${communityIntent.tone === 'paid' ? 'text-amber-800 dark:text-amber-300' : 'text-sky-800 dark:text-sky-300'}`}>
                                {communityIntent.label}
                              </span>
                            </summary>
                            <div className="mt-1 space-y-0.5 pl-4">
                              {communityIntent.evidence.length > 0 ? communityIntent.evidence.map(item => (
                                <div key={item.key} data-testid="community-intent-evidence" title={item.url}>
                                  <span className="font-semibold">{item.platform}</span> · {item.intent} · <a href={item.url} target="_blank" rel="noreferrer" className="font-mono break-all text-indigo-600 hover:underline dark:text-indigo-400">{item.displayUrl}</a>
                                  {item.signals.length > 0 && <span> · {item.signals.join(', ')}</span>}
                                </div>
                              )) : (
                                <div className="text-slate-500 dark:text-slate-400">Evidence recorded by inspection</div>
                              )}
                              {!duplicateOwnerName && <div data-testid="discord-generic-status">{genericDiscordStatus}</div>}
                              {!duplicateOwnerName && discordExpandedDetails}
                            </div>
                          </details>
                        )}

                        {duplicateOwnerName && (
                          <details data-testid="duplicate-owned-invite" className="group border-l-2 border-amber-400 pl-1.5">
                            <summary className="flex cursor-pointer list-none items-center gap-1 [&::-webkit-details-marker]:hidden">
                              <ChevronRight className="h-3 w-3 shrink-0 text-amber-500 transition-transform group-open:rotate-90" aria-hidden="true" />
                              <span className="truncate font-bold text-amber-800 dark:text-amber-300">{selectedInviteConflict ? 'Selected invite owned by another channel' : hasStoredInvite ? 'Second invite owned elsewhere' : 'Owned by another channel'}</span>
                            </summary>
                            <div className="mt-1 space-y-1 pl-4 text-slate-600 dark:text-slate-300">
                              <div>
                                {selectedInviteConflict ? (
                                  <>
                                    The selected invite is registered to another channel.
                                    {duplicateOwnerName && (
                                      <> A previously discarded invite was owned by {duplicateOwnerVisible ? (
                                        <a href={duplicateOwnerHref} onClick={focusDuplicateOwner} data-testid="discord-owner-link" className="font-semibold text-amber-800 underline decoration-amber-500/70 underline-offset-2 dark:text-amber-300">{duplicateOwnerName}</a>
                                      ) : (
                                        <span data-testid="discord-owner-name" className="font-semibold text-amber-800 dark:text-amber-300">{duplicateOwnerName}</span>
                                      )}.</>
                                    )}
                                  </>
                                ) : (
                                  <>
                                    Owned by {duplicateOwnerVisible ? (
                                      <a href={duplicateOwnerHref} onClick={focusDuplicateOwner} data-testid="discord-owner-link" className="font-semibold text-amber-800 underline decoration-amber-500/70 underline-offset-2 dark:text-amber-300">{duplicateOwnerName}</a>
                                    ) : (
                                      <span data-testid="discord-owner-name" className="font-semibold text-amber-800 dark:text-amber-300">{duplicateOwnerName}</span>
                                    )}. {hasStoredInvite ? 'The selected invite above is unchanged.' : 'No invite is retained on this channel.'}
                                  </>
                                )}
                              </div>
                              {discordExpandedDetails}
                            </div>
                          </details>
                        )}

                        {!communityIntent.present && !duplicateOwnerName && (
                          <details data-testid="discord-generic-summary" className="group border-l-2 border-slate-300 pl-1.5">
                            <summary className="flex cursor-pointer list-none items-center gap-1 [&::-webkit-details-marker]:hidden">
                              <ChevronRight className="h-3 w-3 shrink-0 text-slate-400 transition-transform group-open:rotate-90" aria-hidden="true" />
                              <span className="truncate font-semibold text-slate-600 dark:text-slate-300">{genericDiscordStatus}</span>
                            </summary>
                            <div className="mt-1 pl-4">{discordExpandedDetails}</div>
                          </details>
                        )}
                      </div>
                    </td>

                    {/* Scan Status */}
                    <td className="py-3 px-4">
                      <span className={`font-mono text-[11px] font-semibold ${
                        c.scan_status === 'COMPLETED'
                          ? 'text-emerald-600 dark:text-emerald-400'
                          : c.scan_status === 'LOCKED' || c.scan_status === 'ENRICHING'
                          ? 'text-amber-600 dark:text-amber-400 animate-pulse'
                          : c.scan_status === 'NEEDS_REVIEW'
                          ? 'text-violet-600 dark:text-violet-400 font-bold'
                          : c.scan_status === 'PROVIDER_DEFERRED'
                          ? 'text-amber-600 dark:text-amber-400 font-bold'
                          : c.scan_status === 'FAILED_PERMANENT'
                          ? 'text-rose-600 dark:text-rose-400 font-bold'
                          : 'text-slate-500'
                      }`}>
                        {retryReconciliationRequired ? 'RECONCILIATION REQUIRED' : c.discord_validation_status === 'RETRY_PENDING' && c.scan_status === 'FAILED' ? automaticRetryActive ? automaticRetryDue ? 'RETRY DUE' : 'RETRY QUEUED' : automaticRetryTerminal ? automaticRetryBudgetExhausted ? 'RETRY BUDGET EXHAUSTED' : 'RETRY TERMINAL' : 'RECOVERY AVAILABLE' : c.scan_status === 'PROVIDER_DEFERRED' ? 'PROVIDER DEFERRED' : c.scan_status}
                      </span>
                      {c.discovery_visibility === 'LEGACY_UNCLASSIFIED' && (
                        <span data-testid="legacy-unclassified" title="Legacy row: no discovery pass, no inspection trail, and no candidate evidence. This is not an inspected clean negative." className="mt-1 inline-flex items-center gap-1 rounded border border-slate-300 bg-slate-100 px-1.5 py-0.5 text-[9px] font-bold text-slate-600 dark:border-slate-600 dark:bg-slate-800 dark:text-slate-300">
                          LEGACY · NEVER INSPECTED
                        </span>
                      )}
                      {c.scan_status === 'PROVIDER_DEFERRED' && <span className="block text-[10px] text-amber-600 mt-0.5">Operationally blocked · awaiting provider recovery</span>}
                      {c.scan_attempts > 0 && (
                        <span className="block text-[10px] text-slate-400 mt-0.5">
                          Scan attempts: {c.scan_attempts}
                        </span>
                      )}
                      {c.trading_status==='TRADING_CONFIRMED'&&c.scan_status==='ENRICHMENT_PENDING'&&<span className="block text-[10px] text-indigo-600 mt-1">Approved → enrichment {c.post_approval_job_status?.toLowerCase()||'queued'}</span>}
                      {c.trading_status==='TRADING_CONFIRMED'&&c.scan_status==='FAILED'&&c.post_approval_job_status==='FAILED'&&<span className="block text-[10px] text-amber-600 mt-1" title={c.post_approval_job_error}>Approved → enrichment failed · governed recovery available</span>}
                      {c.post_approval_job_status==='PROCESSING'&&<span className="block text-[10px] text-indigo-600 mt-1">Post-approval enrichment processing</span>}
                      {c.post_approval_job_status==='COMPLETED'&&<span className="block text-[10px] text-emerald-600 mt-1">Post-approval enrichment completed</span>}
                      {c.post_approval_job_status==='FAILED'&&<span className="block text-[10px] text-amber-600 mt-1" title={c.post_approval_job_error}>Post-approval enrichment failed · job terminal</span>}
                      {c.post_approval_job_status&&c.post_approval_job_attempts!=null&&c.post_approval_job_max_attempts!=null&&<span className="block text-[10px] text-slate-500 mt-0.5">Enrichment job attempts: {c.post_approval_job_attempts}/{c.post_approval_job_max_attempts}{c.post_approval_job_run_after&&c.post_approval_job_status==='PENDING'?` · next ${new Date(c.post_approval_job_run_after).toLocaleString()}`:''}</span>}
                    </td>

                    {/* Last Scanned */}
                    <td className="py-3 px-4 text-slate-500 text-[11px]">
                      <div>{c.last_checked ? new Date(c.last_checked).toLocaleString() : 'Never'}</div>
                    </td>

                    {/* Actions */}
                    <td className="py-3 px-4 text-right space-x-1.5">
                      {reviewEnabled && c.scan_status === 'NEEDS_REVIEW' && !decidedChannelIds.has(c.channel_id) && (
                        <>
                          <button
                            onClick={() => beginDecision(c.channel_id, 'approve')}
                            disabled={Boolean(reviewBusy)}
                            className="px-2.5 py-1 text-xs font-semibold bg-emerald-600 hover:bg-emerald-700 disabled:opacity-50 text-white rounded-lg transition-colors inline-flex items-center gap-1"
                          >
                            <CheckCircle2 className="w-3.5 h-3.5" />
                            <span>Approve</span>
                          </button>
                          <button
                            onClick={() => beginDecision(c.channel_id, 'reject')}
                            disabled={Boolean(reviewBusy)}
                            className="px-2.5 py-1 text-xs font-semibold bg-rose-600 hover:bg-rose-700 disabled:opacity-50 text-white rounded-lg transition-colors inline-flex items-center gap-1"
                          >
                            <XCircle className="w-3.5 h-3.5" />
                            <span>Reject</span>
                          </button>
                        </>
                      )}

                      {reviewEnabled && (c.scan_status === 'NEEDS_REVIEW' || c.trading_status === 'HUMAN_REJECTED') && (
                        <button
                          onClick={() => openReviewDetails(c.channel_id)}
                          disabled={Boolean(reviewBusy)}
                          className="px-2.5 py-1 text-xs font-semibold bg-violet-100 hover:bg-violet-200 dark:bg-violet-950 dark:hover:bg-violet-900 text-violet-700 dark:text-violet-300 rounded-lg transition-colors inline-flex items-center gap-1"
                          title="View review evidence and immutable decision history"
                        >
                          <ShieldAlert className="w-3.5 h-3.5" />
                          <span>Review details</span>
                        </button>
                      )}

                      <button
                        onClick={() => onInspect(c)}
                        className="px-2.5 py-1 text-xs font-semibold bg-slate-100 hover:bg-slate-200 dark:bg-slate-800 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-300 rounded-lg transition-colors inline-flex items-center gap-1"
                        title="View inspection step-by-step trail"
                      >
                        <Eye className="w-3.5 h-3.5" />
                        <span>Trail</span>
                      </button>

                      <button
                        onClick={() => handleRecheckClick(c)}
                        disabled={c.scan_status === 'LOCKED' || recheckingId === c.channel_id}
                        className={`px-2.5 py-1 text-xs font-semibold rounded-lg transition-colors inline-flex items-center gap-1 ${
                          c.scan_status === 'LOCKED'
                            ? 'bg-amber-100 text-amber-800 dark:bg-amber-950 dark:text-amber-300 cursor-not-allowed'
                            : 'bg-indigo-600 hover:bg-indigo-700 text-white'
                        }`}
                      >
                        <RefreshCw className={`w-3.5 h-3.5 ${recheckingId === c.channel_id ? 'animate-spin' : ''}`} />
                        <span>{c.scan_status === 'LOCKED' ? 'Currently processing' : 'Governed recheck'}</span>
                      </button>
                    </td>

                  </tr>
                );
                })
              )}
            </tbody>

          </table>
        </div>
      </div>

      {pendingDecision && reasonCatalog && (()=>{const action=pendingDecision.action.toUpperCase() as 'APPROVE'|'REJECT';const options=reasonCatalog.actions[action];const selected=options.find(option=>option.code===reasonCode);return (
        <div className="fixed inset-0 z-[60] flex items-center justify-center bg-slate-950/60 p-4" role="dialog" aria-modal="true" aria-labelledby="decision-reason-title">
          <form className="w-full max-w-lg rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 p-5 space-y-4" onSubmit={event=>{event.preventDefault();void handleReviewAction(pendingDecision.channelId,pendingDecision.action,pendingDecision.details,{code:reasonCode,other:reasonOther,notes:decisionNotes});}}>
            <h3 id="decision-reason-title" className="font-bold text-lg">{action==='APPROVE'?'Approve creator':'Reject creator'}</h3>
            <label className="block text-sm font-semibold">Reason<select required value={reasonCode} onChange={event=>{setReasonCode(event.target.value);setReasonOther('');}} className="mt-1 w-full rounded-lg border p-2 bg-white dark:bg-slate-800">{options.map(option=><option key={option.code} value={option.code}>{option.label}</option>)}</select></label>
            {selected?.allowsOther&&<label className="block text-sm font-semibold">Other reason<input required value={reasonOther} onChange={event=>setReasonOther(event.target.value)} className="mt-1 w-full rounded-lg border p-2 bg-white dark:bg-slate-800" /></label>}
            <label className="block text-sm font-semibold">Optional notes<textarea value={decisionNotes} onChange={event=>setDecisionNotes(event.target.value)} className="mt-1 w-full rounded-lg border p-2 bg-white dark:bg-slate-800" /></label>
            <p className="text-[10px] text-slate-500">Governed catalog {reasonCatalog.version}</p>
            <div className="flex justify-end gap-2"><button type="button" onClick={()=>setPendingDecision(null)} className="rounded-lg border px-3 py-2">Cancel</button><button disabled={Boolean(reviewBusy)} className={`rounded-lg px-3 py-2 font-semibold text-white ${action==='APPROVE'?'bg-emerald-600':'bg-rose-600'}`}>Confirm {pendingDecision.action}</button></div>
          </form>
        </div>);})()}

      {reviewEnabled && reviewDetails && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/60 p-4" role="dialog" aria-modal="true" aria-labelledby="review-details-title">
          <div className="w-full max-w-3xl max-h-[90vh] overflow-y-auto rounded-xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 shadow-xl p-5 space-y-4">
            <div className="flex items-start justify-between gap-4">
              <div>
                <h3 id="review-details-title" className="font-bold text-lg">{reviewDetails.channelName}</h3>
                <a className="text-indigo-600 dark:text-indigo-400 text-sm hover:underline" href={reviewDetails.youtubeUrl} target="_blank" rel="noreferrer">Open YouTube channel</a>
                <p className="text-xs text-slate-500">{reviewDetails.country} · {reviewDetails.state} · version {reviewDetails.reviewVersion}</p>
              </div>
              <button type="button" onClick={() => setReviewDetails(null)} className="p-1.5 rounded-lg hover:bg-slate-100 dark:hover:bg-slate-800" aria-label="Close review details"><X className="w-5 h-5" /></button>
            </div>
            <div>
              <h4 className="font-semibold text-sm mb-1">Evidence snapshot</h4>
              <pre className="text-xs overflow-auto max-h-64 bg-slate-100 dark:bg-slate-950 p-3 rounded-lg">{JSON.stringify(reviewDetails.evidenceSnapshot, null, 2)}</pre>
            </div>
            <div>
              <h4 className="font-semibold text-sm">Decision history</h4>
              {reviewDetails.history?.length ? reviewDetails.history.map(entry => (
                <div key={entry.id} className="text-xs border-l-2 border-violet-400 pl-2 my-2">
                  <b>{entry.decision}</b> by {entry.reviewer} · v{entry.review_version}<br />
                  {entry.reason}{entry.notes && <> — {entry.notes}</>}
                </div>
              )) : <p className="text-xs text-slate-500 mt-1">No decisions yet.</p>}
            </div>
            <div className="flex flex-wrap gap-2">
              {reviewDetails.state === 'PENDING' && (
                <>
                  <button disabled={Boolean(reviewBusy)} onClick={() => beginDecision(reviewDetails.channelId, 'approve', reviewDetails)} className="flex items-center gap-1 bg-emerald-600 disabled:opacity-50 text-white rounded-lg px-3 py-2 text-sm font-semibold"><CheckCircle2 size={16} />Approve</button>
                  <button disabled={Boolean(reviewBusy)} onClick={() => beginDecision(reviewDetails.channelId, 'reject', reviewDetails)} className="flex items-center gap-1 bg-rose-600 disabled:opacity-50 text-white rounded-lg px-3 py-2 text-sm font-semibold"><XCircle size={16} />Reject</button>
                  <button disabled={Boolean(reviewBusy)} onClick={() => handleReviewAction(reviewDetails.channelId, 'request-rescan', reviewDetails)} className="flex items-center gap-1 bg-amber-600 disabled:opacity-50 text-white rounded-lg px-3 py-2 text-sm font-semibold"><RefreshCw size={16} />Request more evidence</button>
                </>
              )}
              {reviewDetails.state === 'REJECTED' && (
                <button disabled={Boolean(reviewBusy)} onClick={() => handleReviewAction(reviewDetails.channelId, 'force-rescan', reviewDetails)} className="flex items-center gap-1 bg-amber-600 disabled:opacity-50 text-white rounded-lg px-3 py-2 text-sm font-semibold"><RefreshCw size={16} />Force rescan</button>
              )}
            </div>
          </div>
        </div>
      )}

    </div>
  );
};
