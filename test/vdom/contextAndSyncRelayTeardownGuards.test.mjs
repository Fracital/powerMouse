import assert from 'node:assert/strict';
import fs from 'node:fs';
import { describe, it } from 'node:test';

const read = (path) => fs.readFileSync(path, 'utf8');

function sliceAfter(src, marker, len = 450) {
	const idx = src.indexOf(marker);
	assert.notEqual(idx, -1, `missing marker: ${marker}`);
	return src.slice(idx, idx + len);
}

describe('extensions runtime context and syncRelay teardown guards', () => {
	it('extensions/runtime/context.ts clears pending #announce timer before rescheduling', () => {
		const src = read('src/extensions/runtime/context.ts');
		const clear = sliceAfter(src, 'natives.clearTimeout(this.#announce);', 120);
		assert.match(clear, /clearTimeout\(this\.#announce\)/);
		assert.match(src, /this\.#announce = natives\.setTimeout\(/);
	});

	it('demo/syncRelay.js removes abort listener and destroys streams on abort', () => {
		const src = read('demo/syncRelay.js');
		assert.match(
			src,
			/if\s*\(onAbort\)\s*signal\.removeEventListener\('abort',\s*onAbort\);/,
		);
		const destroyCalls = src.match(/stream\.destroy\(\);/g);
		assert.ok((destroyCalls?.length ?? 0) >= 3);
	});

	it('demo/torSnapshot.js returns a clearInterval disposer', () => {
		const src = read('demo/torSnapshot.js');
		const body = sliceAfter(src, 'const timer = setInterval(run,', 160);
		assert.match(body, /return \(\) => clearInterval\(timer\);/);
	});
});
