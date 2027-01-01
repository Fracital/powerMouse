import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

async function loadModule(entryPoint) {
	const result = await esbuild.build({
		entryPoints: [entryPoint],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

const { postMessageMethod, isModuleType, stripSpecifier, isBareSpecifier } =
	await loadModule('src/scriptRoutes.ts');
const {
	CACHE_MARK,
	MARKED_KINDS,
	CACHE_MARK_SHAPE,
	OPAQUE_MARK,
	setCacheMarkSource,
	realmCacheMark,
	splitCacheMark,
} = await loadModule('src/memoryMark.ts');

describe('src/scriptRoutes', () => {
	test('checks postMessage receivers, module types, and bare specifiers', () => {
		const fn = () => {};
		assert.equal(postMessageMethod({ postMessage: fn }), fn);
		assert.equal(postMessageMethod(null, true), undefined);
		assert.equal(postMessageMethod({}, true), undefined);
		assert.throws(() => postMessageMethod(null), TypeError);
		assert.throws(() => postMessageMethod({ postMessage: 123 }), TypeError);

		assert.equal(isModuleType('genericModule'), true);
		assert.equal(isModuleType('workerModule'), true);
		assert.equal(isModuleType('workletModule'), true);
		assert.equal(isModuleType('generic'), false);
		assert.equal(isModuleType('worker'), false);

		assert.equal(stripSpecifier('  ht\rtp://host/x\n'), 'http://host/x');
		assert.equal(isBareSpecifier('ht\rtp://host/x'), false);
		assert.equal(isBareSpecifier('  https://host/x'), false);
		assert.equal(isBareSpecifier('./mod.js'), false);
		assert.equal(isBareSpecifier('lodash'), true);
	});
});

describe('src/memoryMark', () => {
	test('splits cache marks and manages realm mark source', () => {
		assert.equal(CACHE_MARK, ';m=');
		assert.equal(MARKED_KINDS.has('binary'), true);
		assert.equal(MARKED_KINDS.has('binary:set'), true);
		assert.equal(MARKED_KINDS.has('js:generic'), false);
		assert.equal(CACHE_MARK_SHAPE.test(OPAQUE_MARK), true);

		assert.deepEqual(splitCacheMark('binary'), ['binary', '']);
		assert.deepEqual(splitCacheMark('binary;m=abc_123'), ['binary', 'abc_123']);

		assert.equal(realmCacheMark(), '');
		setCacheMarkSource(() => 'site-mark');
		try {
			assert.equal(realmCacheMark(), 'site-mark');
		} finally {
			setCacheMarkSource(null);
		}
		assert.equal(realmCacheMark(), '');
	});
});
