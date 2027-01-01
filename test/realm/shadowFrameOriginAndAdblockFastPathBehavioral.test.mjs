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

const { fastCanonicalOrigin } = loadUrlShape();
const shadowSrc = fs.readFileSync(
	path.join(ROOT, 'src/vdom/ShadowFrame.ts'),
	'utf8',
);

test('ShadowFrame originOf and injectAdblockScript fast paths preserve exact behavior', () => {
	assert.ok(shadowSrc.includes("trimmed.includes('window.ytcfg.data_')"));
	assert.ok(shadowSrc.includes('const fast = fastCanonicalOrigin(url);'));

	const fnSrc = shadowSrc.slice(
		shadowSrc.indexOf('const CLOSE_SCRIPT_RE ='),
		shadowSrc.indexOf('\nfunction isHttpUrl('),
	);
	const originStart = shadowSrc.indexOf('\nfunction originOf(');
	const originEnd = shadowSrc.indexOf('\nconst dialogEncoder =', originStart);
	const originSrc = shadowSrc.slice(originStart, originEnd);

	const js = esbuild.transformSync(
		`${fnSrc}\n${originSrc}\nreturn { injectAdblockScript, originOf };`,
		{ loader: 'ts' },
	).code;
	const { injectAdblockScript, originOf } = new Function(
		'fastCanonicalOrigin',
		js,
	)(fastCanonicalOrigin);

	assert.equal(originOf('https://example.com/a?b=1'), 'https://example.com');
	assert.equal(
		originOf('https://EXAMPLE.COM:8443/x'),
		'https://example.com:8443',
	);
	assert.equal(originOf('data:text/html,x'), 'null');
	assert.equal(originOf('not a url'), 'null');

	const html = '<html><head><title>t</title></head><body></body></html>';
	const plainOut = injectAdblockScript(html, 'window.ok = 1;');
	assert.ok(plainOut.includes('<head><script data-stomp-adblock="1">'));
	assert.ok(plainOut.includes('window.ok = 1;'));

	const ytOut = injectAdblockScript(
		html,
		'const e=window.ytcfg.data_.INNERTUBE_CONTEXT.client.userAgent;window.ytcfg.data_.INNERTUBE_CONTEXT.client.userAgent="x";',
	);
	assert.ok(
		ytOut.includes(
			'const e=window.ytcfg?.data_?.INNERTUBE_CONTEXT?.client?.userAgent;',
		),
	);
	assert.ok(
		ytOut.includes(
			'if(window.ytcfg?.data_?.INNERTUBE_CONTEXT?.client)window.ytcfg.data_.INNERTUBE_CONTEXT.client.userAgent="x"',
		),
	);

	const escOut = injectAdblockScript(html, 'const s = "</script>";');
	assert.ok(escOut.includes('<\\/script'));
});
