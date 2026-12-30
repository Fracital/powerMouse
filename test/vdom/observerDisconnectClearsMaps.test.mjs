import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));

test('BridgeResizeObserver and BridgeIntersectionObserver clear cached state on disconnect', () => {
	const src = readFileSync(`${root}src/vdom/WorkerDomBridge.ts`, 'utf8');
	assert.match(
		src,
		/this\.targets\.clear\(\);\s*this\.targetBoxes\.clear\(\);\s*this\.lastSizes\.clear\(\);\s*this\.zeroSizedTargets\.clear\(\);\s*activeResizeObservers\.delete\(this\);/,
	);
	assert.match(
		src,
		/this\.targets\.clear\(\);\s*this\.lastStates\.clear\(\);\s*this\.pending = \[\];/,
	);
});
