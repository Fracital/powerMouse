import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

test('mdnDomCore guards VirtualShadowRoot null init and AbortSignal.any cleanup', () => {
	const src = readFileSync(
		new URL('../../src/vdom/mdnDomCore.ts', import.meta.url),
		'utf8',
	);
	assert.match(
		src,
		/constructor\(host: VirtualElement, init: VirtualShadowRootInit\) \{\s*const opts = init \?\? \(\{\} as VirtualShadowRootInit\);\s*const mode = String\(opts\.mode\);/,
	);
	assert.match(
		src,
		/const onSourceAbort = \(source: VirtualAbortSignal\): void => \{\s*for \(const off of cleanups\) \{\s*try \{\s*off\(\);\s*\} catch \{/,
	);
});
