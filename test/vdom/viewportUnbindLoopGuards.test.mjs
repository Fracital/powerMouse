import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

const root = path.resolve(import.meta.dirname, '../..');

function read(rel) {
	return fs.readFileSync(path.join(root, rel), 'utf8');
}

test('ViewportHost reset() and dispose() isolate unbind cleanup loops', () => {
	const source = read('src/vdom/ViewportHost.ts');
	assert.equal(
		source.match(
			/for \(const unbind of this\.boundMediaNodes\.values\(\)\)\s*\{\s*try\s*\{\s*unbind\(\);\s*\}\s*catch/g,
		)?.length,
		2,
	);
	assert.equal(
		source.match(
			/for \(const unbind of this\.imageLoadCleanups\.values\(\)\)\s*\{\s*try\s*\{\s*unbind\(\);\s*\}\s*catch/g,
		)?.length,
		2,
	);
	assert.equal(
		source.match(
			/for \(const cleanups of this\.innerShadowCleanups\.values\(\)\)\s*\{\s*for \(const unbind of cleanups\)\s*\{\s*try\s*\{\s*unbind\(\);\s*\}\s*catch/g,
		)?.length,
		2,
	);
	assert.equal(
		source.match(
			/for \(const entry of this\.sourceBuffers\.values\(\)\)\s*\{\s*entry\.queue\.length = 0;\s*for \(const unbind of entry\.cleanup\)\s*\{\s*try\s*\{\s*unbind\(\);\s*\}\s*catch/g,
		)?.length,
		2,
	);
	assert.equal(
		source.match(
			/for \(const cleanups of this\.mediaSourceCleanups\.values\(\)\)\s*\{\s*for \(const unbind of cleanups\)\s*\{\s*try\s*\{\s*unbind\(\);\s*\}\s*catch/g,
		)?.length,
		2,
	);
});
