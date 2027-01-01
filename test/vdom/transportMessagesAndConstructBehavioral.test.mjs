import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					siteMetrics,
					workerErrorKey,
					PROXY_METRICS,
					TAO_MARKER,
					BYTES_MARKER,
				} from './src/transport/messages.ts';
				export {
					resolveHttp3,
					transportName,
				} from './src/transport/construct.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url =
		'data:text/javascript;base64,' + Buffer.from(code).toString('base64');
	return import(url);
}

test('transport messages siteMetrics unescapes metric names without touching quoted descriptions', async () => {
	const {
		siteMetrics,
		workerErrorKey,
		PROXY_METRICS,
		TAO_MARKER,
		BYTES_MARKER,
	} = await loadModules();

	assert.equal(
		siteMetrics('stomp-!custom;dur=1, other;desc="stomp-!keep", stomp-!x'),
		'stomp-custom;dur=1, other;desc="stomp-!keep", stomp-x',
	);
	assert.equal(siteMetrics('cdn;dur=5'), 'cdn;dur=5');
	assert.equal(workerErrorKey('$stomp$'), '$stomp$workerError:$stomp$');
	assert.ok(PROXY_METRICS.includes(TAO_MARKER));
	assert.ok(PROXY_METRICS.includes(BYTES_MARKER));
	assert.equal(new Set(PROXY_METRICS).size, PROXY_METRICS.length);
});

test('construct transportName and resolveHttp3 normalize transport module names and h3 URLs', async () => {
	const { transportName, resolveHttp3 } = await loadModules();

	assert.equal(
		transportName(
			'https://host.example/@mercuryworkshop/epoxy-transport/dist/index.mjs',
		),
		'epoxy',
	);
	assert.equal(
		transportName('/assets/libcurl-transport/esm/index.js'),
		'libcurl',
	);
	assert.equal(transportName('/assets/custom.mjs'), 'custom');
	assert.equal(transportName(''), 'transport');

	const base = 'https://host.example/stomp/';
	const plain = { module: '/epoxy/index.mjs', http3: true };
	assert.equal(resolveHttp3(plain, base), plain);

	const withMod = {
		module: '/epoxy/index.mjs',
		http3: { module: '../h3/stomp_h3.js', timeout: 5000 },
	};
	assert.deepEqual(resolveHttp3(withMod, base), {
		module: '/epoxy/index.mjs',
		http3: { module: 'https://host.example/h3/stomp_h3.js', timeout: 5000 },
	});
});
