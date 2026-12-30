import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

test('rpc and localNetwork clamp setTimeout delays to 32-bit signed max', () => {
	const rpcSrc = readFileSync('src/transport/rpc.ts', 'utf8');
	assert.match(rpcSrc, /Math\.min\(timeoutMs, 0x7fffffff\)/);

	const lnSrc = readFileSync('src/transport/localNetwork.ts', 'utf8');
	assert.match(
		lnSrc,
		/Number\.isFinite\(timeoutMs\) && timeoutMs > 0\s*\?\s*Math\.min\(timeoutMs, 0x7fffffff\)\s*:\s*1500;/,
	);
	assert.match(
		lnSrc,
		/Number\.isFinite\(this\.timeoutMs\) && this\.timeoutMs > 0\s*\?\s*Math\.min\(this\.timeoutMs, 0x7fffffff\)\s*:\s*1500;/,
	);
});
