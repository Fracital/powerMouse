import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

const extSource = fs.readFileSync('src/devtools/domains/extensions.ts', 'utf8');
const swSource = fs.readFileSync(
	'src/devtools/domains/serviceWorker.ts',
	'utf8',
);
const netSource = fs.readFileSync(
	'src/devtools/domains/networkRuntime.ts',
	'utf8',
);

test('devtools extensions domain guards maxLogs, tabId, and limit', () => {
	assert.ok(
		extSource.includes('Number.isFinite(rawMaxLogs)') &&
			extSource.includes('Number.isInteger(params.tabId)') &&
			extSource.includes('Number.isFinite(params.limit)'),
		'expected finite/integer guards in devtools extensions domain',
	);
});

test('devtools serviceWorker domain guards maxFetchLogEntries and limit', () => {
	assert.ok(
		swSource.includes('Number.isFinite(rawMaxFetchLogEntries)') &&
			swSource.includes('Number.isFinite(params.limit)'),
		'expected finite guards in devtools serviceWorker domain',
	);
});

test('devtools networkRuntime domain guards maxCachedBodies and contextId', () => {
	assert.ok(
		netSource.includes('Number.isFinite(rawMaxCachedBodies)') &&
			netSource.includes('Number.isInteger(params.contextId)'),
		'expected finite/integer guards in devtools networkRuntime domain',
	);
});
