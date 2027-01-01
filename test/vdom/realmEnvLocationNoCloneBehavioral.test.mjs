import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadEnv() {
	const built = await esbuild.build({
		entryPoints: ['src/realm/environment.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const b64 = Buffer.from(built.outputFiles[0].text).toString('base64');
	return import(`data:text/javascript;base64,${b64}`);
}

test('createWebSocket, createWebTransport, and createEventSource resolve URLs via internalUrl', async () => {
	const { RealmEnvironment } = await loadEnv();
	const opened = [];
	class FakeWS {
		constructor(url) {
			opened.push(['ws', url]);
		}
		close() {}
	}
	class FakeWT {
		constructor(url) {
			opened.push(['wt', url]);
		}
		close() {}
	}
	class FakeES {
		constructor(url) {
			opened.push(['es', url]);
		}
		close() {}
	}

	const env = new RealmEnvironment({
		url: 'https://app.example.com/dir/page.html',
		network: { WebSocket: FakeWS, WebTransport: FakeWT, EventSource: FakeES },
	});

	env.createWebSocket('wss://app.example.com/sock');
	env.createWebTransport('https://app.example.com/wt');
	env.createEventSource('events');

	assert.deepEqual(opened, [
		['ws', 'wss://app.example.com/sock'],
		['wt', 'https://app.example.com/wt'],
		['es', 'https://app.example.com/dir/events'],
	]);

	env.dispose();
});
