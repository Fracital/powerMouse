import Client from '../Client';
import { idbSizeParts } from '../idbSizeParts';
import Module from '../Module';
import { storageRedirects } from '../storageRedirect';
import type { UsageNatives } from '../storageUsage';
import ProxyModule from './Proxy';

// taken before the page runs (the sizing reads each value's tag with it)
const tagOf = Object.prototype.toString;
const EMPTY: unknown[] = [];
const QUOTA_METHODS = [
	['queryUsageAndQuota', 0],
	['requestQuota', 1],
] as const;
const DEPRECATED_STORAGES = [
	'webkitTemporaryStorage',
	'webkitPersistentStorage',
];

/**
 * navigator.storage.estimate() for the proxied origin's partition alone.
 * The browser keeps one quota for the proxy origin, so its own answer
 * counts every proxied site's stores (a megabyte another site stored shows
 * in this one's) and STomp's caches; natively a page sees its storage
 * key's usage only. The usage here is that of the stores this context's
 * key names (src/partition.ts): its Cache Storage bodies, its origin
 * private file system's files and its IndexedDB databases, their records
 * sampled per object store and sized as Chrome counts them on disk (the
 * overheads and the compression of large values measured, src/inject/
 * idbSize.ts). The quota keeps what the browser has left for the
 * proxy origin, as natively a quota is the usage plus what is left.
 * localStorage is not counted, as Chrome does not count it.
 */
export default class StorageEstimateModule extends Module<Client> {
	apply() {
		const client = this.client;
		const global = client.global;
		if (typeof global.StorageManager !== 'function') return;
		const manager = global.StorageManager.prototype;
		const estimate = manager.estimate;
		if (typeof estimate !== 'function') return;
		const proxyModule = client.getModule(ProxyModule)!;
		// the native members, before the IndexedDB and Partition modules hook
		// them: the stores' real names carry the key
		const getDirectory = manager.getDirectory;
		const factory = global.IDBFactory?.prototype as
			| (IDBFactory & { databases?: () => Promise<IDBDatabaseInfo[]> })
			| undefined;
		const databases = factory?.databases;
		const openDatabase = factory?.open;
		const cacheKeys = global.CacheStorage?.prototype.keys;
		const cacheOpen = global.CacheStorage?.prototype.open;
		const entryKeys = global.Cache?.prototype.keys;
		const entryMatch = global.Cache?.prototype.match;
		const natives: UsageNatives = {
			getDirectory,
			databases,
			openDatabase,
			cacheKeys,
			cacheOpen,
			entryKeys,
			entryMatch,
			tagOf,
		};

		manager.estimate = proxyModule.wrapFunction(
			estimate,
			async (target, receiver, args) => {
				// (a Storage Access handle's is the first-party key's, and
				// natively details nothing)
				const entry =
					typeof receiver === 'object' && receiver !== null
						? storageRedirects.get(receiver)
						: undefined;
				const handle = entry !== undefined;
				const that = entry ? entry[0] : receiver;
				const key = entry ? entry[1] : client.nativeKey;
				// (a deferred part, ../storageUsage.ts, made before the browser is
				// asked: without it the promise rejects)
				const usageOf = idbSizeParts.storageUsage!();
				const real = (await Reflect.apply(
					target,
					that,
					args,
				)) as StorageEstimate;
				const [caches, fileSystem, indexedDB] = await usageOf(
					natives,
					global as typeof globalThis,
					that,
					key,
				);
				const usage = caches + fileSystem + indexedDB;
				// the dictionary's members in Chrome's order, only those in use
				const usageDetails: Record<string, number> = {};
				if (caches && !handle) usageDetails.caches = caches;
				if (fileSystem && !handle) usageDetails.fileSystem = fileSystem;
				if (indexedDB && !handle) usageDetails.indexedDB = indexedDB;
				const left = Math.max(0, (real.quota ?? 0) - (real.usage ?? 0));
				return { quota: left + usage, usage, usageDetails };
			},
		) as StorageManager['estimate'];

		// navigator.webkitTemporaryStorage and webkitPersistentStorage report
		// the usage and quota estimate() does (measured in Chrome 157): the
		// origin's, so this context's partition's here. The browser checks
		// the arguments and answers first; its answer is then replaced, and a
		// grant is never more than this partition's quota. Reading either
		// object at load would make it and its interface in every frame
		// (about 9 KB of heap a frame, measured with the frame-cost suite),
		// so its members are hooked at the first read of either, before the
		// getter hands the page the object.
		const ownEstimate = manager.estimate;
		const navigator = Reflect.getPrototypeOf(global.navigator) as object;
		const storageOf = Reflect.getOwnPropertyDescriptor(
			navigator,
			'storage',
		)?.get;
		const answer =
			(
				that: unknown,
				success: unknown,
				answer: (estimate: StorageEstimate, granted: number) => number[],
			) =>
			(granted: number) =>
				Reflect.apply(
					ownEstimate,
					Reflect.apply(storageOf!, that, EMPTY),
					EMPTY,
				).then((estimate: StorageEstimate) =>
					Reflect.apply(
						success as Function,
						undefined,
						answer(estimate, granted),
					),
				);
		let hooked = false;
		const hook = (deprecated: object, owner: unknown) => {
			hooked = true;
			const quotas = Reflect.getPrototypeOf(deprecated) as Record<
				string,
				Function
			>;
			for (const [name, at] of QUOTA_METHODS)
				quotas[name] = proxyModule.wrapFunction(
					quotas[name],
					(target, that, args) => {
						if (typeof args[at] === 'function')
							args[at] = answer(owner, args[at], (estimate, granted) =>
								at
									? [Math.min(granted, estimate.quota!)]
									: [estimate.usage!, estimate.quota!],
							);
						return Reflect.apply(target, that, args);
					},
				);
		};
		if (storageOf) {
			const deprecatedGet = (
				target: Function,
				that: unknown,
				args: unknown[],
			) => {
				const deprecated = Reflect.apply(target, that, args);
				if (!hooked && deprecated) hook(deprecated, that);
				return deprecated;
			};
			for (const name of DEPRECATED_STORAGES) {
				const descriptor = Reflect.getOwnPropertyDescriptor(navigator, name);
				if (!descriptor?.get) continue;
				Reflect.defineProperty(navigator, name, {
					...descriptor,
					get: proxyModule.wrapFunction(descriptor.get, deprecatedGet),
				});
			}
		}
	}
}
