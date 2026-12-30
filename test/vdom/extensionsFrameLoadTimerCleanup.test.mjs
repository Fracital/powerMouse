import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

test('controller extensions frame load waits clear their timeout and listener', () => {
	const src = fs.readFileSync('src/controller/extensions.ts', 'utf8');
	assert.doesNotMatch(
		src,
		/frame\.addEventListener\('load',\s*\(\)\s*=>\s*resolve\(\),\s*\{\s*once:\s*true\s*\}\);/,
	);
	const matches = src.match(
		/clearTimeout\(timer\);\s*frame\.removeEventListener\('load', finish\);/g,
	);
	assert.equal(matches?.length, 2);
});
