import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

async function loadAttrs() {
	const result = await esbuild.build({
		entryPoints: ['src/direct/attrs.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

const { isJsScriptType, isExternalUrl, resolveMaybe } = await loadAttrs();

describe('direct/attrs helpers', () => {
	test('isJsScriptType matches JS MIMEs and module while rejecting non-JS types', () => {
		assert.equal(isJsScriptType(undefined), true);
		assert.equal(isJsScriptType(null), true);
		assert.equal(isJsScriptType(''), true);
		assert.equal(isJsScriptType('text/javascript'), true);
		assert.equal(isJsScriptType('TEXT/JAVASCRIPT; charset=utf-8'), true);
		assert.equal(isJsScriptType('application/javascript'), true);
		assert.equal(isJsScriptType('module'), true);

		assert.equal(isJsScriptType('application/json'), false);
		assert.equal(isJsScriptType('application/ld+json'), false);
		assert.equal(isJsScriptType('importmap'), false);
		assert.equal(isJsScriptType('text/plain'), false);
	});

	test('isExternalUrl and resolveMaybe filter non-external schemes and resolve relative URLs', () => {
		const base = 'https://app.example.com/dir/page.html';
		assert.equal(isExternalUrl(''), false);
		assert.equal(isExternalUrl('   '), false);
		assert.equal(isExternalUrl('#frag'), false);
		assert.equal(isExternalUrl('data:text/plain,hi'), false);
		assert.equal(isExternalUrl('blob:https://app.example.com/1'), false);
		assert.equal(isExternalUrl('about:blank'), false);
		assert.equal(isExternalUrl('javascript:void(0)'), false);
		assert.equal(isExternalUrl('mailto:a@b.test'), false);
		assert.equal(isExternalUrl('tel:+15551234567'), false);
		assert.equal(isExternalUrl('sms:+15551234567'), false);

		assert.equal(isExternalUrl('app.js'), true);
		assert.equal(isExternalUrl('https://cdn.example.com/a.js'), true);

		assert.equal(resolveMaybe('#frag', base), null);
		assert.equal(
			resolveMaybe(' app.js ', base),
			'https://app.example.com/dir/app.js',
		);
		assert.equal(
			resolveMaybe('../x.png', base),
			'https://app.example.com/x.png',
		);
		assert.equal(resolveMaybe('https://[::invalid]/a', base), null);
	});
});
