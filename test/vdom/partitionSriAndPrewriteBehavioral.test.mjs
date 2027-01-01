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

const part = await loadModule('src/partition.ts');
const sri = await loadModule('src/sri.ts');
const prewrite = await loadModule('src/prewrite.ts');

const suffix = (host) => {
	if (host.endsWith('.co.uk')) return 'co.uk';
	const idx = host.lastIndexOf('.');
	return idx === -1 ? null : host.slice(idx + 1);
};

describe('src/partition, src/sri, and src/prewrite behavioral', () => {
	test('partition computes registrableDomain, siteOf, partitionOf, ephemeralKey, and nested marks', () => {
		assert.equal(
			part.registrableDomain('a.b.example.co.uk', suffix),
			'example.co.uk',
		);
		assert.equal(part.registrableDomain('127.0.0.1', suffix), '127.0.0.1');
		assert.equal(
			part.siteOf('https://sub.example.com:8443', suffix),
			'https://example.com',
		);
		assert.equal(
			part.partitionOf(
				'https://a.example.com',
				'https://b.example.com',
				suffix,
			),
			'',
		);
		assert.equal(
			part.partitionOf(
				'https://a.example.com',
				'https://a.example.com',
				suffix,
				true,
			),
			'^https://example.com',
		);
		assert.equal(
			part.partitionOf('https://frame.test', 'https://top.example', suffix),
			'^https://top.example',
		);
		const cred = part.credentiallessPartition(
			'https://top.example',
			'n1',
			suffix,
		);
		assert.equal(cred, '^https://top.example!n1');
		assert.equal(part.ephemeralKey(part.partitionSite(cred)), true);
		assert.equal(part.ephemeralKey('https://top.example'), false);

		const mark = part.nestedMark(
			'https://top.example',
			true,
			{
				origin: 'https://mid.example',
				coep: true,
				group: true,
				delegates: 'self',
			},
			['allow-scripts', 'allow-same-origin'],
			true,
			'abc',
		);
		const parsed = part.parseNestedMark(mark);
		assert.equal(parsed.top, 'https://top.example');
		assert.equal(parsed.crossAncestor, true);
		assert.equal(parsed.topOpenerSameOrigin, true);
		assert.equal(parsed.nonce, 'abc');
		assert.equal(parsed.embedder.origin, 'https://mid.example');
		assert.equal(parsed.embedder.delegates, 'self');
		assert.deepEqual(parsed.sandbox, ['allow-same-origin', 'allow-scripts']);
	});

	test('sri normalizes base64, marks routes once, splits marks, and selects strongest items', () => {
		assert.equal(sri.base64Standard('ab-cd_ef'), 'ab+cd/ef');
		assert.equal(sri.base64Standard('abc'), 'abc=');
		assert.equal(sri.integrityMark(''), ';sri=none');
		assert.equal(sri.integrityMark(null), '');

		const mark = sri.integrityMark('sha256-ab+cd/ef== sha512-xyz_');
		assert.ok(mark.startsWith(';sri=256-'));
		const routed = 'https://proxy.example/s/js/https://a.example/x.js';
		const marked = sri.markIntegrity(routed, 'sha384-abcd', '/s/');
		assert.equal(
			marked,
			'https://proxy.example/s/js;sri=384-abcd/https://a.example/x.js',
		);
		// Never double-marks an already-marked route.
		assert.equal(sri.markIntegrity(marked, 'sha512-zzzz', '/s/'), marked);
		assert.deepEqual(sri.splitIntegrityMark('js;sri=384-abcd'), [
			'js',
			'384-abcd',
		]);
		const strongest = sri.strongestItems('sha256-aaaa sha512-bbbb sha512-cccc');
		assert.equal(strongest.length, 2);
		assert.equal(strongest[0].algorithm, 'sha512');
	});

	test('prewrite packs/unpacks large styles and extracts inline scripts and handlers', () => {
		const rules = Array.from(
			{ length: 400 },
			(_, i) => `.c${i}{color:#${String(i % 10).repeat(3)}}`,
		).join('');
		assert.ok(rules.length < 16384);
		const bigCss = rules + rules + rules;
		assert.ok(bigCss.length > 16384);
		assert.equal(
			prewrite.unpackStyle(bigCss, prewrite.packStyle(bigCss, bigCss)),
			bigCss,
		);

		const modified = bigCss.replace('.c0{color:#000}', '.c0{color:#fff}');
		const packed = prewrite.packStyle(bigCss, modified);
		assert.ok(Array.isArray(packed));
		assert.equal(prewrite.unpackStyle(bigCss, packed), modified);

		const html =
			'<script>var a=1;</script><style>.x{}</style><button onclick="go(1)">ok</button>';
		const inline = prewrite.inlineSources(html);
		assert.equal(inline.scripts.length, 1);
		assert.equal(inline.styles.length, 1);
		const handlers = prewrite.handlerSources(html);
		assert.equal(handlers.length, 1);
		assert.equal(handlers[0][0], 'go(1)');
	});
});
