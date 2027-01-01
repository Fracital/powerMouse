import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const built = esbuild.buildSync({
	entryPoints: [path.resolve('src/vdom/mdnCssomObservers.ts')],
	bundle: true,
	format: 'esm',
	platform: 'node',
	target: 'es2022',
	write: false,
	logLevel: 'silent',
});
const { VirtualCSSStyleDeclaration } = await import(
	`data:text/javascript;base64,${Buffer.from(built.outputFiles[0].text).toString('base64')}`
);

test('VirtualCSSStyleDeclaration proxy setter handles !important case variants and non-important values', () => {
	const style = new VirtualCSSStyleDeclaration();
	style.color = 'red';
	assert.equal(style.getPropertyValue('color'), 'red');
	assert.equal(style.getPropertyPriority('color'), '');

	style.display = 'none !important';
	assert.equal(style.getPropertyValue('display'), 'none');
	assert.equal(style.getPropertyPriority('display'), 'important');

	style.opacity = '0.5 !IMPORTANT';
	assert.equal(style.getPropertyValue('opacity'), '0.5');
	assert.equal(style.getPropertyPriority('opacity'), 'important');

	style.background = 'url(a!b) !ImPoRtAnT';
	assert.equal(style.getPropertyValue('background'), 'url(a!b)');
	assert.equal(style.getPropertyPriority('background'), 'important');

	style.content = '"!importantx"';
	assert.equal(style.getPropertyValue('content'), '"!importantx"');
	assert.equal(style.getPropertyPriority('content'), '');
});

test('controller/index.ts uses shared UTF8_DECODER for shadow fetch and blocked resource decoding', () => {
	const src = fs.readFileSync(path.resolve('src/controller/index.ts'), 'utf8');
	assert.ok(
		src.includes('const UTF8_DECODER = new TextDecoder();'),
		'UTF8_DECODER declaration missing',
	);
	assert.ok(
		src.includes('text: UTF8_DECODER.decode(res.body),'),
		'shadow fetch decode should use UTF8_DECODER',
	);
	assert.ok(
		src.includes('return UTF8_DECODER.decode(decision.resource.body);'),
		'blocked resource decode should use UTF8_DECODER',
	);
});
