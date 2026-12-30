import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

test('VirtualEventSource constructor coerces url only once', () => {
	const src = fs.readFileSync('src/vdom/WorkerGraphicsMediaApis.ts', 'utf8');
	assert.ok(
		src.includes('const rawUrl = String(url);'),
		'VirtualEventSource should coerce url once into rawUrl',
	);
	assert.ok(
		src.includes('resolved = new URL(rawUrl, baseUrl).href;'),
		'VirtualEventSource should pass rawUrl to new URL()',
	);
	assert.ok(
		src.includes('resolved = rawUrl;'),
		'VirtualEventSource catch should reuse rawUrl',
	);
});
