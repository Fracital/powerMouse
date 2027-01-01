import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

async function loadCsp() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					parsePolicies,
					governsWorkerRequests,
					governing,
					isLocalScheme,
					isScheme,
					isNetworkScheme,
					browserSources,
					markedPolicy,
					trustedTypesRequired,
					enforcesCode,
					refusalNamed,
					BASE32,
					NAMED_REFUSAL,
				} from './src/csp.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		write: false,
		platform: 'node',
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}#${Math.random()}`
	);
}

const csp = await loadCsp();

function encodeBase32(bytes) {
	let bits = 0;
	let value = 0;
	let out = '';
	for (const byte of bytes) {
		value = (value << 8) | byte;
		bits += 8;
		while (bits >= 5) {
			out += csp.BASE32[(value >>> (bits - 5)) & 31];
			bits -= 5;
		}
	}
	if (bits > 0) out += csp.BASE32[(value << (5 - bits)) & 31];
	return out;
}

describe('src/csp.ts policy parsing and worker/source helpers', () => {
	test('parsePolicies handles empty input, commas, duplicate directives, and meta filtering', () => {
		assert.deepEqual(csp.parsePolicies(null, 'enforce', 'header'), []);
		assert.deepEqual(csp.parsePolicies('', 'enforce', 'header'), []);
		assert.deepEqual(csp.parsePolicies(' , ; ; ', 'enforce', 'header'), []);

		const headerPolicies = csp.parsePolicies(
			"default-src 'self'; Default-Src https://ignored.test; frame-ancestors 'none'; sandbox allow-scripts, img-src data:",
			'enforce',
			'header',
		);
		assert.equal(headerPolicies.length, 2);
		assert.deepEqual(headerPolicies[0].directives.get('default-src'), [
			"'self'",
		]);
		assert.deepEqual(headerPolicies[0].directives.get('frame-ancestors'), [
			"'none'",
		]);
		assert.deepEqual(headerPolicies[0].directives.get('sandbox'), [
			'allow-scripts',
		]);
		assert.deepEqual(headerPolicies[1].directives.get('img-src'), ['data:']);

		const metaPolicies = csp.parsePolicies(
			"frame-ancestors 'none'; report-uri /r; sandbox allow-forms; connect-src 'self'",
			'enforce',
			'meta',
		);
		assert.equal(metaPolicies.length, 1);
		assert.equal(metaPolicies[0].directives.has('frame-ancestors'), false);
		assert.equal(metaPolicies[0].directives.has('report-uri'), false);
		assert.equal(metaPolicies[0].directives.has('sandbox'), false);
		assert.deepEqual(metaPolicies[0].directives.get('connect-src'), ["'self'"]);
	});

	test('governsWorkerRequests and strict-dynamic worker-src fallback', () => {
		const [imgOnly] = csp.parsePolicies('img-src data:', 'enforce', 'header');
		assert.equal(csp.governsWorkerRequests(imgOnly), false);

		const [connectOnly] = csp.parsePolicies(
			"connect-src 'none'",
			'enforce',
			'header',
		);
		assert.equal(csp.governsWorkerRequests(connectOnly), true);

		const [childFallback] = csp.parsePolicies(
			"child-src 'self'",
			'enforce',
			'header',
		);
		assert.equal(csp.governsWorkerRequests(childFallback), true);

		const [strictWorker] = csp.parsePolicies(
			"worker-src 'strict-dynamic' 'nonce-abc'",
			'enforce',
			'header',
		);
		assert.equal(csp.governing(strictWorker, 'worker-src'), null);
		assert.equal(csp.governsWorkerRequests(strictWorker), false);

		const [strictScript] = csp.parsePolicies(
			"script-src 'strict-dynamic'",
			'enforce',
			'header',
		);
		assert.equal(csp.governing(strictScript, 'worker-src'), null);
		// script-src-elem still falls back to script-src
		assert.equal(csp.governsWorkerRequests(strictScript), true);
		assert.equal(csp.enforcesCode([strictScript]), true);
		assert.equal(csp.enforcesCode([imgOnly]), false);
	});

	test('scheme checks, browserSources blob ordering, markedPolicy, trustedTypesRequired, and refusalNamed', () => {
		assert.equal(csp.isLocalScheme('DATA:'), true);
		assert.equal(csp.isLocalScheme('filesystem:'), true);
		assert.equal(csp.isLocalScheme('https:'), false);
		assert.equal(csp.isNetworkScheme('WSS:'), true);
		assert.equal(csp.isNetworkScheme('blob:'), false);
		assert.equal(csp.isScheme('my+scheme-1.0:'), true);
		assert.equal(csp.isScheme('1bad:'), false);

		assert.deepEqual(
			csp.browserSources(['https:', 'data:', 'blob:', 'mailto:'], 'img-src'),
			["'self'", 'blob:', 'data:', 'mailto:'],
		);
		assert.deepEqual(csp.browserSources(["'none'"], 'img-src'), ["'self'"]);
		assert.deepEqual(csp.browserSources(['data:'], 'img-src'), [
			"'self'",
			'data:',
		]);

		assert.equal(
			csp.markedPolicy("img-src 'none'; connect-src 'self'", 'm0'),
			"img-src 'none'; connect-src 'self' m0:",
		);
		assert.equal(
			csp.markedPolicy("img-src 'none'", 'm1'),
			"img-src 'none' m1:",
		);

		const reportTT = csp.parsePolicies(
			"require-trusted-types-for 'SCRIPT'",
			'report',
			'header',
		);
		const enforceTT = csp.parsePolicies(
			"require-trusted-types-for 'script'",
			'enforce',
			'header',
		);
		assert.equal(csp.trustedTypesRequired([]), null);
		assert.equal(csp.trustedTypesRequired(reportTT), 'report');
		assert.equal(
			csp.trustedTypesRequired([...reportTT, ...enforceTT]),
			'enforce',
		);

		const targetUrl = 'https://example.test/a?b=1';
		const encoded = encodeBase32(Buffer.from(targetUrl, 'utf8'));
		const dotted = encoded.match(/.{1,12}/g).join('.');
		assert.equal(csp.refusalNamed(`${dotted}${csp.NAMED_REFUSAL}`), targetUrl);
		assert.equal(csp.refusalNamed('not-a-refusal.test'), null);
		assert.equal(csp.refusalNamed(`!!!${csp.NAMED_REFUSAL}`), null);
	});
});
