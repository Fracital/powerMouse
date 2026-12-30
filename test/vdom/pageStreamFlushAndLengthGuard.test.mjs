import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

test('pageStream flushes TextDecoder, drains records on done, and rejects invalid lengths', () => {
	const src = fs.readFileSync('src/inject/dom/pageStream.ts', 'utf8');
	assert.match(
		src,
		/text \+= chunk\.done\s*\?\s*\(Reflect\.apply\(decode, decoder, EMPTY\) as string\)\s*:\s*\(Reflect\.apply\(decode, decoder, \[chunk\.value, STREAM_OPT\]\) as string\);/,
	);
	assert.match(
		src,
		/if \(ended\) return;\s*\}\s*if \(chunk\.done\) break;\s*\}/,
	);
	assert.match(
		src,
		/if \(!Number\.isFinite\(length\) \|\| length < 0\)\s*throw new Error\(`invalid markup stream record length \(\$\{url\}\)`\);/,
	);
});
