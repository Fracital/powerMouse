import assert from 'node:assert/strict';
import test from 'node:test';
import { build } from 'esbuild';

async function loadModule(entry) {
	const result = await build({
		entryPoints: [entry],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return import(url);
}

test('transformReactTsx preserves out-of-range numeric entities and prototype entity names', async () => {
	const { transformReactTsx } = await loadModule(
		'src/realm/reactTsxRuntime.ts',
	);
	const { code } = transformReactTsx(
		'const el = <div>&#x110000; &#9999999; &toString; &constructor; &amp;</div>;',
	);
	assert.ok(code.includes('&#x110000;'));
	assert.ok(code.includes('&#9999999;'));
	assert.ok(code.includes('&toString;'));
	assert.ok(code.includes('&constructor;'));
	assert.ok(code.includes('&'));
});

test('BytecodeEngine guards non-finite hotThreshold to default 20', async () => {
	const { BytecodeEngine, compileToBytecode } = await loadModule(
		'src/realm/BytecodeEngine.ts',
	);
	const mod = compileToBytecode('return 1;');
	assert.equal(
		new BytecodeEngine(mod, { hotThreshold: Number.NaN }).hotThreshold,
		20,
	);
	assert.equal(
		new BytecodeEngine(mod, { hotThreshold: Number.POSITIVE_INFINITY })
			.hotThreshold,
		20,
	);
	assert.equal(new BytecodeEngine(mod, { hotThreshold: 0 }).hotThreshold, 1);
});
