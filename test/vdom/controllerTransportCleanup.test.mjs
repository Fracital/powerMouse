import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';

const root = resolve(import.meta.dirname, '../..');
const norm = (s) => s.replace(/\s+/g, ' ');

test('controller abortable stream reader releases lock in finally', () => {
	const src = norm(
		readFileSync(resolve(root, 'src/controller/index.ts'), 'utf8'),
	);
	assert.ok(
		src.includes(
			'const reader = stream.getReader(); try { rawBytes = await new Promise<Uint8Array>',
		),
		'controller abortable stream read must wrap promise in try/finally',
	);
	assert.ok(
		src.includes(
			'pump(); }); } finally { try { reader.releaseLock(); } catch {',
		),
		'controller abortable stream read must release reader lock in finally',
	);
});

test('serveTransport clears DECORATE_TIMEOUT_MS timer when decorate settles', () => {
	const src = norm(
		readFileSync(resolve(root, 'src/transport/serveTransport.ts'), 'utf8'),
	);
	assert.ok(
		src.includes(
			'let decorateTimer: ReturnType<typeof setTimeout> | undefined; const decorated = await Promise.race([ decorate(new URL(url), given), new Promise<null>((resolve) => { decorateTimer = setTimeout( () => resolve(null), DECORATE_TIMEOUT_MS, ); }), ]).finally(() => { clearTimeout(decorateTimer); });',
		),
		'serveTransport must clear decorate timeout timer in finally',
	);
});
