import assert from 'node:assert/strict';
import test from 'node:test';
import {
  detectDiscordInviteCaseCollisions,
  mergeDiscordCandidates,
  makeDiscordCandidate,
} from './discordCandidates';

function candidate(code: string) {
  return makeDiscordCandidate({
    locatorType: 'NATIVE_INVITE',
    sourceSurface: 'CHANNEL_EXTERNAL_LINKS',
    rawLocator: `https://discord.gg/${code}`,
    nativeInviteCode: code,
    normalizedLocator: `https://discord.gg/${code.toLowerCase()}`,
    extractionConfidence: 'EXPLICIT',
  });
}

test('detects distinct raw codes that share the lowercase canonical identity', () => {
  const collisions = detectDiscordInviteCaseCollisions([candidate('AbC123'), candidate('abc123'), candidate('AbC123')]);
  assert.equal(collisions.length, 1);
  assert.equal(collisions[0]?.canonicalCode, 'abc123');
  assert.deepEqual(collisions[0]?.codes.sort(), ['AbC123', 'abc123']);
});

test('detects case variants preserved in merged observations', () => {
  const merged = mergeDiscordCandidates([candidate('AbC123'), candidate('abc123')]);
  const collisions = detectDiscordInviteCaseCollisions(merged);
  assert.equal(collisions.length, 1);
  assert.deepEqual(collisions[0]?.codes.sort(), ['AbC123', 'abc123']);
});

test('does not report ordinary duplicates or distinct codes', () => {
  assert.deepEqual(detectDiscordInviteCaseCollisions([candidate('SameCode'), candidate('SameCode')]), []);
  assert.deepEqual(detectDiscordInviteCaseCollisions([candidate('alpha'), candidate('beta')]), []);
});

test('merge preserves distinct case-variant invite codes (no silent collision)', () => {
  // Exact-case canonicalInviteId/candidateId keep AbC123 and abc123 distinct
  // during extraction, merge, and validation. The DB registry table still uses
  // lowercase canonical_code (Migration 138) until a case-preserving migration runs.
  const merged = mergeDiscordCandidates([candidate('AbC123'), candidate('abc123')]);
  assert.equal(merged.length, 2);
  assert.deepEqual(merged.map(c => c.nativeInviteCode).sort(), ['AbC123', 'abc123']);
});
