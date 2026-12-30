import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

test('VaultClient, torSnapshot, and userAgent guard timer delays against NaN, Infinity, and 32-bit overflow', () => {
	const vaultSrc = readFileSync('src/vault/VaultClient.ts', 'utf8');
	assert.match(
		vaultSrc,
		/if \(Number\.isFinite\(mins\) && mins > 0\)\s*\{\s*const delay = Math\.min\(mins \* 60_000, 0x7fffffff\);/,
	);

	const torSrc = readFileSync('demo/torSnapshot.js', 'utf8');
	assert.match(torSrc, /if \(!Number\.isFinite\(minutes\) \|\| minutes <= 0\)/);
	assert.match(
		torSrc,
		/setInterval\(run, Math\.min\(minutes \* 60_000, 0x7fffffff\)\)/,
	);

	const uaSrc = readFileSync('demo/userAgent.js', 'utf8');
	assert.match(
		uaSrc,
		/Number\.isFinite\(timeout\) && timeout > 0\s*\?\s*Math\.min\(timeout, 0x7fffffff\)\s*:\s*10_000;/,
	);
});
