import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

const source = fs.readFileSync('src/transport/wispWebTransport.ts', 'utf8');

test('wispWebTransport guards socket timeout and lanes against NaN/Infinity', () => {
	assert.ok(
		source.includes('Number.isFinite(this.#timeoutMs)') &&
			source.includes('? Math.max(DEFAULT_SOCKET_MS, this.#timeoutMs)'),
		'expected finite guard on socketCarrier timeout',
	);
	assert.ok(
		source.includes(
			'const rawLanes = this.#webTransport?.lanes ?? MAX_LANES;',
		) &&
			source.includes(
				'Number.isFinite(rawLanes) ? Math.max(1, Math.floor(rawLanes)) : MAX_LANES',
			),
		'expected finite guard on sessionCarrier lanes',
	);
});
