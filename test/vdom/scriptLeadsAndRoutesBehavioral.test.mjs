import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { scriptLead } from './src/scriptLead.ts';
				export { workletAccess } from './src/workletLead.ts';
				export {
					stripSpecifier,
					BARE_SPECIFIER,
					postMessageMethod,
				} from './src/scriptRoutes.ts';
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
	const code = result.outputFiles[0].text;
	const url =
		'data:text/javascript;base64,' + Buffer.from(code).toString('base64');
	return import(url);
}

test('scriptLead keeps non-worklet leads single-line and workletAccess emits valid JS', async () => {
	const { scriptLead, workletAccess, StompURL, Base64Codec } =
		await loadModules();
	const codec = new Base64Codec('');
	const config = { directory: '/stomp/abc/' };
	const url = new StompURL(
		new URL('https://example.com/app.js'),
		codec,
		'/stomp/abc/',
	);

	assert.equal(scriptLead(url, config, 'generic', ''), '');
	for (const type of ['genericModule', 'worker', 'workerModule']) {
		const lead = scriptLead(url, config, type, '');
		assert.equal(
			lead.includes('\n'),
			false,
			`${type} lead must be single-line`,
		);
		assert.ok(lead.length > 0);
	}

	const accessCode = workletAccess('$s$w');
	const fn = new Function(`${accessCode}; return $s$w;`)();
	const api = fn();
	assert.equal(typeof api.get2, 'function');
	assert.equal(api.get2({ a: 42 }, 'a', 'o.a', false), 42);
	assert.equal(api.get2(null, 'a', 'o?.a', true), undefined);
	assert.equal(Object.isFrozen(api), true);
});

test('scriptRoutes handles stripSpecifier, BARE_SPECIFIER, and postMessageMethod', async () => {
	const { stripSpecifier, BARE_SPECIFIER, postMessageMethod } =
		await loadModules();

	assert.equal(stripSpecifier('  ht\rtp://ex.com/\nx \t '), 'http://ex.com/x');
	assert.equal(BARE_SPECIFIER.test('react'), true);
	assert.equal(BARE_SPECIFIER.test('@scope/pkg'), true);
	assert.equal(BARE_SPECIFIER.test('./mod.js'), false);
	assert.equal(BARE_SPECIFIER.test('https://ex.com/a.js'), false);
	assert.equal(BARE_SPECIFIER.test('/abs.js'), false);

	const pm = () => 'sent';
	assert.equal(postMessageMethod({ postMessage: pm }), pm);
	assert.equal(postMessageMethod(null, true), undefined);
	assert.equal(postMessageMethod({}, true), undefined);
	assert.throws(() => postMessageMethod(null, false), TypeError);
	assert.throws(() => postMessageMethod({ postMessage: 123 }), TypeError);
});
