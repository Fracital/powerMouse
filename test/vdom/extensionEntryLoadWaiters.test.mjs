import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';

const root = resolve(import.meta.dirname, '../..');
const norm = (s) => s.replace(/\s+/g, ' ');

test('extension runtime entry.ts deletes doc.waiting entry when route fails to load', () => {
	const src = norm(
		readFileSync(resolve(root, 'src/extensions/runtime/entry.ts'), 'utf8'),
	);
	assert.ok(
		src.includes(
			'function failRoute(doc: Doc, id: string, key: string, route: string) { const name = `${id}|${key}`; const waiter = doc.waiting.get(name); if (!waiter) return; doc.waiting.delete(name);',
		),
		'failRoute must delete the waiter entry before invoking it',
	);
	assert.ok(
		src.includes('const failed = () => failRoute(doc, id, key, route);'),
		'local-frame loadRoute must call failRoute on failure',
	);
	assert.ok(
		src.includes('done(); failRoute(doc, id, key, route);'),
		'main-document script error listener must call failRoute',
	);
});
