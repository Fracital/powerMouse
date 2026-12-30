import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

test('WorkerGraphicsMediaApis SSE reader flushes TextDecoder tail before flushEvent', () => {
	const src = fs.readFileSync(
		new URL('../../src/vdom/WorkerGraphicsMediaApis.ts', import.meta.url),
		'utf8',
	);
	assert.match(
		src,
		/const tail = decoder\.decode\(\);\s*if \(tail\) \{\s*buffer \+= tail;\s*\}\s*flushEvent\(\);/,
	);
});
