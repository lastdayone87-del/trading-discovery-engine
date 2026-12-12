import { NARROW_FINANCE_SIGNALS, UNRELATED_DOMAIN_SIGNALS } from '../semanticPrefilter';
import { truncate, type QwenEvidenceSnapshot } from './policy';

/**
 * Minimal-evidence selection for ladder tier L2.
 *
 * L2 is NOT the full projection. It adds the smallest amount of additional
 * evidence that can resolve what L0/L1 left ambiguous, chosen by signal
 * informativeness: first the single most informative video (title +
 * description pair), and only if that still does not resolve, the single
 * most informative playlist. Everything else stays unretrieved.
 */

function signalScore(text: string): number {
  let score = 0;
  for (const [, pattern] of NARROW_FINANCE_SIGNALS) if (pattern.test(text)) score += 3;
  for (const [, pattern] of UNRELATED_DOMAIN_SIGNALS) if (pattern.test(text)) score += 3;
  // Longer texts carry more discriminating detail, with diminishing value.
  score += Math.min(2, Math.floor(text.length / 300));
  return score;
}

export interface MinimalEvidencePick {
  /** Index into the snapshot titles/descriptions pair, or -1 when none. */
  videoIndex: number;
  /** Index into playlists, or -1 when none. */
  playlistIndex: number;
  reasons: string[];
}

export function selectMinimalEvidence(snapshot: QwenEvidenceSnapshot): MinimalEvidencePick {
  const titles = snapshot.titles || [];
  const descriptions = snapshot.descriptions || [];
  const playlists = snapshot.playlists || [];
  let videoIndex = -1;
  let bestScore = -1;
  // Only indices that actually carry a description can be picked: the pick is
  // used to fetch that one description, so a title-only index adds nothing.
  const pairCount = descriptions.length;
  for (let i = 0; i < pairCount; i++) {
    const score = signalScore(`${titles[i] || ''} ${descriptions[i] || ''}`);
    if (score > bestScore) { bestScore = score; videoIndex = i; }
  }
  let playlistIndex = -1;
  let bestPlaylistScore = -1;
  playlists.forEach((playlist, index) => {
    const score = signalScore(String(playlist || ''));
    if (score > bestPlaylistScore) { bestPlaylistScore = score; playlistIndex = index; }
  });
  const reasons: string[] = [];
  if (videoIndex >= 0) reasons.push(`VIDEO_${videoIndex}_MOST_INFORMATIVE`);
  if (playlistIndex >= 0) reasons.push(`PLAYLIST_${playlistIndex}_MOST_INFORMATIVE`);
  return { videoIndex, playlistIndex, reasons };
}

/** L2a user text: bio + limited titles + the ONE selected video description. */
export function buildL2aUserText(snapshot: QwenEvidenceSnapshot, pick: MinimalEvidencePick): string {
  const lines: string[] = [];
  if (snapshot.channelName) lines.push(`Channel: ${truncate(snapshot.channelName, 120)}`);
  if (snapshot.description) lines.push(`Bio: ${truncate(snapshot.description, 300)}`);
  const titles = (snapshot.titles || []).filter(Boolean).slice(0, 6);
  let ref = 0;
  if (titles.length) lines.push(`Titles:\n${titles.map(title => `${ref++}: ${truncate(title, 160)}`).join('\n')}`);
  const description = pick.videoIndex >= 0 ? snapshot.descriptions?.[pick.videoIndex] : undefined;
  if (description) lines.push(`Video description:\n${ref++}: ${truncate(description, 400)}`);
  return lines.join('\n').slice(0, 6000);
}

/** L2b user text: L2a plus the ONE selected playlist (only when L2a was insufficient). */
export function buildL2bUserText(snapshot: QwenEvidenceSnapshot, pick: MinimalEvidencePick): string {
  const base = buildL2aUserText(snapshot, pick);
  const playlist = pick.playlistIndex >= 0 ? snapshot.playlists?.[pick.playlistIndex] : undefined;
  if (!playlist) return base;
  const refCount = Math.min((snapshot.titles || []).filter(Boolean).length, 6)
    + (pick.videoIndex >= 0 && snapshot.descriptions?.[pick.videoIndex] ? 1 : 0);
  return `${base}\nPlaylist:\n${refCount}: ${truncate(String(playlist), 160)}`.slice(0, 6000);
}
