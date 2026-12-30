import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

const out = esbuild.buildSync({
	entryPoints: ['src/realm/mdnWebPlatform.ts'],
	bundle: true,
	format: 'cjs',
	platform: 'node',
	write: false,
});
const mod = { exports: {} };
new Function('exports', 'require', 'module', out.outputFiles[0].text)(
	mod.exports,
	() => null,
	mod,
);
const { VirtualPerformance } = mod.exports;

test('VirtualPerformance.mark reads startTime option once', () => {
	const perf = new VirtualPerformance();
	let reads = 0;
	const entry = perf.mark('m1', {
		get startTime() {
			reads++;
			return 42.5;
		},
	});
	assert.equal(reads, 1);
	assert.equal(entry.startTime, 42.5);
});
