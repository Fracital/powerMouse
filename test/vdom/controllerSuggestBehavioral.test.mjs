import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const root = process.cwd();

async function bundleAndImport(entryFile) {
	const result = await esbuild.build({
		entryPoints: [path.resolve(root, entryFile)],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const dataUrl =
		'data:text/javascript;base64,' +
		Buffer.from(code).toString('base64') +
		`#${Math.random()}`;
	return import(dataUrl);
}

test('suggest: parseSuggestions handles OpenSearch, DuckDuckGo, dedupe, and limit', async () => {
	const { parseSuggestions } = await bundleAndImport(
		'src/controller/suggest.ts',
	);

	assert.deepEqual(
		parseSuggestions(
			[
				'cat',
				['  Cat  ', 'cat videos', 'CAT   VIDEOS', 'cat memes', 'cat food'],
			],
			'cat',
			2,
		),
		['cat videos', 'cat memes'],
	);
	assert.deepEqual(
		parseSuggestions(
			[{ phrase: 'rust' }, { phrase: 'rust lang' }, { phrase: 'RUST LANG' }],
			'rust',
			5,
		),
		['rust lang'],
	);
	assert.deepEqual(parseSuggestions({ not: 'array' }, 'q'), []);
	assert.deepEqual(parseSuggestions(['q', ['a']], 'q', 0), []);
});

test('suggest: suggestUrl builds encoded URLs and rejects invalid templates', async () => {
	const { suggestUrl } = await bundleAndImport('src/controller/suggest.ts');

	const google = suggestUrl('hello world', {});
	assert.equal(google.protocol, 'https:');
	assert.ok(google.href.includes('hello%20world'));

	const custom = suggestUrl('a&b', {
		engine: 'duckduckgo',
		endpoint: 'https://suggest.test/q?term=%s',
	});
	assert.equal(custom.href, 'https://suggest.test/q?term=a%26b');

	assert.throws(
		() => suggestUrl('x', { engine: 'nonexistent-engine' }),
		TypeError,
	);
	assert.throws(
		() => suggestUrl('x', { endpoint: 'ftp://suggest.test/?q=%s' }),
		TypeError,
	);
	assert.throws(
		() => suggestUrl('x', { endpoint: 'https://suggest.test/?q=fixed' }),
		TypeError,
	);
});

test('suggest: untilAborted rejects immediately on abort and passes through otherwise', async () => {
	const { untilAborted } = await bundleAndImport('src/controller/suggest.ts');

	assert.equal(await untilAborted(Promise.resolve('ok'), undefined), 'ok');

	const already = new AbortController();
	already.abort(new Error('already'));
	await assert.rejects(
		() => untilAborted(Promise.resolve('late'), already.signal),
		/already/,
	);

	const later = new AbortController();
	const pending = new Promise(() => {});
	const raced = untilAborted(pending, later.signal);
	later.abort(new Error('cancelled'));
	await assert.rejects(() => raced, /cancelled/);
});

test('suggest: suggestThrough follows redirects, strips XSSI guard, and rejects on HTTP errors', async () => {
	const { suggestThrough } = await bundleAndImport('src/controller/suggest.ts');
	const calls = [];
	const transport = {
		async request(url, method, body, headers) {
			calls.push({ url: url.href, method, body, headers });
			if (calls.length === 1) {
				return {
					status: 302,
					statusText: 'Found',
					headers: [['Location', 'https://suggest.test/final']],
					body: null,
				};
			}
			const payload = ')]}\'\n["rust",["rust book","rust async"]]';
			return {
				status: 200,
				statusText: 'OK',
				headers: [['Content-Type', 'application/json; charset=utf-8']],
				body: new ReadableStream({
					start(controller) {
						controller.enqueue(new TextEncoder().encode(payload));
						controller.close();
					},
				}),
			};
		},
	};

	assert.deepEqual(await suggestThrough(transport, '   '), []);
	assert.equal(calls.length, 0);

	const out = await suggestThrough(
		transport,
		'rust',
		{ endpoint: 'https://suggest.test/start?q=%s', limit: 5 },
		'TestAgent/1.0',
	);
	assert.deepEqual(out, ['rust book', 'rust async']);
	assert.equal(calls.length, 2);
	assert.equal(calls[0].url, 'https://suggest.test/start?q=rust');
	assert.equal(calls[1].url, 'https://suggest.test/final');

	const errorTransport = {
		async request() {
			return {
				status: 503,
				statusText: 'Unavailable',
				headers: [],
				body: null,
			};
		},
	};
	await assert.rejects(
		() =>
			suggestThrough(errorTransport, 'rust', {
				endpoint: 'https://suggest.test/start?q=%s',
			}),
		/503/,
	);
});
