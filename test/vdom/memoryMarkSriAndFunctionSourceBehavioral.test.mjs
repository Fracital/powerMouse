import assert from 'node:assert/strict';
import test from 'node:test';
import { build } from 'esbuild';

async function loadModule(entryPoint) {
	const result = await build({
		entryPoints: [entryPoint],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return import(url);
}

test('memoryMark splits cache marks and reads realmCacheMark source', async () => {
	const {
		MARKED_KINDS,
		CACHE_MARK_SHAPE,
		setCacheMarkSource,
		realmCacheMark,
		splitCacheMark,
	} = await loadModule('src/memoryMark.ts');

	assert.equal(MARKED_KINDS.has('binary'), true);
	assert.equal(MARKED_KINDS.has('html'), false);
	assert.equal(CACHE_MARK_SHAPE.test('abc_123-XYZ'), true);
	assert.equal(CACHE_MARK_SHAPE.test('bad/mark'), false);

	assert.deepEqual(splitCacheMark('binary;m=abc123'), ['binary', 'abc123']);
	assert.deepEqual(splitCacheMark('html'), ['html', '']);

	setCacheMarkSource(() => 'siteMark1');
	assert.equal(realmCacheMark(), 'siteMark1');
	setCacheMarkSource(null);
	assert.equal(realmCacheMark(), '');
});

test('sri normalizes base64, generates marks, avoids double-marking, and selects strongest items', async () => {
	const {
		base64Standard,
		integrityMark,
		markIntegrity,
		splitIntegrityMark,
		strongestItems,
	} = await loadModule('src/sri.ts');

	assert.equal(base64Standard('ab-c_d'), 'ab+c/d==');
	assert.equal(base64Standard('AAAA='), 'AAAA');

	assert.equal(integrityMark(null), '');
	assert.equal(integrityMark(undefined), '');
	assert.equal(integrityMark(''), ';sri=none');
	assert.equal(integrityMark('md5-AAAA'), ';sri=none');
	assert.equal(integrityMark('sha256-ab+c/d==?ct=js'), ';sri=256-ab-c_d');

	const routed = 'https://proxy.example/stomp/k/js/enc';
	const marked = markIntegrity(routed, 'sha384-AAAA', '/stomp/k/');
	assert.equal(marked, 'https://proxy.example/stomp/k/js;sri=384-AAAA/enc');
	// Already marked is unchanged
	assert.equal(markIntegrity(marked, 'sha512-BBBB', '/stomp/k/'), marked);
	// Non-route URLs unchanged
	assert.equal(
		markIntegrity('data:text/javascript,1', 'sha256-AAAA', '/stomp/k/'),
		'data:text/javascript,1',
	);

	assert.deepEqual(splitIntegrityMark('js;sri=384-AAAA'), ['js', '384-AAAA']);
	assert.deepEqual(splitIntegrityMark('js'), ['js', '']);

	assert.deepEqual(
		strongestItems('sha256-AAAA sha512-BBBB sha384-CCCC sha512-DDDD'),
		[
			{ algorithm: 'sha512', digest: 'BBBB' },
			{ algorithm: 'sha512', digest: 'DDDD' },
		],
	);
});

test('functionSource hashes keys, encodes holder statements, and restores original sources', async () => {
	const {
		sourceKey,
		functionMark,
		holderStatement,
		keepSource,
		keepEmbedded,
		keptText,
		originalSource,
	} = await loadModule('src/functionSource.ts');

	const src = 'function greet() { return "hi\\n*<"; }';
	const key = sourceKey(src);
	assert.match(key, /^[0-9a-z]{9}$/);
	assert.equal(sourceKey(src), key);

	const stmt = holderStatement('$s', key, 'a*<\n\r\u2028\u2029b');
	assert.ok(stmt && stmt.includes('function(){/*'));
	assert.ok(
		!stmt.slice(stmt.indexOf('/*') + 2, stmt.indexOf('*/')).includes('\n'),
	);

	keepSource(key, src);
	assert.deepEqual(keptText(key), [src, undefined]);

	const marked = `function greet${functionMark(key, 0, src.length)}() { return "x"; }`;
	assert.equal(originalSource(marked), src);

	// Out-of-bounds slice returns null
	const badSlice = `function greet${functionMark(key, 0, src.length + 10)}() {}`;
	assert.equal(originalSource(badSlice), null);

	// Missing key returns unmarked source
	const missing = `function f${functionMark('zzzzzzzzz', 0, 1)}() {}`;
	assert.equal(originalSource(missing), 'function f() {}');

	// keepEmbedded validates inputs
	assert.equal(
		keepEmbedded(123, 'abcdef', () => {}),
		false,
	);
	assert.equal(
		keepEmbedded('k', 'short', () => {}),
		false,
	);
	assert.equal(keepEmbedded('k', 'abcdef', 'not-fn'), false);
});
