import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

test('ResumableRuntime and WorkerDomBridge guard __proto__ keys in clone/storage helpers', () => {
	const resumable = fs.readFileSync(
		new URL('../../src/vdom/ResumableRuntime.ts', import.meta.url),
		'utf8',
	);
	assert.match(
		resumable,
		/if \(k === '__proto__'\) \{\s*Object\.defineProperty\(out, k, \{\s*value: cloned,/,
	);
	assert.match(
		resumable,
		/if \(k === '__proto__'\) \{\s*Object\.defineProperty\(out, k, \{\s*value: v,/,
	);

	const bridge = fs.readFileSync(
		new URL('../../src/vdom/WorkerDomBridge.ts', import.meta.url),
		'utf8',
	);
	assert.match(
		bridge,
		/if \(key === '__proto__'\) \{\s*Object\.defineProperty\(out, key, \{\s*value: cloned,/,
	);
});
