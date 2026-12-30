import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

const swSource = fs.readFileSync('src/server/serviceWorker.ts', 'utf8');

test('serviceWorker.ts clamps answerLink revive wait timeout to non-negative', () => {
	const start = swSource.indexOf('async function answerLink(');
	assert.ok(start !== -1, 'expected answerLink');
	const slice = swSource.slice(start, start + 700);
	assert.ok(
		slice.includes('setTimeout(wake, Math.max(0, deadline - Date.now()))'),
		'expected Math.max(0, deadline - Date.now()) clamp in answerLink',
	);
});
