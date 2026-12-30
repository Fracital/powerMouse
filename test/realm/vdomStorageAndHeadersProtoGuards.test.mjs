import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

test('vdomWorker, ShadowFrame, and VirtualDOM use null-prototype maps for storage, headers, and keyframes', () => {
	const worker = fs.readFileSync('src/vdom/vdomWorker.ts', 'utf8');
	const workerMatches = worker.match(
		/const out: Record<string, string> = Object\.create\(null\);\s*const storage = (?:globalObj|g)\[name\]/g,
	);
	assert.equal(
		workerMatches?.length,
		2,
		'both readStore helpers in vdomWorker.ts must use Object.create(null)',
	);

	const shadow = fs.readFileSync('src/vdom/ShadowFrame.ts', 'utf8');
	assert.match(
		shadow,
		/const out: Record<string, string> = Object\.create\(null\);\s*for \(const \[k, v\] of bucket\.entries\(\)\)/,
		'ShadowFrame localStorage snapshot must use Object.create(null)',
	);
	assert.match(
		shadow,
		/const headers: Record<string, string> = Object\.create\(null\);\s*res\.headers\.forEach/,
		'ShadowFrame fetch response headers map must use Object.create(null)',
	);

	const vdom = fs.readFileSync('src/vdom/VirtualDOM.ts', 'utf8');
	assert.match(
		vdom,
		/const frame: Record<string, unknown> = Object\.create\(null\);\s*for \(const \[k, v\] of entries\)/,
		'VirtualDOM normalizeKeyframes must use Object.create(null)',
	);
});
