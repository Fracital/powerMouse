import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

test('stompDriver and stomp CLI clamp NaN, Infinity, and non-positive timeouts', () => {
	const driverSrc = readFileSync('src/cli/stompDriver.ts', 'utf8');
	assert.match(
		driverSrc,
		/Number\.isFinite\(config\.defaultTimeout\) && config\.defaultTimeout > 0\s*\?\s*Math\.max\(config\.defaultTimeout, 20000\)\s*:\s*20000/,
	);
	assert.match(
		driverSrc,
		/const safeTimeout =\s*Number\.isFinite\(timeoutMs\) && timeoutMs > 0/,
	);

	const cliSrc = readFileSync('src/cli/stomp.ts', 'utf8');
	assert.match(
		cliSrc,
		/const safeTimeout =\s*Number\.isFinite\(timeoutMs\) && timeoutMs > 0 \? timeoutMs : 800;/,
	);
});
