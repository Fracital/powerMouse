import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadWebPlatform() {
	const result = await esbuild.build({
		entryPoints: [path.resolve('src/realm/mdnWebPlatform.ts')],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const url = `data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`;
	return import(url);
}

test('remaining 9 classes in mdnWebPlatform expose Symbol.toStringTag', async () => {
	const {
		VirtualDOMException,
		VirtualNavigator,
		VirtualTextDecoder,
		VirtualTextEncoder,
		VirtualPerformanceEntry,
		VirtualPerformanceMark,
		VirtualPerformanceMeasure,
		VirtualConsole,
		VirtualObjectURLRegistry,
	} = await loadWebPlatform();

	const cases = [
		[new VirtualDOMException('msg', 'SyntaxError'), 'DOMException'],
		[new VirtualNavigator(), 'Navigator'],
		[new VirtualTextDecoder(), 'TextDecoder'],
		[new VirtualTextEncoder(), 'TextEncoder'],
		[new VirtualPerformanceEntry('e', 'mark', 0, 0), 'PerformanceEntry'],
		[new VirtualPerformanceMark('m'), 'PerformanceMark'],
		[new VirtualPerformanceMeasure('ms', 0, 1), 'PerformanceMeasure'],
		[new VirtualConsole(), 'Console'],
		[new VirtualObjectURLRegistry(), 'ObjectURLRegistry'],
	];

	for (const [instance, tag] of cases) {
		assert.equal(instance[Symbol.toStringTag], tag);
		assert.equal(Object.prototype.toString.call(instance), `[object ${tag}]`);
	}
});
