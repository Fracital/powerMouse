import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

test('ShadowFrame guards child.dispose() in navigation reset and dispose()', () => {
	const src = readFileSync(
		new URL('../../src/vdom/ShadowFrame.ts', import.meta.url),
		'utf8',
	);
	const matches = src.match(
		/try\s*\{\s*child\.dispose\(\);\s*\}\s*catch\s*\{/g,
	);
	assert.equal(matches?.length, 3);
});

test('ViewportHost guards overlay.dispose() and child.dispose() in dispose()', () => {
	const src = readFileSync(
		new URL('../../src/vdom/ViewportHost.ts', import.meta.url),
		'utf8',
	);
	assert.match(
		src,
		/for \(const overlay of Array\.from\(this\.hostOverlays\.values\(\)\)\) \{\s*try \{\s*overlay\.dispose\(\);\s*\} catch \{/,
	);
	assert.match(
		src,
		/for \(const child of this\.childViewports\.values\(\)\) \{\s*try \{\s*child\.dispose\(\);\s*\} catch \{/,
	);
});
