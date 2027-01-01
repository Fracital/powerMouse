import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

async function loadLowerer() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					lowerCompartmentScript,
					clearCompartmentLowerCache,
					getCompartmentLowerCacheSize,
				} from './src/realm/compartmentLowerer.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		write: false,
		platform: 'node',
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

const {
	lowerCompartmentScript,
	clearCompartmentLowerCache,
	getCompartmentLowerCacheSize,
} = await loadLowerer();

describe('compartmentLowerer lowerCache FIFO hit behavior', () => {
	test('returns identical cached result on hit and keeps FIFO order without LRU reorder', () => {
		clearCompartmentLowerCache();
		assert.equal(getCompartmentLowerCacheSize(), 0);

		const s0 = 'const a0 = 1 + 0; globalThis.v0 = a0;';
		const s1 = 'const a1 = 1 + 1; globalThis.v1 = a1;';
		const r0 = lowerCompartmentScript(s0);
		const r1 = lowerCompartmentScript(s1);
		assert.equal(getCompartmentLowerCacheSize(), 2);

		// Repeated hits return the exact cached result object
		assert.equal(lowerCompartmentScript(s0), r0);
		assert.equal(lowerCompartmentScript(s1), r1);
		assert.equal(lowerCompartmentScript(s0), r0);
		assert.equal(getCompartmentLowerCacheSize(), 2);

		// Fill up to max entries (512) and push one more: s0 stays oldest under FIFO
		for (let i = 2; i < 513; i++) {
			lowerCompartmentScript(
				`const a${i} = 1 + ${i}; globalThis.v${i} = a${i};`,
			);
		}
		assert.equal(getCompartmentLowerCacheSize(), 512);

		// s0 was evicted (recomputed -> new result object), while s1 is still cached
		assert.equal(lowerCompartmentScript(s1), r1);
		assert.notEqual(lowerCompartmentScript(s0), r0);
	});
});
