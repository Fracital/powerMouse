import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '../..');

let seq = 0;

async function loadModules() {
	const entry = `
		export {
			rememberUpgradeInsecure,
			upgradesInsecure,
			postNotices,
		} from './src/server/insecureRequests.ts';
		export {
			formFields,
			insecureFormPage,
		} from './src/server/insecureForm.ts';
		export { MIXED_CONTENT_NOTICE } from './src/transport/messages.ts';
	`;

	const result = await esbuild.build({
		stdin: {
			contents: entry,
			resolveDir: repoRoot,
			loader: 'ts',
			sourcefile: 'virtual-server-insecure.ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});

	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code, 'utf8').toString('base64')}#${++seq}`;
	return import(url);
}

test('insecureRequests: remember/disable, hash stripping, promotion, 512-entry cap, and postNotices', async () => {
	const {
		rememberUpgradeInsecure,
		upgradesInsecure,
		postNotices,
		MIXED_CONTENT_NOTICE,
	} = await loadModules();

	assert.equal(upgradesInsecure('c0', 'https://host/none'), false);

	rememberUpgradeInsecure('https://host/doc#a', 'c1');
	assert.equal(upgradesInsecure('c1'), true);
	assert.equal(upgradesInsecure(undefined, 'https://host/doc#b'), true);

	// URL/referrer hit promotes clientId into upgradingClients
	assert.equal(upgradesInsecure('c2', null, 'https://host/doc#c'), true);
	assert.equal(upgradesInsecure('c2'), true);

	// enabled = false clears URL and client
	rememberUpgradeInsecure('https://host/doc#x', 'c1', false);
	assert.equal(upgradesInsecure('c1'), false);
	assert.equal(upgradesInsecure(undefined, 'https://host/doc'), false);

	// KEPT = 512 FIFO eviction
	for (let i = 0; i < 513; i++) {
		rememberUpgradeInsecure(`https://host/u/${i}`, `ev-${i}`);
	}
	assert.equal(upgradesInsecure(undefined, 'https://host/u/0'), false);
	assert.equal(upgradesInsecure(undefined, 'https://host/u/1'), true);
	assert.equal(upgradesInsecure('ev-0'), false);
	assert.equal(upgradesInsecure('ev-512'), true);

	// postNotices routing and error tolerance
	const prevClients = globalThis.clients;
	const sentByGet = [];
	const sentByMatch = [];
	let shouldThrow = false;
	globalThis.clients = {
		async get(id) {
			if (shouldThrow) throw new Error('gone');
			if (id === 'doc-client') return { postMessage: (m) => sentByGet.push(m) };
			return undefined;
		},
		async matchAll() {
			if (shouldThrow) throw new Error('matchAll failed');
			return [
				{
					url: 'https://host/other',
					postMessage: () => assert.fail('wrong window'),
				},
				{
					url: 'https://host/parent#top',
					postMessage: (m) => sentByMatch.push(m),
				},
			];
		},
	};

	try {
		const sample = [{ kind: 'upgraded', url: 'http://sub.example/a.js' }];
		await postNotices([], 'doc-client', 'https://host/parent');
		assert.equal(sentByGet.length, 0);

		await postNotices(sample, 'doc-client', 'https://host/parent');
		assert.deepEqual(sentByGet, [{ [MIXED_CONTENT_NOTICE]: sample }]);

		await postNotices(sample, undefined, 'https://host/parent#ref');
		assert.deepEqual(sentByMatch, [{ [MIXED_CONTENT_NOTICE]: sample }]);

		shouldThrow = true;
		await assert.doesNotReject(() =>
			postNotices(sample, 'doc-client', 'https://host/parent'),
		);
		await assert.doesNotReject(() =>
			postNotices(sample, undefined, 'https://host/parent'),
		);
	} finally {
		globalThis.clients = prevClients;
	}
});

test('insecureForm: formFields parsing and insecureFormPage escaping/method normalization', async () => {
	const { formFields, insecureFormPage } = await loadModules();

	assert.deepEqual(
		await formFields(new Request('https://a.example/s', { method: 'GET' })),
		[],
	);
	assert.deepEqual(
		await formFields(new Request('https://a.example/s', { method: 'HEAD' })),
		[],
	);

	// Non-form content type returns null
	assert.equal(
		await formFields(
			new Request('https://a.example/s', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: '{"a":1}',
			}),
		),
		null,
	);

	// application/x-www-form-urlencoded with charset parameter
	const urlenc = await formFields(
		new Request('https://a.example/s', {
			method: 'POST',
			headers: {
				'content-type': 'Application/X-WWW-Form-Urlencoded; charset=utf-8',
			},
			body: 'user=alice&note=a%20b',
		}),
	);
	assert.deepEqual(urlenc, [
		['user', 'alice'],
		['note', 'a b'],
	]);

	// multipart/form-data containing a File returns null
	const fd = new FormData();
	fd.append('name', 'bob');
	fd.append('upload', new File(['hello'], 'hi.txt', { type: 'text/plain' }));
	assert.equal(
		await formFields(
			new Request('https://a.example/s', { method: 'POST', body: fd }),
		),
		null,
	);

	// insecureFormPage omits form when fields is null
	const noFormRes = insecureFormPage(
		'/routed',
		'POST',
		null,
		'application/x-www-form-urlencoded',
	);
	assert.equal(noFormRes.status, 200);
	assert.equal(noFormRes.headers.get('cache-control'), 'no-store');
	const noFormHtml = await noFormRes.text();
	assert.equal(noFormHtml.includes('<form '), false);
	assert.equal(noFormHtml.includes('id="primary-button"'), true);

	// Escapes HTML entities and normalizes method to get/post
	const formRes = insecureFormPage(
		'/routed?a=1&b="2"',
		'PUT',
		[['<k>', `"v"&'x'`]],
		'text/plain',
	);
	const formHtml = await formRes.text();
	assert.ok(formHtml.includes('method="post"'));
	assert.ok(formHtml.includes('action="/routed?a=1&amp;b=&quot;2&quot;"'));
	assert.ok(
		formHtml.includes(
			'<input type="hidden" name="&lt;k&gt;" value="&quot;v&quot;&amp;&#39;x&#39;">',
		),
	);

	const getRes = insecureFormPage(
		'/routed',
		'get',
		[],
		'application/x-www-form-urlencoded',
	);
	assert.ok((await getRes.text()).includes('method="get"'));
});
