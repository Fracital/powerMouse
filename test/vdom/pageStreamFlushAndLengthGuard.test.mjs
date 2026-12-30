import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

test('pageStream flushes TextDecoder on done and rejects invalid record lengths', () => {
	const src = fs.readFileSync('src/inject/dom/pageStream.ts', 'utf8');
	assert.match(
		src,
		/if \(chunk\.done\) \{\s*text \+= Reflect\.apply\(decode, decoder, EMPTY\) as string;\s*break;\s*\}/,
	);
	assert.match(
		src,
		/if \(!Number\.isFinite\(length\) \|\| length < 0\)\s*throw new Error\(`invalid markup stream record length \(\$\{url\}\)`\);/,
	);
});
