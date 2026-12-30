import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

const serviceWorkers = fs.readFileSync('src/server/serviceWorkers.ts', 'utf8');
const registry = fs.readFileSync('src/server/extensions/registry.ts', 'utf8');

test('serviceWorkers guards BackgroundFetch downloadTotal against non-finite/negative values', () => {
	assert.ok(
		serviceWorkers.includes(
			'const rawDownloadTotal = Number(args.downloadTotal);',
		) &&
			serviceWorkers.includes(
				'Number.isFinite(rawDownloadTotal) && rawDownloadTotal > 0',
			),
		'expected finite non-negative guard on downloadTotal',
	);
});

test('extensions/registry guards stack frame lineNumber and columnNumber', () => {
	assert.ok(
		registry.includes('const rawLine = Number(frame?.lineNumber);') &&
			registry.includes('const rawCol = Number(frame?.columnNumber);') &&
			registry.includes('Number.isFinite(rawLine) && rawLine > 0') &&
			registry.includes('Number.isFinite(rawCol) && rawCol > 0'),
		'expected finite non-negative guards on lineNumber/columnNumber',
	);
});
