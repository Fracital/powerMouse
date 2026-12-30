import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';

const root = resolve(import.meta.dirname, '../..');
const norm = (s) => s.replace(/\s+/g, ' ');

test('extension runtime serviceWorker keeps postMessage queue alive on rejection', () => {
	const src = norm(
		readFileSync(
			resolve(root, 'src/extensions/runtime/serviceWorker.ts'),
			'utf8',
		),
	);
	assert.ok(
		src.includes(
			"t: 'swm', to: background.ctx, from: ctx.id, url: ctx.url, top, data, }); }) .catch(() => {});",
		),
		'worker.postMessage chain must catch rejections so future messages continue',
	);
});

test('extension runtime messaging.connect fails and cleans up port on rejection', () => {
	const src = norm(
		readFileSync(resolve(root, 'src/extensions/runtime/messaging.ts'), 'utf8'),
	);
	assert.ok(
		src.includes(
			'catch { if (port.connected) port.fail(NO_RECEIVER); } })(); return port.object;',
		),
		'connect() must catch async setup failures and fail the port cleanly',
	);
});
