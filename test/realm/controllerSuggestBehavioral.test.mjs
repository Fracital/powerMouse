import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const root = path.resolve(import.meta.dirname, '../..');

async function loadSuggest() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					parseSuggestions,
					suggestUrl,
					untilAborted,
					suggestThrough,
				} from './src/controller/suggest.ts';
			`,
			resolveDir: root,
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	return import(
		`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`
	);
}

test('parseSuggestions: handles OpenSearch arrays, DuckDuckGo phrases, dedupe, and limits', async () => {
	const { parseSuggestions } = await loadSuggest();

	// OpenSearch [query, [completions...]] drops query itself, dedupes case/NFKC, trims whitespace
	assert.deepEqual(
		parseSuggestions(
			[
				'hello',
				['  Hello  ', 'hello   world', 'HELLO WORLD', '  ', 'cat', 'dog'],
			],
			'hello',
			2,
		),
		['hello world', 'cat'],
	);

	// DuckDuckGo [{ phrase }] format
	assert.deepEqual(
		parseSuggestions(
			[{ phrase: 'alpha' }, { phrase: 'beta' }, { phrase: 'Alpha' }],
			'query',
		),
		['alpha', 'beta'],
	);

	// Invalid shapes and non-positive limits
	assert.deepEqual(parseSuggestions(null, 'a'), []);
	assert.deepEqual(parseSuggestions([1, 2, 3], 'a'), []);
	assert.deepEqual(parseSuggestions(['a', ['b']], 'a', 0), []);
});

test('suggestUrl: fills %s template and rejects invalid engines or schemes', async () => {
	const { suggestUrl } = await loadSuggest();

	const built = suggestUrl('hello world', {
		endpoint: 'https://search.example/suggest?q=%s',
	});
	assert.equal(built.href, 'https://search.example/suggest?q=hello%20world');

	assert.throws(() => suggestUrl('x', { engine: 'not-an-engine' }), TypeError);
	assert.throws(
		() => suggestUrl('x', { endpoint: 'ftp://search.example/?q=%s' }),
		TypeError,
	);
	assert.throws(
		() =>
			suggestUrl('x', { endpoint: 'https://search.example/no-placeholder' }),
		TypeError,
	);
});

test('untilAborted: rejects immediately with abort reason', async () => {
	const { untilAborted } = await loadSuggest();

	const ac1 = new AbortController();
	const reason1 = new Error('already cancelled');
	ac1.abort(reason1);
	await assert.rejects(
		() => untilAborted(new Promise(() => {}), ac1.signal),
		(err) => err === reason1,
	);

	const ac2 = new AbortController();
	const reason2 = new Error('cancelled mid-flight');
	const pending = untilAborted(new Promise(() => {}), ac2.signal);
	ac2.abort(reason2);
	await assert.rejects(
		() => pending,
		(err) => err === reason2,
	);
});

test('suggestThrough: strips XSSI prefix, follows redirects, decodes charset, and rejects errors', async () => {
	const { suggestThrough } = await loadSuggest();
	const enc = new TextEncoder();
	const seenUrls = [];

	const fakeTransport = {
		request: async (url) => {
			seenUrls.push(url.href);
			if (seenUrls.length === 1) {
				return {
					status: 302,
					headers: [['Location', 'https://search.example/final?q=tea']],
					body: null,
				};
			}
			const payload =
				")]}'\n" + JSON.stringify(['tea', ['tea', 'tea time', 'teal']]);
			return {
				status: 200,
				headers: [['Content-Type', 'application/json; charset=utf-8']],
				body: enc.encode(payload),
			};
		},
	};

	const results = await suggestThrough(
		fakeTransport,
		'  tea  ',
		{ endpoint: 'https://search.example/start?q=%s', limit: 2 },
		'TestUA/1.0',
	);
	assert.deepEqual(results, ['tea time', 'teal']);
	assert.equal(seenUrls.length, 2);
	assert.equal(seenUrls[1], 'https://search.example/final?q=tea');

	// Empty query does not invoke transport
	const emptyResults = await suggestThrough(
		{
			request: async () => {
				throw new Error('should not be called');
			},
		},
		'   ',
		{ endpoint: 'https://search.example/start?q=%s' },
		'TestUA/1.0',
	);
	assert.deepEqual(emptyResults, []);

	// HTTP error status rejects
	await assert.rejects(
		() =>
			suggestThrough(
				{
					request: async () => ({
						status: 503,
						headers: [],
						body: null,
					}),
				},
				'tea',
				{ endpoint: 'https://search.example/start?q=%s' },
				'TestUA/1.0',
			),
		/answered 503/,
	);
});
