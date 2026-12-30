import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import esbuild from 'esbuild';

async function loadModules() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export { VirtualCookieJar } from './src/realm/environment.ts';
				export {
					VirtualCookieStore,
					VirtualPermissions,
				} from './src/realm/mdnIndexedDbAndWorkers.ts';
			`,
			resolveDir: process.cwd(),
			loader: 'ts',
		},
		bundle: true,
		format: 'esm',
		platform: 'node',
		write: false,
	});
	const b64 = Buffer.from(result.outputFiles[0].text).toString('base64');
	return import(`data:text/javascript;base64,${b64}`);
}

describe('src/realm/mdnIndexedDbAndWorkers.ts CookieStore and Permissions behavioral', () => {
	test('VirtualCookieStore sets, queries, deletes, emits frozen change events, and hides HttpOnly', async () => {
		const { VirtualCookieJar, VirtualCookieStore } = await loadModules();
		const jar = new VirtualCookieJar();
		const docUrl = new URL('https://app.example/dir/page');
		jar.setCookie('secret=1; HttpOnly; Path=/', docUrl, true);

		const store = new VirtualCookieStore(docUrl.href, jar);
		const events = [];
		store.onchange = (ev) => events.push(ev);

		assert.equal(await store.get('secret'), null);
		await assert.rejects(() => store.set('', 'v'), /must not be empty/);
		await assert.rejects(
			() => store.getAll({ url: 'https://other.example/' }),
			/must match the document origin/,
		);

		await store.set({
			name: 'theme',
			value: 'dark',
			path: '/dir',
			sameSite: 'strict',
		});
		const item = await store.get('theme');
		assert.equal(item.value, 'dark');
		assert.equal(item.sameSite, 'strict');
		assert.equal(item.secure, true);
		assert.equal(events.length, 1);
		assert.equal(Object.isFrozen(events[0].changed), true);
		assert.equal(events[0].changed[0].name, 'theme');

		await store.delete('theme');
		assert.equal(await store.get('theme'), null);
		assert.equal(events.length, 2);
		assert.equal(events[1].deleted[0].name, 'theme');
	});

	test('VirtualPermissions queries, requests, validates descriptor, and notifies PermissionStatus changes', async () => {
		const { VirtualPermissions } = await loadModules();
		const perms = new VirtualPermissions('https://app.example', {
			initialStates: { notifications: 'granted' },
			defaultState: 'prompt',
		});

		await assert.rejects(() => perms.query({}), /name is required/);
		const [notif, cam] = await perms.requestAll([
			{ name: 'notifications' },
			{ name: 'camera' },
		]);
		assert.equal(notif.state, 'granted');
		assert.equal(cam.state, 'prompt');

		let changes = 0;
		cam.onchange = () => {
			changes++;
		};
		cam._updateState('prompt'); // unchanged -> no event
		cam._updateState('denied');
		assert.equal(cam.state, 'denied');
		assert.equal(changes, 1);
	});
});
