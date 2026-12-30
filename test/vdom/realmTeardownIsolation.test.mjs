import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadModule(entryPoint) {
	const result = await esbuild.build({
		entryPoints: [entryPoint],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return import(url);
}

test('SharedWorkerRegistry.terminateAll isolates throwing instance', async () => {
	const mod = await loadModule('src/realm/mdnIndexedDbAndWorkers.ts');
	const reg = new mod.SharedWorkerRegistry();
	let secondTerminated = false;
	reg.set('a', {
		terminate() {
			throw new Error('boom');
		},
	});
	reg.set('b', {
		terminate() {
			secondTerminated = true;
		},
	});
	assert.doesNotThrow(() => reg.terminateAll());
	assert.equal(secondTerminated, true);
	assert.equal(reg.get('a'), undefined);
	assert.equal(reg.get('b'), undefined);
});

test('VirtualRTCPeerConnection.close isolates throwing data channel close', async () => {
	const mod = await loadModule('src/realm/mdnWebAudioRtc.ts');
	const pc = new mod.VirtualRTCPeerConnection();
	const dc1 = pc.createDataChannel('one');
	const dc2 = pc.createDataChannel('two');
	dc1.close = () => {
		throw new Error('dc1 close boom');
	};
	let dc2Closed = false;
	const origClose = dc2.close.bind(dc2);
	dc2.close = () => {
		dc2Closed = true;
		origClose();
	};
	assert.doesNotThrow(() => pc.close());
	assert.equal(dc2Closed, true);
	assert.equal(pc.signalingState, 'closed');
	assert.equal(pc.iceConnectionState, 'closed');
	assert.equal(pc.connectionState, 'closed');
});

test('VirtualWakeLock.releaseAll isolates throwing sentinel release', async () => {
	const mod = await loadModule('src/realm/mdnWave3Platform.ts');
	const wl = new mod.VirtualWakeLock(() => true);
	const s1 = await wl.request('screen');
	const s2 = await wl.request('screen');
	s1.release = async () => {
		throw new Error('s1 release boom');
	};
	let s2Released = false;
	const origRelease = s2.release.bind(s2);
	s2.release = async () => {
		s2Released = true;
		return origRelease();
	};
	await assert.doesNotReject(() => wl.releaseAll());
	assert.equal(s2Released, true);
	assert.equal(wl.activeCount, 1);
});
