import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';

const root = resolve(import.meta.dirname, '../..');
const norm = (s) => s.replace(/\s+/g, ' ');

test('permissionGates speechStart clears pending and falls back to denied on request rejection', () => {
	const src = norm(
		readFileSync(resolve(root, 'src/inject/permissionGates.ts'), 'utf8'),
	);
	assert.ok(
		src.includes(
			'catch { answer = { call: false, dismissed: false, blocked: false }; } finally { pending.delete(that); }',
		),
		'speechStart must catch request() rejection and clear pending in finally',
	);
});

test('permissionGates permissionElements stops held media on request rejection', () => {
	const src = norm(
		readFileSync(resolve(root, 'src/inject/permissionGates.ts'), 'utf8'),
	);
	assert.ok(
		src.includes(
			'() => { entry.answer = { call: false, dismissed: false }; if (!held.has(element)) return; held.delete(element); stopAll(kind, element); }',
		),
		'permissionElements click handler must settle entry.answer and stop held media on rejection',
	);
});
