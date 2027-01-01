import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

test('ServiceWorkerGlobal ordered jar store builds query string directly matching URLSearchParams', () => {
	const src = readFileSync(
		'src/inject/worker/modules/ServiceWorkerGlobal.ts',
		'utf8',
	);
	assert.ok(
		src.includes(
			"const url = `${jarRoute('ordered')}?sender=${encodeURIComponent(sender)}&seq=${seq}&base=${base}`;",
		),
		'expected direct query string concat for ordered jar route',
	);
	assert.equal(
		src.includes("new URL(jarRoute('ordered'))"),
		false,
		'ordered jar route must not allocate URL',
	);

	const jarRoute = (action) => `https://proxy.test/stomp/jar/${action}`;
	for (const sender of ['sw-1', 'worker:a&b=c+d', 'tab 2/frame']) {
		for (const [seq, base] of [
			[0, 0],
			[4, 2],
			[12, 12],
		]) {
			const fast = `${jarRoute('ordered')}?sender=${encodeURIComponent(sender)}&seq=${seq}&base=${base}`;
			const ref = new URL(jarRoute('ordered'));
			ref.searchParams.set('sender', sender);
			ref.searchParams.set('seq', String(seq));
			ref.searchParams.set('base', String(base));
			assert.equal(fast, ref.href.replace(/\+/g, '%20'));
		}
	}
});
