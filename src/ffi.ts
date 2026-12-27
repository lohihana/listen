// The standalone compiler provides Bun.FFI. Keep native bindings lazy so
// Linux (including Node development) never loads a foreign library.
type Abi = 'u64' | 'i32' | 'u32' | 'buffer';
type Native<T extends Abi> = T extends 'buffer' ? Uint8Array : T extends 'u64' ? bigint : number;
interface Signature { args: readonly Abi[]; returns: Exclude<Abi, 'buffer'> }
type Args<T extends readonly Abi[]> = { [K in keyof T]: Native<T[K]> };
type Symbols<T extends Record<string, Signature>> = {
  [K in keyof T]: (...args: Args<T[K]['args']>) => Native<T[K]['returns']>
};

declare const Bun: {
  FFI: { dlopen<T extends Record<string, Signature>>(path: string, defs: T): { symbols: Symbols<T> } };
};

export function library<const T extends Record<string, Signature>>(path: string, defs: T): () => Symbols<T> {
  let api: ReturnType<typeof Bun.FFI.dlopen<T>> | undefined;
  return () => (api ??= Bun.FFI.dlopen(path, defs)).symbols;
}
