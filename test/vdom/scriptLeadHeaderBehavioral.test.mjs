import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

async function loadScriptLead() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { scriptLead } from './src/scriptLead.ts';
				export { default as StompURL } from './src/StompURL.ts';
				export { Base64Codec } from './src/Codecs.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

const { scriptLead, StompURL, Base64Codec } = await loadScriptLead();

describe('scriptLead generated prologues', () => {
	const config = {
		directory: '/stomp/',
		scope: '/stomp/',
		server: 'http://localhost:8080',
		codec: new Base64Codec(),
	};
	const url = new StompURL(
		'https://site.example/app.js',
		config.codec,
		config.directory,
	);

	test('emits single-line bootstrap for classic, worker, module, and workerModule types', () => {
		const classic = scriptLead(url, config, 'script', '/*p*/');
		assert.equal(classic, '/*p*/');

		const mod = scriptLead(url, config, 'genericModule', '/*m*/');
		assert.ok(mod.includes('import.meta.url = "https://site.example/app.js";'));
		assert.ok(mod.includes('import.meta.resolve ='));
		assert.ok(mod.endsWith('/*m*/'));
		assert.equal(mod.includes('\n'), false);

		const worker = scriptLead(url, config, 'worker', '');
		assert.ok(worker.includes('importScripts('));
		assert.ok(worker.includes('createClient('));
		assert.equal(worker.includes('\n'), false);

		const workerMod = scriptLead(url, config, 'workerModule', '');
		assert.ok(workerMod.includes('await fetch('));
		assert.ok(workerMod.includes('import.meta.url ='));
		assert.equal(workerMod.includes('\n'), false);
	});
});
