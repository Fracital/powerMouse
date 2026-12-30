import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

test('WorkerBrowserParityApis scrollBy ignores non-finite offsets', () => {
	const src = fs.readFileSync('src/vdom/WorkerBrowserParityApis.ts', 'utf8');
	const m = src.match(/function scrollBy\([\s\S]*?\n\t\t\},/);
	assert.ok(m, 'scrollBy function should exist');
	assert.match(m[0], /const dx = Number\(xOrOpts\.left \?\? 0\);/);
	assert.match(m[0], /const dy = Number\(xOrOpts\.top \?\? 0\);/);
	assert.match(m[0], /if \(Number\.isFinite\(dx\)\)/);
	assert.match(m[0], /if \(Number\.isFinite\(dy\)\)/);
});
