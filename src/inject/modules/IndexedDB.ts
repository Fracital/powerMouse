import Client from '../Client';
import Module from '../Module';
import { redirected, unsuffixed } from '../storageRedirect';
import ProxyModule from './Proxy';

export default class IndexedDBModule extends Module<Client> {
	apply() {
		const client = this.client;
		const global = client.global;
		const proxyModule = client.getModule(ProxyModule)!;

		const factory = global.IDBFactory.prototype as IDBFactory & {
			databases?: () => Promise<IDBDatabaseInfo[]>;
		};
		const withScopedName = (
			target: (...args: never[]) => unknown,
			that: unknown,
			args: unknown[],
		) => {
			const [own, key] = redirected(that, client.nativeKey);
			if (typeof args[0] === 'string') args[0] = `${args[0]}@${key}`;
			return Reflect.apply(target, own, args);
		};

		factory.open = proxyModule.wrapFunction(factory.open, withScopedName);

		// deleting a database is deleting the page's own
		factory.deleteDatabase = proxyModule.wrapFunction(
			factory.deleteDatabase,
			withScopedName,
		);

		// the page's own databases, by their own names
		if (typeof factory.databases === 'function')
			factory.databases = proxyModule.wrapFunction(
				factory.databases,
				async (target, that, args) => {
					const [own, key] = redirected(that, client.nativeKey);
					const suffix = `@${key}`;
					const list = (await Reflect.apply(
						target,
						own,
						args,
					)) as IDBDatabaseInfo[];
					const result: IDBDatabaseInfo[] = [];
					for (let i = 0; i < list.length; i++) {
						const info = list[i]!;
						if (info.name?.endsWith(suffix))
							result.push({
								...info,
								name: info.name.slice(0, -suffix.length),
							});
					}
					return result;
				},
			);

		const dbProto = global.IDBDatabase.prototype;
		Reflect.defineProperty(dbProto, 'name', {
			get: proxyModule.wrapFunction(
				Reflect.getOwnPropertyDescriptor(dbProto, 'name')!.get!,
				(target, that, args) => {
					// `name@origin`: strip the suffix, not the prefix
					return unsuffixed(
						Reflect.apply(target, that, args) as string,
						client.nativeKey,
						client.firstPartyNativeKey,
					);
				},
			),
		});
	}
}
