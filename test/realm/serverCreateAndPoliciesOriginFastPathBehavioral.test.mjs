import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import esbuild from 'esbuild';

const ROOT = path.resolve(import.meta.dirname, '..', '..');

function loadUrlShape() {
	const res = esbuild.buildSync({
		entryPoints: [path.join(ROOT, 'src/urlShape.ts')],
		bundle: true,
		format: 'cjs',
		platform: 'node',
		write: false,
	});
	const mod = { exports: {} };
	new Function('exports', 'require', 'module', res.outputFiles[0].text)(
		mod.exports,
		() => {
			throw new Error('unexpected require');
		},
		mod,
	);
	return mod.exports;
}

const { fastCanonicalHost, fastCanonicalOrigin } = loadUrlShape();
const createSrc = fs.readFileSync(
	path.join(ROOT, 'src/server/createServer.ts'),
	'utf8',
);
const policiesSrc = fs.readFileSync(
	path.join(ROOT, 'src/server/contentPolicies.ts'),
	'utf8',
);

test('createServer and contentPolicies reuse fastCanonicalOrigin and fastCanonicalHost with URL parity', () => {
	assert.ok(
		createSrc.includes(
			'return fastCanonicalOrigin(target) ?? new URL(target).origin;',
		),
	);
	assert.ok(
		createSrc.includes(
			'fastCanonicalHost(origin) ?? new URL(origin).hostname,',
		),
	);
	assert.ok(
		policiesSrc.includes(
			'(fastCanonicalOrigin(policy[3]) ?? new URL(policy[3]).origin) !==',
		),
	);

	const cases = [
		'https://example.com/path?a=1',
		'http://sub.example.org/x',
		'https://EXAMPLE.COM:8443/p',
		'ws://ws.example.com/sock',
		'wss://wss.example.com/live',
		'https://xn--bcher-kva.example/x',
		'https://-bad.example/x',
		'data:text/html,x',
	];
	for (const u of cases) {
		const ref = new URL(u);
		assert.equal(fastCanonicalOrigin(u) ?? new URL(u).origin, ref.origin, u);
		assert.equal(fastCanonicalHost(u) ?? new URL(u).hostname, ref.hostname, u);
	}
});
