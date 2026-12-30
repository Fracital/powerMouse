import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

test('bareClient WebSocketStream checks signal.aborted before adding abort listener', () => {
	const src = fs.readFileSync('src/inject/bareClient.ts', 'utf8');
	assert.match(
		src,
		/if \(options\.signal\?\.aborted\) onAbort\(\);\s*else options\.signal\?\.addEventListener\('abort', onAbort, \{ once: true \}\);/,
	);
});
