import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

test('HeapSuspend guards BigInt(val.v) against malformed snapshot strings', () => {
	const src = fs.readFileSync(
		new URL('../../src/vdom/HeapSuspend.ts', import.meta.url),
		'utf8',
	);
	assert.match(
		src,
		/case 'bigint':\s*try \{\s*return BigInt\(val\.v\);\s*\} catch \{\s*return 0n;\s*\}/,
	);
});
