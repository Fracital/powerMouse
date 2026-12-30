import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';

const root = resolve(import.meta.dirname, '../..');
const norm = (s) => s.replace(/\s+/g, ' ');

test('BridgeEventSource cancels non-ok/closed response bodies and releases reader lock', () => {
	const src = norm(
		readFileSync(resolve(root, 'src/vdom/WorkerGraphicsMediaApis.ts'), 'utf8'),
	);
	assert.ok(
		src.includes(
			'if (this._readyState === 2) { await response.body?.cancel().catch(() => {}); return; }',
		),
		'BridgeEventSource must cancel response.body when already closed',
	);
	assert.ok(
		src.includes(
			'if (!response.ok || !response.body) { await response.body?.cancel().catch(() => {}); this._readyState = 2; this._fireError(); return; }',
		),
		'BridgeEventSource must cancel response.body on non-ok response',
	);
	assert.ok(
		src.includes(
			'finally { if (!streamDone) { await reader.cancel().catch(() => {}); } reader.releaseLock(); }',
		),
		'BridgeEventSource must cancel unfinished reader and release lock in finally',
	);
});
