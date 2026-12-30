import assert from 'node:assert/strict';
import test from 'node:test';
import { build } from 'esbuild';

async function loadModule() {
	const result = await build({
		entryPoints: ['src/realm/mdnWave3Platform.ts'],
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const code = result.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return import(url);
}

test('VirtualGeolocationCoordinates and VirtualNotification read dict properties once', async () => {
	const { VirtualGeolocationCoordinates, VirtualNotification } =
		await loadModule();

	const geoCounts = { altitude: 0, altitudeAccuracy: 0, heading: 0, speed: 0 };
	const coords = new VirtualGeolocationCoordinates({
		latitude: 1,
		longitude: 2,
		accuracy: 3,
		get altitude() {
			geoCounts.altitude++;
			return 10;
		},
		get altitudeAccuracy() {
			geoCounts.altitudeAccuracy++;
			return 4;
		},
		get heading() {
			geoCounts.heading++;
			return 90;
		},
		get speed() {
			geoCounts.speed++;
			return 5;
		},
	});
	assert.equal(coords.altitude, 10);
	assert.equal(coords.altitudeAccuracy, 4);
	assert.equal(coords.heading, 90);
	assert.equal(coords.speed, 5);
	assert.deepEqual(geoCounts, {
		altitude: 1,
		altitudeAccuracy: 1,
		heading: 1,
		speed: 1,
	});

	const nCounts = {
		dir: 0,
		lang: 0,
		body: 0,
		navigate: 0,
		tag: 0,
		image: 0,
		icon: 0,
		badge: 0,
		silent: 0,
		vibrate: 0,
		timestamp: 0,
		data: 0,
		actions: 0,
		actionIcon: 0,
	};
	const note = new VirtualNotification('Hello', {
		get dir() {
			nCounts.dir++;
			return 'rtl';
		},
		get lang() {
			nCounts.lang++;
			return 'en';
		},
		get body() {
			nCounts.body++;
			return 'world';
		},
		get navigate() {
			nCounts.navigate++;
			return '/x';
		},
		get tag() {
			nCounts.tag++;
			return 't1';
		},
		get image() {
			nCounts.image++;
			return '/img.png';
		},
		get icon() {
			nCounts.icon++;
			return '/icon.png';
		},
		get badge() {
			nCounts.badge++;
			return '/badge.png';
		},
		get silent() {
			nCounts.silent++;
			return false;
		},
		get vibrate() {
			nCounts.vibrate++;
			return [100, 50];
		},
		get timestamp() {
			nCounts.timestamp++;
			return 12345;
		},
		get data() {
			nCounts.data++;
			return { a: 1 };
		},
		get actions() {
			nCounts.actions++;
			return [
				{
					action: 'ok',
					title: 'OK',
					get icon() {
						nCounts.actionIcon++;
						return '/ok.png';
					},
				},
			];
		},
	});
	assert.equal(note.dir, 'rtl');
	assert.deepEqual(note.vibrate, [100, 50]);
	assert.equal(note.actions[0].icon, '/ok.png');
	assert.deepEqual(nCounts, {
		dir: 1,
		lang: 1,
		body: 1,
		navigate: 1,
		tag: 1,
		image: 1,
		icon: 1,
		badge: 1,
		silent: 1,
		vibrate: 1,
		timestamp: 1,
		data: 1,
		actions: 1,
		actionIcon: 1,
	});
});
