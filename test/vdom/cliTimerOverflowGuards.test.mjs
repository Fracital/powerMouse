import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

const stompDriver = fs.readFileSync('src/cli/stompDriver.ts', 'utf8');
const stompCli = fs.readFileSync('src/cli/stomp.ts', 'utf8');

test('stompDriver and stomp CLI clamp timer delays to finite signed 32-bit range', () => {
	assert.ok(
		stompDriver.includes(
			'const delay = Number.isFinite(ms) ? Math.min(Math.max(0, ms), 0x7fffffff) : 0;',
		) && stompDriver.includes('Math.min(timeoutMs, 0x7fffffff)'),
		'expected finite 0x7fffffff timer clamps in stompDriver.ts',
	);
	assert.ok(
		stompCli.includes(
			'const delay = Number.isFinite(ms) ? Math.min(Math.max(0, ms), 0x7fffffff) : 0;',
		) && stompCli.includes('Math.min(timeoutMs, 0x7fffffff)'),
		'expected finite 0x7fffffff timer clamps in stomp.ts',
	);
});
