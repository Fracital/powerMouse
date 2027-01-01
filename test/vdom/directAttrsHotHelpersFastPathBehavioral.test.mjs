import assert from 'node:assert/strict';
import { test } from 'node:test';
import esbuild from 'esbuild';

async function loadAttrs() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					isExternalUrl,
					isJsScriptType,
					isObfuscatedNameTag,
				} from './src/direct/attrs.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const dataUrl = `data:text/javascript;base64,${Buffer.from(
		result.outputFiles[0].text,
	).toString('base64')}`;
	return import(dataUrl);
}

test('direct attrs hot helpers preserve exact MIME, frame tag, and external URL semantics', async () => {
	const { isExternalUrl, isJsScriptType, isObfuscatedNameTag } =
		await loadAttrs();

	// isJsScriptType
	assert.equal(isJsScriptType(undefined), true);
	assert.equal(isJsScriptType(''), true);
	assert.equal(isJsScriptType('module'), true);
	assert.equal(isJsScriptType('text/javascript'), true);
	assert.equal(isJsScriptType('TEXT/JAVASCRIPT; charset=utf-8'), true);
	assert.equal(isJsScriptType('application/json'), false);
	assert.equal(isJsScriptType('application/ld+json; charset=utf-8'), false);

	// isObfuscatedNameTag
	assert.equal(isObfuscatedNameTag('IFRAME'), true);
	assert.equal(isObfuscatedNameTag('iframe'), true);
	assert.equal(isObfuscatedNameTag('IfRaMe'), true);
	assert.equal(isObfuscatedNameTag('FRAME'), true);
	assert.equal(isObfuscatedNameTag('frame'), true);
	assert.equal(isObfuscatedNameTag('FrAmE'), true);
	assert.equal(isObfuscatedNameTag('div'), false);
	assert.equal(isObfuscatedNameTag('script'), false);
	assert.equal(isObfuscatedNameTag(undefined), false);

	// isExternalUrl
	assert.equal(isExternalUrl(''), false);
	assert.equal(isExternalUrl('   '), false);
	assert.equal(isExternalUrl('#section'), false);
	assert.equal(isExternalUrl('  #section'), false);
	assert.equal(isExternalUrl('/assets/app.js'), true);
	assert.equal(isExternalUrl('//cdn.example.com/a.js'), true);
	assert.equal(isExternalUrl('https://example.com/page'), true);
	assert.equal(isExternalUrl('HTTPS://EXAMPLE.COM/page'), true);
	assert.equal(isExternalUrl('http://example.com/page'), true);
	assert.equal(isExternalUrl('data:text/plain,hi'), false);
	assert.equal(isExternalUrl('BLOB:https://example.com/1'), false);
	assert.equal(isExternalUrl('javascript:void(0)'), false);
	assert.equal(isExternalUrl('mailto:a@example.com'), false);
	assert.equal(isExternalUrl('about:blank'), false);
	assert.equal(isExternalUrl('tel:+15551234567'), false);
	assert.equal(isExternalUrl('sms:+15551234567'), false);
	assert.equal(isExternalUrl('rel/path.js'), true);
});
