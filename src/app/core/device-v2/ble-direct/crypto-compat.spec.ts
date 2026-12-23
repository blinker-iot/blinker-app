import { BleDirectCrypto, NoiseNnInitiator, NoisePattern } from './crypto';
import { localSecureNoisePrologue } from './wire';

const hex = (value: string) => Uint8Array.from(value.match(/../g)!, byte => parseInt(byte, 16));

function unsupportedNative(error = new DOMException('Unrecognized name', 'NotSupportedError')) {
  const generateKey = vi.fn(async () => { throw error; });
  const subtle = new Proxy(globalThis.crypto.subtle, {
    get(target, property) {
      if (property === 'generateKey') return generateKey;
      const value = Reflect.get(target, property, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  return {
    subtle,
    getRandomValues: globalThis.crypto.getRandomValues.bind(globalThis.crypto),
    randomUUID: globalThis.crypto.randomUUID.bind(globalThis.crypto),
  } as Crypto;
}

describe('BLE X25519 WebView compatibility', () => {
  it('matches RFC 7748 section 6.1 on the portable implementation', async () => {
    const crypto = new BleDirectCrypto(unsupportedNative());
    const random = vi.spyOn(crypto, 'random').mockReturnValue(hex(
      '77076d0a7318a57d3c16c17251b26645df4c2f87ebc0992ab177fba51db92c2a',
    ));
    const alice = await crypto.x25519();
    expect(random).toHaveBeenCalledWith(32);
    expect(alice.publicKey).toEqual(hex(
      '8520f0098930a754748b7ddcb43ef75a0dbf3a0d26381af4eba4a98eaa9b4e6a',
    ));
    expect(await alice.sharedSecret(hex(
      'de9edb7d7b7dc1b4d35b61c2ece435373f8343c85b78674dadfc7e146f882b4f',
    ))).toEqual(hex(
      '4a5d9d5ba4ce2de1728e3bf480350f25e07e21c947d19e3376f09b3c1e161742',
    ));
    alice.clear?.();
  });

  it('interoperates with native WebCrypto without changing the shared secret', async () => {
    const alice = await new BleDirectCrypto(unsupportedNative()).x25519();
    const bob = await new BleDirectCrypto().x25519();
    const a = await alice.sharedSecret(bob.publicKey);
    const b = await bob.sharedSecret(alice.publicKey);
    expect(a).toEqual(b);
    a.fill(0);
    b.fill(0);
    alice.clear?.();
    bob.clear?.();
  });

  it('rejects malformed, zero and low-order public keys in both providers', async () => {
    for (const crypto of [new BleDirectCrypto(), new BleDirectCrypto(unsupportedNative())]) {
      const pair = await crypto.x25519();
      await expect(pair.sharedSecret(new Uint8Array(31).fill(1)))
        .rejects.toThrow('BLE_DIRECT_REMOTE_KEY_INVALID');
      await expect(pair.sharedSecret(new Uint8Array(32)))
        .rejects.toThrow('BLE_DIRECT_REMOTE_KEY_INVALID');
      const lowOrder = new Uint8Array(32);
      lowOrder[0] = 1;
      await expect(pair.sharedSecret(lowOrder)).rejects.toThrow('BLE_DIRECT_X25519_FAILED');
      pair.clear?.();
    }
  });

  it('does not fall back for a native failure unrelated to algorithm support', async () => {
    const crypto = new BleDirectCrypto(unsupportedNative(
      new DOMException('Key generation failed', 'OperationError'),
    ));
    const random = vi.spyOn(crypto, 'random');
    await expect(crypto.x25519()).rejects.toThrow('BLE_DIRECT_X25519_UNAVAILABLE');
    expect(random).not.toHaveBeenCalled();
  });

  it('fails closed if secure random generation fails', async () => {
    const runtime = unsupportedNative();
    vi.spyOn(runtime, 'getRandomValues').mockImplementation(value => value);
    await expect(new BleDirectCrypto(runtime).x25519()).rejects.toThrow('BLE_DIRECT_RANDOM_FAILED');
  });

  it('wipes portable private key material when cleared and rejects further use', async () => {
    const crypto = new BleDirectCrypto(unsupportedNative());
    const secret = new Uint8Array(32).fill(7);
    vi.spyOn(crypto, 'random').mockReturnValue(secret);
    const pair = await crypto.x25519();
    pair.clear?.();
    expect(secret).toEqual(new Uint8Array(32));
    await expect(pair.sharedSecret(pair.publicKey)).rejects.toThrow('BLE_DIRECT_X25519_FAILED');
  });

  it('clears the ephemeral private key if the Noise handshake is cancelled', async () => {
    const crypto = new BleDirectCrypto(unsupportedNative());
    const secret = new Uint8Array(32).fill(7);
    vi.spyOn(crypto, 'random').mockReturnValue(secret);
    const noise = await NoiseNnInitiator.create(
      crypto, NoisePattern.Nn, localSecureNoisePrologue(NoisePattern.Nn),
    );
    await noise.writeInitiator(Uint8Array.of(1));
    noise.clear();
    expect(secret).toEqual(new Uint8Array(32));
  });
});
