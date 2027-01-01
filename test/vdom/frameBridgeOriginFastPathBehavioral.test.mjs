import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadFrameBridge() {
	const built = await esbuild.build({
		entryPoints: ['src/vdom/FrameBridge.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
		plugins: [
			{
				name: 'skip-unrelated-vdom-wasm',
				setup(build) {
					build.onResolve({ filter: /^\.\/vdomCoreWasm$/ }, () => ({
						path: 'vdom-core-stub',
						namespace: 'stub',
					}));
					build.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({
						contents:
							'export const lz4CompressWasm = () => null; export const lz4DecompressWasm = () => null;',
						loader: 'js',
					}));
				},
			},
		],
	});
	const b64 = Buffer.from(built.outputFiles[0].text).toString('base64');
	return import(`data:text/javascript;base64,${b64}`);
}

test('VirtualFrameProxy postMessage origin matching works for canonical fast path and URL fallbacks', async () => {
	const { VirtualFrameProxy } = await loadFrameBridge();
	const received = [];
	const port = {
		postMessage(msg) {
			received.push(msg);
		},
		close() {},
	};

	const proxy = new VirtualFrameProxy({
		frameId: 'child-1',
		origin: 'https://child.example.com/sub/page?x=1#h',
		localOrigin: 'https://parent.example.com',
		port,
	});

	proxy.postMessage('exact', 'https://child.example.com');
	proxy.postMessage('with-path', 'https://child.example.com/other?a=2');
	proxy.postMessage('upper', 'HTTPS://CHILD.EXAMPLE.COM/path');
	proxy.postMessage('default-port', 'https://child.example.com:443/path');
	proxy.postMessage('mismatch', 'https://other.example.com');
	proxy.postMessage('mismatch-port', 'https://child.example.com:8443');
	assert.equal(received.length, 4);

	assert.throws(() => proxy.postMessage('bad', 'not-a-url'), SyntaxError);
	assert.throws(
		() => proxy.postMessage('opaque', 'data:text/plain,x'),
		SyntaxError,
	);
	assert.throws(
		() => proxy.postMessage('bad-ip', 'http://999.999.999.999/'),
		SyntaxError,
	);
});
