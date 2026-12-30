import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

test('cli addCookies and stomp arg builders avoid unbounded push spreads', () => {
	const driverSrc = fs.readFileSync('src/cli/stompDriver.ts', 'utf8');
	assert.doesNotMatch(driverSrc, /pendingCookies\.push\(\.\.\./);
	assert.match(driverSrc, /for \(const cookie of cookies\)/);

	const cliSrc = fs.readFileSync('src/cli/stomp.ts', 'utf8');
	assert.doesNotMatch(cliSrc, /positional\.push\(\.\.\./);
	assert.doesNotMatch(cliSrc, /nodeArgs\.push\(\.\.\./);
});
