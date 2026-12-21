import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { IClientOptions, MqttClient } from 'mqtt';
import { Capacitor } from '@capacitor/core';

import { MqttConnection } from '../model/response.model';
import { openMqttDeviceV2Channel } from './mqtt-channel';

class FakeMqttClient extends EventEmitter {
  readonly subscribe = vi.fn((topic: string, options: unknown, callback: (error?: Error) => void) => {
    callback();
    return this;
  });
  readonly publish = vi.fn((
    topic: string,
    payload: Uint8Array,
    options: unknown,
    callback: (error?: Error) => void,
  ) => {
    callback();
    return this;
  });
  readonly end = vi.fn((force: boolean, options: unknown, callback: () => void) => {
    callback();
    return this;
  });
}

const connection: MqttConnection = {
  host: 'mqtt.example.test',
  port: 443,
  protocol: 'wss',
  url: 'wss://mqtt.example.test/mqtt',
  path: '/mqtt',
  clientId: 'appu-user-a1b2c3d4',
  username: 'appu_user',
  password: 'short-lived-jwt',
  expiresIn: 600,
  publishTopic: '/device/appu-user-a1b2c3d4/s',
  subscribeTopic: '/device/appu-user-a1b2c3d4/r',
  keepalive: 60,
  clean: true,
};

describe('MqttDeviceV2Channel', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('passes the exact wss URL to one MQTT 3.1.1 connection and keeps account topics', async () => {
    vi.stubGlobal('location', new URL('https://app.example.test/devices'));
    const mqttClient = new FakeMqttClient();
    const connect = vi.fn((url: string, options: IClientOptions) => {
      queueMicrotask(() => mqttClient.emit('connect'));
      return mqttClient as unknown as MqttClient;
    });
    const exactUrl = 'wss://MQTT.example.test:443/mqtt';
    const channel = await openMqttDeviceV2Channel({
      ...connection,
      url: exactUrl,
    }, connect);

    expect(connect).toHaveBeenCalledWith(exactUrl, expect.objectContaining({
      clientId: connection.clientId,
      username: connection.username,
      password: connection.password,
      keepalive: connection.keepalive,
      clean: true,
      protocolVersion: 4,
      reconnectPeriod: 0,
      resubscribe: false,
    }));
    expect(mqttClient.subscribe).toHaveBeenCalledWith(
      connection.subscribeTopic,
      { qos: 0 },
      expect.any(Function),
    );

    const received = vi.fn();
    channel.onMessage(received);
    mqttClient.emit('message', '/other/topic', Uint8Array.of(1));
    mqttClient.emit('message', connection.subscribeTopic, Uint8Array.of(2, 3));
    expect(received).toHaveBeenCalledOnce();
    expect(received).toHaveBeenCalledWith(Uint8Array.of(2, 3));

    await channel.publish(Uint8Array.of(4, 5));
    expect(mqttClient.publish).toHaveBeenCalledWith(
      connection.publishTopic,
      Uint8Array.of(4, 5),
      { qos: 0, retain: false },
      expect.any(Function),
    );
    await channel.close();
    expect(mqttClient.end).toHaveBeenCalledOnce();
  });

  it('rejects ws on an HTTPS page before MQTT.js is called', async () => {
    vi.stubGlobal('location', new URL('https://app.example.test/devices'));
    const connect = vi.fn();

    await expect(openMqttDeviceV2Channel({
      ...connection,
      protocol: 'ws',
      url: 'ws://mqtt.example.test/mqtt',
    }, connect)).rejects.toThrow(/must use wss/);
    expect(connect).not.toHaveBeenCalled();
  });

  it('allows ws for a localhost web development page', async () => {
    vi.stubGlobal('location', new URL('https://localhost:8100/devices'));
    const mqttClient = new FakeMqttClient();
    const connect = vi.fn((url: string) => {
      queueMicrotask(() => mqttClient.emit('connect'));
      return mqttClient as unknown as MqttClient;
    });
    const url = 'ws://localhost:1884/mqtt';

    const channel = await openMqttDeviceV2Channel({
      ...connection,
      protocol: 'ws',
      url,
    }, connect);

    expect(connect).toHaveBeenCalledWith(url, expect.any(Object));
    await channel.close();
  });

  it('rejects ws in a native WebView even when its origin is localhost', async () => {
    vi.spyOn(Capacitor, 'isNativePlatform').mockReturnValue(true);
    vi.stubGlobal('location', new URL('https://localhost/devices'));
    const connect = vi.fn();

    await expect(openMqttDeviceV2Channel({
      ...connection,
      protocol: 'ws',
      url: 'ws://mqtt.example.test/mqtt',
    }, connect)).rejects.toThrow(/must use wss/);
    expect(connect).not.toHaveBeenCalled();
  });

  it('rejects TCP credentials instead of silently constructing an unusable browser URL', async () => {
    await expect(openMqttDeviceV2Channel({
      ...connection,
      protocol: 'mqtt',
      url: undefined,
    }, vi.fn())).rejects.toThrow(/WebSocket credential/);
  });

  it('rejects a URL that disagrees with the signed endpoint path', async () => {
    await expect(openMqttDeviceV2Channel({
      ...connection,
      url: 'wss://mqtt.example.test/other',
    }, vi.fn())).rejects.toThrow(/WebSocket URL/);
  });

  it.each([undefined, 'not a URL'] as const)(
    'rejects a missing or malformed URL before MQTT.js is called: %s',
    async url => {
      const connect = vi.fn();
      await expect(openMqttDeviceV2Channel({
        ...connection,
        url,
      }, connect)).rejects.toThrow(/WebSocket/);
      expect(connect).not.toHaveBeenCalled();
    },
  );

  it('skips MQTT.js entirely if startup was already aborted', async () => {
    const abort = new AbortController(), connect = vi.fn();
    abort.abort(new Error('account stopped'));
    await expect(openMqttDeviceV2Channel(connection, connect, abort.signal)).rejects.toThrow('account stopped');
    expect(connect).not.toHaveBeenCalled();
  });

  it.each([
    ['CONNACK', 'timeout'], ['CONNACK', 'abort'],
    ['SUBACK', 'timeout'], ['SUBACK', 'abort'], ['SUBACK', 'close'], ['SUBACK', 'error'],
  ] as const)('ends an interrupted %s wait once on %s even if end never calls back', async (phase, cause) => {
    vi.useFakeTimers();
    const abort = new AbortController(), client = new FakeMqttClient();
    client.end.mockImplementation(() => client);
    client.subscribe.mockImplementation(() => client);
    const result = vi.fn();
    void openMqttDeviceV2Channel(connection, () => client as unknown as MqttClient, abort.signal)
      .then(() => result('opened'), error => result(error));
    if (phase === 'SUBACK') {
      await vi.advanceTimersByTimeAsync(1_000);
      client.emit('connect');
      await vi.advanceTimersByTimeAsync(0);
      expect(client.subscribe).toHaveBeenCalledOnce();
    }
    const reason = new Error('interrupted');
    if (cause === 'timeout') {
      await vi.advanceTimersByTimeAsync(9_999);
      expect(result).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
    } else if (cause === 'abort') abort.abort(reason);
    else if (cause === 'close') client.emit('close');
    else client.emit('error', reason);
    await vi.advanceTimersByTimeAsync(0);
    expect(result).toHaveBeenCalledOnce();
    if (cause === 'abort' || cause === 'error') expect(result).toHaveBeenCalledWith(reason);
    else expect(result.mock.calls[0]![0].message).toMatch(cause === 'close' ? /closed/ : /timed out/);
    client.emit('connect');
    client.subscribe.mock.calls[0]?.[2]();
    client.emit('close');
    abort.abort();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(client.subscribe).toHaveBeenCalledTimes(phase === 'SUBACK' ? 1 : 0);
    expect(client.end).toHaveBeenCalledOnce();
    expect(client.end).toHaveBeenCalledWith(true, {}, expect.any(Function));
    for (const event of ['message', 'error', 'close', 'connect']) expect(client.listenerCount(event)).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('handles cancellation inside connect on a WebView without reason or throwIfAborted', async () => {
    const abort = new AbortController(), client = new FakeMqttClient();
    Object.defineProperties(abort.signal, { reason: { value: undefined }, throwIfAborted: { value: undefined } });
    const opening = openMqttDeviceV2Channel(connection, () => {
      abort.abort();
      return client as unknown as MqttClient;
    }, abort.signal);
    await expect(opening).rejects.toThrow('MQTT connection aborted');
    expect(client.subscribe).not.toHaveBeenCalled();
    expect(client.end).toHaveBeenCalledOnce();
  });

  it('preserves a synchronous subscribe failure even when teardown throws', async () => {
    const client = new FakeMqttClient();
    client.subscribe.mockImplementation(() => { throw new Error('subscribe failed'); });
    client.end.mockImplementation(() => { throw new Error('teardown failed'); });
    const opening = openMqttDeviceV2Channel(connection, () => client as unknown as MqttClient);
    client.emit('connect');
    await expect(opening).rejects.toThrow('subscribe failed');
    expect(client.end).toHaveBeenCalledOnce();
  });

  it('hands ownership to the live channel at SUBACK and keeps normal close graceful', async () => {
    vi.useFakeTimers();
    const abort = new AbortController(), client = new FakeMqttClient();
    const opening = openMqttDeviceV2Channel(connection, () => client as unknown as MqttClient, abort.signal);
    client.emit('connect');
    const channel = await opening;
    abort.abort();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(client.end).not.toHaveBeenCalled();
    await channel.close();
    expect(client.end).toHaveBeenCalledOnce();
    expect(client.end).toHaveBeenCalledWith(false, {}, expect.any(Function));
  });

  it('reports a post-CONNACK error once and still releases the MQTT client', async () => {
    const mqttClient = new FakeMqttClient();
    const channel = await openMqttDeviceV2Channel(connection, () => {
      queueMicrotask(() => mqttClient.emit('connect'));
      return mqttClient as unknown as MqttClient;
    });
    const closed = vi.fn();
    channel.onClose(closed);

    const error = new Error('network failed');
    mqttClient.emit('error', error);
    mqttClient.emit('close');
    expect(closed).toHaveBeenCalledOnce();
    expect(closed).toHaveBeenCalledWith(error);

    await Promise.all([channel.close(), channel.close()]);
    expect(mqttClient.end).toHaveBeenCalledOnce();
  });
});
