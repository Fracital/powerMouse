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
			rememberEmbedderPolicy,
			embedderPolicyOf,
		} from './src/server/embedderPolicies.ts';
		export {
			DOCUMENT_DESTINATIONS,
			isDocumentDestination,
			errorReportScript,
			hostErrorPage,
		} from './src/server/errorPage.ts';
		export { CLIENT_ID, NAVIGATE } from './src/transport/messages.ts';
	`;

	const result = await esbuild.build({
		stdin: {
			contents: entry,
			resolveDir: repoRoot,
			loader: 'ts',
			sourcefile: 'virtual-server-embedder-errorpage.ts',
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

test('embedderPolicies: remember/clear, hash stripping, client promotion, explicit null override, 512-entry cap', async () => {
	const { rememberEmbedderPolicy, embedderPolicyOf } = await loadModules();

	assert.equal(embedderPolicyOf('c0', 'https://host/none'), null);

	// Remembering null on an unknown URL does not shadow a fallback referrer
	rememberEmbedderPolicy('https://host/fallback', 'fb', {
		policy: 'require-corp',
	});
	rememberEmbedderPolicy('https://host/unknown', 'u0', null);
	assert.deepEqual(
		embedderPolicyOf('u0', 'https://host/unknown', 'https://host/fallback'),
		{
			policy: 'require-corp',
		},
	);

	// Remembering policy with hash stripping and credentialless frame flag
	rememberEmbedderPolicy('https://host/doc#h1', 'c1', {
		policy: 'credentialless',
		frame: true,
	});
	assert.deepEqual(embedderPolicyOf('c1'), {
		policy: 'credentialless',
		frame: true,
	});
	assert.deepEqual(embedderPolicyOf(undefined, 'https://host/doc#h2'), {
		policy: 'credentialless',
		frame: true,
	});

	// URL lookup promotes policy into keptClients for c2
	assert.deepEqual(embedderPolicyOf('c2', null, 'https://host/doc#h3'), {
		policy: 'credentialless',
		frame: true,
	});
	assert.deepEqual(embedderPolicyOf('c2'), {
		policy: 'credentialless',
		frame: true,
	});

	// Replacing an existing URL with null stores explicit null (stops fallback) and deletes client
	rememberEmbedderPolicy('https://host/doc#x', 'c1', null);
	assert.equal(
		embedderPolicyOf(undefined, 'https://host/doc', 'https://host/fallback'),
		null,
	);
	assert.equal(embedderPolicyOf('c1'), null);

	// KEPT = 512 FIFO eviction
	for (let i = 0; i < 513; i++) {
		rememberEmbedderPolicy(`https://host/p/${i}`, `ev-${i}`, {
			policy: 'require-corp',
		});
	}
	assert.equal(embedderPolicyOf(undefined, 'https://host/p/0'), null);
	assert.deepEqual(embedderPolicyOf(undefined, 'https://host/p/1'), {
		policy: 'require-corp',
	});
	assert.equal(embedderPolicyOf('ev-0'), null);
	assert.deepEqual(embedderPolicyOf('ev-512'), { policy: 'require-corp' });
});

test('errorPage: destinations, errorReportScript escaping, and hostErrorPage injection/guards', async () => {
	const {
		DOCUMENT_DESTINATIONS,
		isDocumentDestination,
		errorReportScript,
		hostErrorPage,
		CLIENT_ID,
		NAVIGATE,
	} = await loadModules();

	assert.deepEqual([...DOCUMENT_DESTINATIONS].sort(), [
		'document',
		'frame',
		'iframe',
	]);
	assert.equal(isDocumentDestination('document'), true);
	assert.equal(isDocumentDestination('iframe'), true);
	assert.equal(isDocumentDestination('frame'), true);
	assert.equal(isDocumentDestination('script'), false);

	const noClientScript = errorReportScript(
		'https://bad.example/</script>&\u2028\u2029',
	);
	assert.ok(
		noClientScript.includes('\\u003c/script\\u003e\\u0026\\u2028\\u2029'),
	);
	assert.ok(noClientScript.includes(JSON.stringify(NAVIGATE)));
	assert.equal(noClientScript.includes(JSON.stringify(CLIENT_ID)), false);

	const withClientScript = errorReportScript(
		'https://bad.example/',
		'client-42',
	);
	assert.ok(withClientScript.includes(JSON.stringify(CLIENT_ID)));
	assert.ok(withClientScript.includes('"client-42"'));

	const prevLocation = globalThis.location;
	const prevFetch = globalThis.fetch;
	globalThis.location = { origin: 'https://proxy.example' };

	let fetchHandler = async () =>
		new Response('<html><head><title>Err</title></head><body>x</body></html>', {
			status: 200,
		});
	const seenUrls = [];
	globalThis.fetch = async (url, init) => {
		seenUrls.push({ url, cache: init?.cache });
		return fetchHandler(url, init);
	};

	const info = {
		url: 'https://site.example/</script>',
		status: 502,
		error: 'boom',
		kind: 'network',
	};

	try {
		// Unset or cross-origin errorPage returns null without fetching
		assert.equal(await hostErrorPage({}, info), null);
		assert.equal(
			await hostErrorPage(
				{ errorPage: 'https://other.example/err.html' },
				info,
			),
			null,
		);
		assert.equal(seenUrls.length, 0);

		// Non-ok response and fetch rejection return null
		fetchHandler = async () => new Response('nope', { status: 404 });
		assert.equal(await hostErrorPage({ errorPage: '/err.html' }, info), null);
		fetchHandler = async () => {
			throw new Error('offline');
		};
		assert.equal(await hostErrorPage({ errorPage: '/err.html' }, info), null);

		// Injects custom error name + report script right after <head>
		fetchHandler = async () =>
			new Response(
				'<!doctype html><html><HEAD><meta charset="utf-8"></HEAD><body>fail</body></html>',
				{
					status: 200,
				},
			);
		const res = await hostErrorPage(
			{ errorPage: '/err.html', names: { error: 'customErr' } },
			info,
			{ client: 'c-99' },
		);
		assert.ok(res);
		assert.equal(res.status, 502);
		assert.equal(res.headers.get('cache-control'), 'no-store');
		assert.equal(seenUrls.at(-1).url, 'https://proxy.example/err.html');
		assert.equal(seenUrls.at(-1).cache, 'no-store');
		const html = await res.text();
		assert.ok(
			html.startsWith(
				'<!doctype html><html><HEAD><script>globalThis["customErr"] = ',
			),
		);
		assert.ok(html.includes('\\u003c/script\\u003e'));
		assert.ok(html.includes('"c-99"'));

		// Prepends script when HTML has no <head> tag and omits report script when not requested
		fetchHandler = async () => new Response('<p>plain</p>', { status: 200 });
		const noHeadRes = await hostErrorPage({ errorPage: '/plain.html' }, info);
		const noHeadHtml = await noHeadRes.text();
		assert.ok(noHeadHtml.startsWith('<script>globalThis["stompError"] = '));
		assert.ok(noHeadHtml.endsWith('<p>plain</p>'));
		assert.equal(noHeadHtml.includes(JSON.stringify(NAVIGATE)), false);
	} finally {
		globalThis.location = prevLocation;
		globalThis.fetch = prevFetch;
	}
});
