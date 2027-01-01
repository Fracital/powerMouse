import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '../..');

async function loadModules() {
	const entry = `
		export {
			reportingEndpoints,
			queueReport,
		} from './src/server/reportUploads.ts';
		export {
			HTTPS_ONLY_ROUTE,
			rememberHttpsOnlyUpgrade,
			httpsOnlyUpgradeOf,
			takeHttpsOnlyOffer,
			httpsOnlyPage,
		} from './src/server/httpsOnly.ts';
	`;

	const result = await esbuild.build({
		stdin: {
			contents: entry,
			resolveDir: repoRoot,
			loader: 'ts',
			sourcefile: 'virtual-server-reports-httpsonly.ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
		plugins: [
			{
				name: 'stub-error-page',
				setup(build) {
					build.onResolve({ filter: /^\.\/errorPage$/ }, () => ({
						path: '__stub_errorPage__',
						namespace: 'stub',
					}));
					build.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({
						contents: `export const errorReportScript = () => '';`,
						loader: 'js',
					}));
				},
			},
		],
	});

	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code, 'utf8').toString('base64')}`;
	return import(url);
}

test('reportUploads: reportingEndpoints parsing, validation, and same/cross-origin delivery', async () => {
	const { reportingEndpoints, queueReport } = await loadModules();

	const httpsDoc = new URL('https://app.example/page');
	const httpDoc = new URL('http://app.example/page');

	assert.equal(reportingEndpoints(null, httpsDoc), undefined);
	assert.equal(reportingEndpoints('', httpsDoc), undefined);
	assert.equal(
		reportingEndpoints('csp="https://r.example/csp"', httpDoc),
		undefined,
	);

	const parsed = reportingEndpoints(
		[
			'csp="/csp"',
			'dup="https://first.example/r"',
			'dup="https://last.example/r"',
			'loop1="http://localhost:8080/r"',
			'loop2="http://sub.localhost/r"',
			'loop3="http://127.0.0.1:9000/r"',
			'loop4="http://[::1]/r"',
			'insecure="http://evil.example/r"',
			'badloop="http://127.0.0.abc/r"',
			'invalid="http://[::1"',
			'esc="https://esc.example/a\\"b"; priority=1',
		].join(', '),
		httpsDoc,
	);
	assert.ok(parsed);
	assert.equal(parsed.csp, 'https://app.example/csp');
	assert.equal(parsed.dup, 'https://last.example/r');
	assert.equal(parsed.loop1, 'http://localhost:8080/r');
	assert.equal(parsed.loop2, 'http://sub.localhost/r');
	assert.equal(parsed.loop3, 'http://127.0.0.1:9000/r');
	assert.equal(parsed.loop4, 'http://[::1]/r');
	assert.equal(parsed.esc, 'https://esc.example/a%22b');
	assert.equal('insecure' in parsed, false);
	assert.equal('badloop' in parsed, false);
	assert.equal('invalid' in parsed, false);

	// Invalid queueReport inputs settle immediately without fetching
	const calls = [];
	const uploader = {
		bare: {
			async fetch(url, init) {
				calls.push({ url, init });
				if (init.method === 'OPTIONS') {
					return new Response(null, {
						status: 204,
						headers: {
							'access-control-allow-origin': 'https://app.example',
							'access-control-allow-methods': 'POST',
							'access-control-allow-headers': 'content-type',
						},
					});
				}
				return new Response(null, { status: 204 });
			},
		},
		async cookie(url) {
			return url.origin === 'https://app.example' ? 'sid=abc' : 'other=xyz';
		},
	};

	await queueReport(
		uploader,
		new URL('http://insecure.example/r'),
		'{"type":"csp","url":"https://app.example/","body":{}}',
	);
	await queueReport(uploader, new URL('https://app.example/r'), 'not-json');
	await queueReport(
		uploader,
		new URL('https://app.example/r'),
		'{"type":"csp","url":"https://app.example/","body":[]}',
	);
	await queueReport(
		uploader,
		new URL('https://app.example/r'),
		'{"type":"csp","url":"not-a-url","body":{}}',
	);
	assert.equal(calls.length, 0);

	// First valid report delivers immediately (same-origin includes Cookie, skips OPTIONS, sorts keys)
	await queueReport(
		uploader,
		new URL('https://app.example/reports'),
		JSON.stringify({
			type: 'csp-violation',
			url: 'https://app.example/page',
			body: { z: 1, a: 2 },
		}),
	);
	assert.equal(calls.length, 1);
	assert.equal(calls[0].init.method, 'POST');
	const sameHeaders = new Headers(calls[0].init.headers);
	assert.equal(sameHeaders.get('content-type'), 'application/reports+json');
	assert.equal(sameHeaders.get('cookie'), 'sid=abc');
	assert.equal(sameHeaders.get('origin'), 'https://app.example');
	const payload = JSON.parse(calls[0].init.body);
	assert.equal(payload.length, 1);
	assert.deepEqual(Object.keys(payload[0]), [
		'age',
		'body',
		'type',
		'url',
		'user_agent',
	]);
	assert.deepEqual(Object.keys(payload[0].body), ['a', 'z']);
});

test('httpsOnly: upgrades map, hash stripping, FIFO cap, TTL, interstitial escaping, and one-time offer token', async () => {
	const {
		HTTPS_ONLY_ROUTE,
		rememberHttpsOnlyUpgrade,
		httpsOnlyUpgradeOf,
		takeHttpsOnlyOffer,
		httpsOnlyPage,
	} = await loadModules();

	assert.equal(HTTPS_ONLY_ROUTE, 'https-only');

	const realNow = performance.now.bind(performance);
	let fakeNow = 2000;
	performance.now = () => fakeNow;

	try {
		assert.equal(httpsOnlyUpgradeOf('https://host/missing'), null);

		rememberHttpsOnlyUpgrade(
			'https://host/stomp/abc/html/https://site.example/#h1',
			'http://site.example/',
		);
		assert.equal(
			httpsOnlyUpgradeOf(
				'https://host/stomp/abc/html/https://site.example/#h2',
			),
			'http://site.example/',
		);

		// TTL expiration after 5 minutes
		fakeNow += 5 * 60_000;
		assert.equal(
			httpsOnlyUpgradeOf('https://host/stomp/abc/html/https://site.example/'),
			null,
		);

		// FIFO cap at 64 entries
		for (let i = 0; i < 65; i++) {
			rememberHttpsOnlyUpgrade(`https://host/u/${i}`, `http://s${i}.example/`);
		}
		assert.equal(httpsOnlyUpgradeOf('https://host/u/0'), null);
		assert.equal(httpsOnlyUpgradeOf('https://host/u/1'), 'http://s1.example/');
		assert.equal(
			httpsOnlyUpgradeOf('https://host/u/64'),
			'http://s64.example/',
		);

		// Interstitial mints a 32-hex one-time offer token and escapes script-closing sequences
		const res = httpsOnlyPage(
			'http://insecure.example/path?a=1&b=2',
			'/stomp/abc/html/http://insecure.example/</script>',
			'/stomp/abc/https-only',
			'client-1',
		);
		assert.equal(res.status, 200);
		assert.equal(res.headers.get('cache-control'), 'no-store');
		assert.match(res.headers.get('content-type'), /text\/html/);
		const html = await res.text();
		assert.ok(html.includes('<strong>insecure.example</strong>'));
		assert.ok(!html.includes('</script>"'));
		assert.ok(html.includes('\\u003c/script\\u003e'));

		const tokenMatch = html.match(/body: "([0-9a-f]{32})"/);
		assert.ok(tokenMatch);
		const offerToken = tokenMatch[1];
		assert.equal(takeHttpsOnlyOffer(offerToken), 'insecure.example');
		// Single-use
		assert.equal(takeHttpsOnlyOffer(offerToken), null);

		// Expired offer returns null
		const res2 = httpsOnlyPage('http://expire.example/', '/routed', '/proceed');
		const html2 = await res2.text();
		const token2 = html2.match(/body: "([0-9a-f]{32})"/)[1];
		fakeNow += 5 * 60_000;
		assert.equal(takeHttpsOnlyOffer(token2), null);

		// Invalid `from` URL mints empty offer token
		const badRes = httpsOnlyPage('not-a-url', '/routed', '/proceed');
		const badHtml = await badRes.text();
		assert.ok(badHtml.includes('body: ""'));
	} finally {
		performance.now = realNow;
	}
});
