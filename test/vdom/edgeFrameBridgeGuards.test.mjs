import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

test('EdgeBundleClient clears readyPromise race timer', () => {
	const src = readFileSync(
		new URL('../../src/vdom/EdgeBundleClient.ts', import.meta.url),
		'utf8',
	);
	assert.match(
		src,
		/readyTimer = setTimeout\(resolve, 150\);[\s\S]*\.finally\(\(\) => \{\s*if \(readyTimer !== undefined\) clearTimeout\(readyTimer\);/,
	);
});

test('FrameBridge guards child dispose and port listener removal errors', () => {
	const src = readFileSync(
		new URL('../../src/vdom/FrameBridge.ts', import.meta.url),
		'utf8',
	);
	assert.match(
		src,
		/for \(const child of this\.childFrames\.slice\(\)\) \{\s*try \{\s*child\.dispose\(\);\s*\} catch \{/,
	);
	assert.match(
		src,
		/try \{\s*if \(\s*entry\.usedAddEventListener &&[\s\S]*entry\.port\.removeEventListener\('message', entry\.handler\);[\s\S]*\} catch \{/,
	);
});
