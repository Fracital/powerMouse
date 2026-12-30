import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

test('rewrites.ts guards TIMEOUT_HEADER against non-finite values and Content-Length against negative values', () => {
	const src = fs.readFileSync('src/server/rewrites.ts', 'utf8');
	assert.match(
		src,
		/const rawTimeout = abortId\?\.startsWith\('xhr-'\)\s*\? Number\(serverRequest\.headers\.get\(TIMEOUT_HEADER\)\)\s*: 0;\s*const timeout =\s*Number\.isFinite\(rawTimeout\) && rawTimeout > 0 \? rawTimeout : 0;/,
		'TIMEOUT_HEADER must reject Infinity/NaN so setTimeout does not fire immediately',
	);
	assert.match(
		src,
		/bytes: Number\.isFinite\(length\) && length >= 0 \? length : null,/,
		'report bytes must reject negative content-length',
	);
});
