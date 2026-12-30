import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

const source = fs.readFileSync('src/controller/justCallStomp.ts', 'utf8');

test('justCallStomp restore() guards index and document counter against NaN', () => {
	const start = source.indexOf('restore(): boolean {');
	assert.ok(start !== -1, 'expected restore() method');
	const slice = source.slice(start, start + 650);
	assert.ok(
		slice.includes('const rawIndex = Number(kept.index);') &&
			slice.includes('Number.isFinite(rawIndex)') &&
			slice.includes('Math.floor(rawIndex)'),
		'expected finite guard on kept.index',
	);
	assert.ok(
		slice.includes('const docId = Number(entry?.document);') &&
			slice.includes('Number.isFinite(docId) && docId > maxDoc'),
		'expected finite guard on max document counter',
	);
});
