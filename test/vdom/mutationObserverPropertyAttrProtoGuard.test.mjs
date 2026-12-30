import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import esbuild from 'esbuild';

test('propertyAttribute ignores inherited Object.prototype keys', async () => {
	const src = fs.readFileSync(
		'src/inject/dom/modules/MutationObserver.ts',
		'utf8',
	);
	const start = src.indexOf('const PROPERTY_ATTRIBUTES:');
	const end = src.indexOf('\nexport default class', start);
	assert.ok(start !== -1 && end !== -1, 'propertyAttribute not found');
	const transformed = esbuild.transformSync(src.slice(start, end), {
		loader: 'ts',
		format: 'cjs',
	}).code;
	const mod = { exports: {} };
	new Function('exports', 'module', transformed)(mod.exports, mod);
	const { propertyAttribute } = mod.exports;
	assert.equal(propertyAttribute('httpEquiv'), 'http-equiv');
	assert.equal(propertyAttribute('htmlFor'), 'for');
	assert.equal(propertyAttribute('className'), 'class');
	assert.equal(propertyAttribute('constructor'), 'constructor');
	assert.equal(propertyAttribute('toString'), 'tostring');
	assert.equal(propertyAttribute('valueOf'), 'valueof');
	assert.equal(propertyAttribute('__proto__'), '__proto__');
});
