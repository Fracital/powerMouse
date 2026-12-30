import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';

const root = resolve(import.meta.dirname, '../..');
const norm = (s) => s.replace(/\s+/g, ' ');

test('WorkerDomBridge.dispose clears observedResizeNodeCounts and siblingWindowProxies', () => {
	const src = norm(
		readFileSync(resolve(root, 'src/vdom/WorkerDomBridge.ts'), 'utf8'),
	);
	assert.ok(
		src.includes(
			'activeIntersectionObservers.clear(); observedResizeNodeCounts.clear(); siblingWindowProxies.clear(); trackedMediaQueries.clear();',
		),
		'WorkerDomBridge.dispose must clear observedResizeNodeCounts and siblingWindowProxies',
	);
});
