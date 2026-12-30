import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

test('ServiceWorkerGlobal, Http3Transport, and moduleGraph avoid unbounded spread calls', () => {
	const swGlobal = fs.readFileSync(
		new URL(
			'../../src/inject/worker/modules/ServiceWorkerGlobal.ts',
			import.meta.url,
		),
		'utf8',
	);
	assert.doesNotMatch(swGlobal, /Math\.min\(\.\.\.inflight\)/);

	const h3 = fs.readFileSync(
		new URL('../../src/transport/http3/Http3Transport.ts', import.meta.url),
		'utf8',
	);
	assert.doesNotMatch(h3, /Math\.min\(\.\.\.unheard\.values\(\)\)/);

	const modGraph = fs.readFileSync(
		new URL('../../src/inject/dom/moduleGraph.ts', import.meta.url),
		'utf8',
	);
	assert.doesNotMatch(
		modGraph,
		/next\.push\(\.\.\.modules\[at\]\.imports\.values\(\)\)/,
	);
});
