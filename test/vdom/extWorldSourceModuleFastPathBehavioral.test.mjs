import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModule() {
	const result = await esbuild.build({
		entryPoints: ['src/server/extensions/worldSource.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return import(url);
}

test('worldModule fast path produces exact wrapper without import or export and escapes sourceURL', async () => {
	const { worldModule } = await loadModule();

	const plain = worldModule(
		'const x = 1 + 2;\nwindow.answer = x;',
		'https://ext.local/my mod.js',
	);
	assert.equal(
		plain,
		"({ i: [], b: [], r: [], f: (function (chrome, window, self, globalThis, document, location, top, parent, frames, $world$import, $world$meta, $world$export, $world$scope) { return async function* () { 'use strict'; $world$export({  }); yield;\nconst x = 1 + 2;\nwindow.answer = x;\n}; }) })\n//# sourceURL=https://ext.local/my%20mod.js",
	);

	const withExport = worldModule(
		'export const y = 42;',
		'https://ext.local/mod.js',
	);
	assert.ok(withExport.includes('yield;'));
	assert.ok(withExport.includes('"y": () => y'));
});
