import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';

const root = resolve(import.meta.dirname, '../..');
const norm = (s) => s.replace(/\s+/g, ' ');

test('WorkerDomBridge.dispose clears pendingCustomElementsByTag', () => {
	const src = norm(
		readFileSync(resolve(root, 'src/vdom/WorkerDomBridge.ts'), 'utf8'),
	);
	assert.ok(
		src.includes(
			'customElementDefs.clear(); customElementObserved.clear(); customElementWaiters.clear(); pendingCustomElementsByTag.clear();',
		),
		'WorkerDomBridge.dispose must clear pendingCustomElementsByTag alongside other customElement maps',
	);
});
