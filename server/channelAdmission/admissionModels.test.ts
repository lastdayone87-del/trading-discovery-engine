import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_ADMISSION_PRIMARY_MODEL,
  resolveAdmissionPrimaryModel,
} from './admissionModels';

test('admission primary default is the measured flash-lite model', () => {
  assert.equal(DEFAULT_ADMISSION_PRIMARY_MODEL, 'gemini-flash-lite-latest');
});

test('admission model resolver prefers trimmed runtime overrides', () => {
  assert.equal(resolveAdmissionPrimaryModel({}), 'gemini-flash-lite-latest');
  assert.equal(resolveAdmissionPrimaryModel({ ADMISSION_PRIMARY_MODEL: ' custom-primary ' }), 'custom-primary');
  assert.equal(resolveAdmissionPrimaryModel({ ADMISSION_PRIMARY_MODEL: '   ' }), 'gemini-flash-lite-latest');
});
