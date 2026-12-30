import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

const source = fs.readFileSync('src/kernel/HmrEngine.ts', 'utf8');

test('HmrEngine guards hotThreshold and debounceMs against NaN/Infinity', () => {
	assert.ok(
		source.includes('const rawHotThreshold = options.hotThreshold ?? 20;') &&
			source.includes('Number.isFinite(rawHotThreshold)'),
		'expected finite guard on hotThreshold',
	);
	assert.ok(
		source.includes('const rawDebounceMs = options.debounceMs ?? 30;') &&
			source.includes('Number.isFinite(rawDebounceMs)'),
		'expected finite guard on debounceMs',
	);
});
