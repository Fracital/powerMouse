import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

const source = fs.readFileSync('src/vdom/HeapSuspend.ts', 'utf8');

test('HeapSuspend guards timer elapsed, remainingMs, and delay against NaN/Infinity', () => {
	const elapsedIdx = source.indexOf('const rawElapsed = now - t.scheduledAt;');
	assert.ok(elapsedIdx !== -1, 'expected rawElapsed finite guard');
	const captureSlice = source.slice(elapsedIdx, elapsedIdx + 260);
	assert.ok(
		captureSlice.includes(
			'const elapsed = Number.isFinite(rawElapsed) ? Math.max(0, rawElapsed) : 0;',
		),
		'expected elapsed NaN/Infinity guard',
	);
	assert.ok(
		captureSlice.includes('const rawRemaining = t.delayMs - elapsed;') &&
			captureSlice.includes('Number.isFinite(rawRemaining)'),
		'expected remainingMs NaN/Infinity guard',
	);

	const delayIdx = source.indexOf(
		'const delay = Number.isFinite(timer.remainingMs)',
	);
	assert.ok(delayIdx !== -1, 'expected delay NaN/Infinity guard on resurrect');
	assert.ok(
		source
			.slice(delayIdx, delayIdx + 100)
			.includes('? Math.max(0, timer.remainingMs)'),
		'expected non-negative finite delay clamp',
	);
});
