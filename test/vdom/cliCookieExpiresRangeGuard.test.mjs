import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

test('stompDriver _applyPendingCookies guards expires against Infinity and > 8.64e15', () => {
	const src = fs.readFileSync('src/cli/stompDriver.ts', 'utf8');
	assert.match(
		src,
		/const expiresMs =\s*typeof c\.expires === 'number' \? c\.expires \* 1000 : NaN;\s*if \(\s*Number\.isFinite\(expiresMs\) &&\s*expiresMs > 0 &&\s*expiresMs <= 8\.64e15\s*\) \{\s*line \+= `; expires=\$\{new Date\(expiresMs\)\.toUTCString\(\)\}`;\s*\}/,
	);
});
