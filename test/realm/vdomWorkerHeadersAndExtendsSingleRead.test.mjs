import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadWave3() {
	const result = await esbuild.build({
		entryPoints: ['src/realm/mdnWave3Platform.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return import(url);
}

test('CustomElementRegistry.define reads options.extends once and vdomWorker fetch single-reads headers and body', async () => {
	const mod = await loadWave3();
	const reg = new mod.VirtualCustomElementRegistry();
	let extendsReads = 0;
	class MyButton {}
	reg.define(
		'my-button',
		MyButton,
		Object.defineProperties(
			{},
			{
				extends: {
					enumerable: true,
					get() {
						extendsReads++;
						return 'button';
					},
				},
			},
		),
	);
	assert.equal(extendsReads, 1);

	const vw = fs.readFileSync('src/vdom/vdomWorker.ts', 'utf8');
	assert.match(vw, /const rawHeaders = init\?\.headers;/);
	assert.match(vw, /const rawBody = init\?\.body;/);
	assert.doesNotMatch(
		vw,
		/init\?\.headers && !\(init\.headers instanceof Headers\)/,
	);
});
