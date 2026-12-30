import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

test('HeapSuspend and ResumableRuntime use null-prototype maps for globals and fnSources', () => {
	const heap = fs.readFileSync(
		new URL('../../src/vdom/HeapSuspend.ts', import.meta.url),
		'utf8',
	);
	assert.match(
		heap,
		/const globals: Record<string, HeapValue> = Object\.create\(null\);/,
	);
	assert.match(
		heap,
		/const fnSources: Record<string, string> = Object\.create\(null\);/,
	);
	assert.match(
		heap,
		/Object\.prototype\.hasOwnProperty\.call\(fnSourcesTable, fnId\)/,
	);

	const resumable = fs.readFileSync(
		new URL('../../src/vdom/ResumableRuntime.ts', import.meta.url),
		'utf8',
	);
	assert.match(
		resumable,
		/const globals: Record<string, unknown> = Object\.create\(null\);/,
	);
});
