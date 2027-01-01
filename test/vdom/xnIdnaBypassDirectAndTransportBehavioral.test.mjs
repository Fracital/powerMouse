import assert from 'node:assert/strict';
import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

async function loadModules() {
	const outDir = join(
		tmpdir(),
		`stomp-xn-idna-e1200-${process.pid}-${Date.now()}`,
	);
	mkdirSync(outDir, { recursive: true });
	const attrsOut = join(outDir, 'attrs.mjs');
	const wttOut = join(outDir, 'webTransportTrace.mjs');
	const thOut = join(outDir, 'transparentHttp.mjs');
	await Promise.all([
		esbuild.build({
			entryPoints: ['src/direct/attrs.ts'],
			bundle: true,
			format: 'esm',
			platform: 'neutral',
			target: 'es2022',
			outfile: attrsOut,
		}),
		esbuild.build({
			entryPoints: ['src/transport/webTransportTrace.ts'],
			bundle: true,
			format: 'esm',
			platform: 'neutral',
			target: 'es2022',
			outfile: wttOut,
		}),
		esbuild.build({
			entryPoints: ['src/transport/transparentHttp.ts'],
			bundle: true,
			format: 'esm',
			platform: 'neutral',
			target: 'es2022',
			outfile: thOut,
		}),
	]);
	const [attrs, wtt, th] = await Promise.all([
		import(pathToFileURL(attrsOut).href),
		import(pathToFileURL(wttOut).href),
		import(pathToFileURL(thOut).href),
	]);
	return {
		attrs,
		wtt,
		th,
		cleanup: () => rmSync(outDir, { recursive: true, force: true }),
	};
}

test('webTransportTrace.originOf and direct/attrs.resolveMaybe reject invalid xn-- IDNA hosts (E1200)', async () => {
	const { attrs, wtt, cleanup } = await loadModules();
	try {
		for (const bad of [
			'https://xn--/a',
			'https://xn--9999999999999999999999999.com/',
			'http://sub.xn--/path',
		]) {
			assert.equal(wtt.originOf(bad), '(not a URL)', `wtt.originOf(${bad})`);
			assert.equal(
				attrs.resolveMaybe('/foo', bad),
				null,
				`attrs.resolveMaybe(/foo, ${bad})`,
			);
		}

		// Valid canonical origins still work
		assert.equal(wtt.originOf('https://example.com/a'), 'https://example.com');
		assert.equal(
			attrs.resolveMaybe('/foo', 'https://example.com/a'),
			'https://example.com/foo',
		);
	} finally {
		cleanup();
	}
});
