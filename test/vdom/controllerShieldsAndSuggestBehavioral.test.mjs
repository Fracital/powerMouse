import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function load(entry) {
	const built = await esbuild.build({
		entryPoints: [entry],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const b64 = Buffer.from(built.outputFiles[0].text).toString('base64');
	return import(`data:text/javascript;base64,${b64}`);
}

test('createShields normalizes hosts, merges patches, fires push/onChange, and replaces entries', async () => {
	const { createShields, DEFAULT_SHIELDS } = await load(
		'src/controller/shields.ts',
	);
	const pushed = [];
	const changed = [];
	const shields = createShields(
		(list) => pushed.push(list),
		(host, state) => changed.push([host, state]),
	);

	assert.equal(shields.has('EXAMPLE.COM'), false);
	assert.deepEqual(shields.get('EXAMPLE.COM'), {
		...DEFAULT_SHIELDS,
		host: 'example.com',
	});

	const updated = shields.set('Example.COM', { mode: 'aggressive' });
	assert.equal(shields.has('example.com'), true);
	assert.equal(updated.host, 'example.com');
	assert.equal(updated.mode, 'aggressive');
	assert.equal(updated.enabled, true);
	assert.equal(pushed.length, 1);
	assert.equal(changed.length, 1);
	assert.equal(changed[0][0], 'example.com');

	shields.replace([
		{ host: 'ONE.EXAMPLE', enabled: false },
		{ host: '' },
		null,
		{ host: 'two.example', blockScripts: true },
	]);
	assert.equal(shields.has('example.com'), false);
	assert.equal(shields.all().length, 2);
	assert.equal(shields.get('one.example').enabled, false);
	assert.equal(shields.get('two.example').blockScripts, true);
	assert.equal(pushed.length, 2);
});

test('parseSuggestions and suggestUrl handle OpenSearch, DuckDuckGo, deduplication, and validation', async () => {
	const { parseSuggestions, suggestUrl, untilAborted } = await load(
		'src/controller/suggest.ts',
	);

	assert.deepEqual(
		parseSuggestions(
			['query', ['  query  ', 'Alpha  Beta', 'alpha beta', 'Gamma', '']],
			'QUERY',
			5,
		),
		['Alpha Beta', 'Gamma'],
	);
	assert.deepEqual(
		parseSuggestions(
			[{ phrase: 'one' }, { phrase: 'two' }, { phrase: 'one' }],
			'x',
			2,
		),
		['one', 'two'],
	);
	assert.deepEqual(parseSuggestions('invalid', 'q'), []);
	assert.deepEqual(parseSuggestions(['q', ['a']], 'q', 0), []);

	const url = suggestUrl('hello world', {
		endpoint: 'https://search.example/suggest?q=%s',
	});
	assert.equal(url.href, 'https://search.example/suggest?q=hello%20world');

	assert.throws(
		() => suggestUrl('x', { endpoint: 'javascript:alert(%s)' }),
		TypeError,
	);
	assert.throws(
		() =>
			suggestUrl('x', { endpoint: 'https://search.example/no-placeholder' }),
		TypeError,
	);

	const ac = new AbortController();
	ac.abort(new Error('cancelled'));
	await assert.rejects(
		() => untilAborted(new Promise(() => {}), ac.signal),
		/cancelled/,
	);
});
