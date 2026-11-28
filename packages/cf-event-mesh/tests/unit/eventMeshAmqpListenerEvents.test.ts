import EventEmitter from 'node:events';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { EventMeshAmqpListener } from '../../src/eventMeshAmqpListener.js';
import type { EventMeshAmqpCallbacks, NormalizedEventMessage } from '../../src/eventMeshAmqpListener.js';
import type { EventMeshBinding } from '../../src/eventMeshBindings.js';

type AmqpModule = ConstructorParameters<typeof EventMeshAmqpListener>[3];
type ListenerOptions = ConstructorParameters<typeof EventMeshAmqpListener>[4];

const QUEUE = 'orders';

const binding: EventMeshBinding = {
  index: 2,
  name: 'orders-em',
  instanceName: 'orders-em',
  namespace: 'sap/orders',
  management: {
    uri: 'https://management.example.com',
    oa2: { clientid: 'mgmt-client', clientsecret: 'mgmt-secret', tokenendpoint: 'https://auth.example.com/oauth/token' },
  },
  messaging: {
    uri: 'https://messaging.example.com',
    oa2: { clientid: 'rest-client', clientsecret: 'rest-secret', tokenendpoint: 'https://auth.example.com/oauth/token' },
  },
  amqp: {
    uri: 'wss://amqp.example.com/protocols/amqp10ws',
    oa2: { clientid: 'amqp-client', clientsecret: 'amqp-secret', tokenendpoint: 'https://auth.example.com/oauth/token' },
  },
};

class FakeStream extends EventEmitter {
  readonly detach = vi.fn();

  receiver(): { detach: () => void } {
    return { detach: this.detach };
  }
}

class FakeReceiver extends EventEmitter {
  readonly attachedSources: string[] = [];

  constructor(private readonly stream: FakeStream) {
    super();
  }

  attach(source: string): FakeStream {
    this.attachedSources.push(source);
    return this.stream;
  }
}

class FakeClient extends EventEmitter {
  readonly stream = new FakeStream();
  readonly receivers: { readonly name: string; readonly receiver: FakeReceiver }[] = [];
  readonly connect = vi.fn();
  readonly disconnect = vi.fn();

  constructor(readonly options: unknown) {
    super();
  }

  receiver(name: string): FakeReceiver {
    const receiver = new FakeReceiver(this.stream);
    this.receivers.push({ name, receiver });
    return receiver;
  }
}

interface FakeAmqp {
  readonly module: AmqpModule;
  readonly clients: readonly FakeClient[];
}

function createFakeAmqp(): FakeAmqp {
  const clients: FakeClient[] = [];
  class TrackedClient extends FakeClient {
    constructor(options: unknown) {
      super(options);
      clients.push(this);
    }
  }
  return { module: { Client: TrackedClient }, clients };
}

function onlyClient(amqp: FakeAmqp): FakeClient {
  const [client] = amqp.clients;
  if (client === undefined || amqp.clients.length !== 1) {
    throw new Error(`Expected exactly one AMQP client, got ${String(amqp.clients.length)}`);
  }
  return client;
}

interface RecordedCallbacks {
  readonly callbacks: EventMeshAmqpCallbacks;
  readonly messages: NormalizedEventMessage[];
  readonly errors: string[];
  readonly connected: string[];
}

function recordCallbacks(handleMessage?: (message: NormalizedEventMessage) => void): RecordedCallbacks {
  const messages: NormalizedEventMessage[] = [];
  const errors: string[] = [];
  const connected: string[] = [];
  const callbacks: EventMeshAmqpCallbacks = {
    onMessage: (message) => {
      messages.push(message);
      handleMessage?.(message);
    },
    onError: (message) => {
      errors.push(message);
    },
    onConnected: (description) => {
      connected.push(description);
    },
  };
  return { callbacks, messages, errors, connected };
}

interface ListenerUnderTest {
  readonly amqp: FakeAmqp;
  readonly recorded: RecordedCallbacks;
  readonly listener: EventMeshAmqpListener;
}

function createListener(
  options: ListenerOptions = {},
  handleMessage?: (message: NormalizedEventMessage) => void,
  targetBinding: EventMeshBinding = binding
): ListenerUnderTest {
  const amqp = createFakeAmqp();
  const recorded = recordCallbacks(handleMessage);
  const listener = new EventMeshAmqpListener(targetBinding, QUEUE, recorded.callbacks, amqp.module, options);
  return { amqp, recorded, listener };
}

interface SubscribedListener {
  readonly client: FakeClient;
  readonly recorded: RecordedCallbacks;
}

async function startSubscribed(
  options: ListenerOptions = {},
  handleMessage?: (message: NormalizedEventMessage) => void
): Promise<SubscribedListener> {
  const { amqp, recorded, listener } = createListener(options, handleMessage);
  const started = listener.start();
  const client = onlyClient(amqp);
  client.stream.emit('subscribed');
  await started;
  return { client, recorded };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('EventMeshAmqpListener startup lifecycle', () => {
  it('connects with the binding AMQP settings and resolves once the queue is subscribed', async (): Promise<void> => {
    const { amqp, listener } = createListener();

    const started = listener.start();
    const client = onlyClient(amqp);

    expect(client.options).toEqual({
      uri: 'wss://amqp.example.com/protocols/amqp10ws',
      oa2: {
        endpoint: 'https://auth.example.com/oauth/token',
        client: 'amqp-client',
        secret: 'amqp-secret',
        flow: 'client_credentials',
      },
      sasl: { mechanism: 'ANONYMOUS', identity: 'saptools-cf-event-mesh' },
      amqp: {
        containerID: `saptools-event-${String(process.pid)}-2`,
        maxReceiverLinkCredit: 20,
        minReceiverLinkCredit: 10,
      },
      data: { source: 'queue:orders', host: 'amqp.example.com' },
    });
    expect(client.receivers.map((entry) => entry.name)).toEqual(['saptools-listener-2']);
    expect(client.receivers[0]?.receiver.attachedSources).toEqual(['queue:orders']);
    expect(client.connect).toHaveBeenCalledTimes(1);

    client.stream.emit('subscribed');
    await expect(started).resolves.toBeUndefined();
  });

  it('reports an empty peer description when the connected event carries no peer info', async (): Promise<void> => {
    const { client, recorded } = await startSubscribed();

    client.emit('connected', 0);

    expect(recorded.connected).toEqual(['']);
  });

  it('rejects a second start() while the first one is still pending', async (): Promise<void> => {
    const { amqp, listener } = createListener();
    const first = listener.start();

    await expect(listener.start()).rejects.toThrow('Event Mesh AMQP listener is already starting.');
    expect(amqp.clients).toHaveLength(1);

    onlyClient(amqp).stream.emit('subscribed');
    await expect(first).resolves.toBeUndefined();
  });

  it('rejects startup when the stream closes before the subscription is active', async (): Promise<void> => {
    const { amqp, listener } = createListener();
    const started = listener.start();

    onlyClient(amqp).stream.emit('close');

    await expect(started).rejects.toThrow(
      'Event Mesh AMQP stream closed before subscription became active for queue orders.'
    );
  });

  it('rejects startup when the client disconnects before the subscription is active', async (): Promise<void> => {
    const { amqp, listener } = createListener();
    const started = listener.start();

    onlyClient(amqp).emit('disconnected', false, true);

    await expect(started).rejects.toThrow(
      'Event Mesh AMQP client disconnected before subscription became active for queue orders.'
    );
  });

  it('wraps a non-Error client failure in an Error and reports it', async (): Promise<void> => {
    const { amqp, recorded, listener } = createListener();
    const started = listener.start();

    onlyClient(amqp).emit('error', 'socket hang up');

    await expect(started).rejects.toBeInstanceOf(Error);
    await expect(started).rejects.toThrow(/^socket hang up$/);
    expect(recorded.errors).toEqual(['client error: socket hang up']);
  });

  it('rejects startup without creating a client when the AMQP URI is not a valid URL', async (): Promise<void> => {
    const invalidBinding: EventMeshBinding = { ...binding, amqp: { ...binding.amqp, uri: 'not a url' } };
    const { amqp, listener } = createListener({}, undefined, invalidBinding);

    await expect(listener.start()).rejects.toThrow(TypeError);
    expect(amqp.clients).toHaveLength(0);
  });

  it('does not arm a startup timeout when startupTimeoutMs is 0', async (): Promise<void> => {
    vi.useFakeTimers();
    const { amqp, listener } = createListener({ startupTimeoutMs: 0 });

    const started = listener.start();

    expect(vi.getTimerCount()).toBe(0);
    onlyClient(amqp).stream.emit('subscribed');
    await expect(started).resolves.toBeUndefined();
  });

  it('times out after 30 s by default, closes the transport and ignores a late subscription', async (): Promise<void> => {
    vi.useFakeTimers();
    const { amqp, listener } = createListener();
    const started = listener.start();
    const client = onlyClient(amqp);
    const timedOut = expect(started).rejects.toThrow(
      'Event Mesh AMQP subscription timed out after 30000 ms for queue orders.'
    );

    vi.advanceTimersByTime(29_999);
    expect(client.disconnect).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);

    await timedOut;
    expect(client.stream.detach).toHaveBeenCalledTimes(1);
    expect(client.disconnect).toHaveBeenCalledTimes(1);
    expect(() => client.stream.emit('subscribed')).not.toThrow();
  });

  it('rejects the pending start and closes the transport when stopped before subscribing', async (): Promise<void> => {
    const { amqp, listener } = createListener();
    const started = listener.start();
    const client = onlyClient(amqp);

    listener.stop();

    await expect(started).rejects.toThrow(
      'Event Mesh AMQP listener stopped before subscription became active for queue orders.'
    );
    expect(client.stream.detach).toHaveBeenCalledTimes(1);
    expect(client.disconnect).toHaveBeenCalledTimes(1);
  });
});

describe('EventMeshAmqpListener error reporting after startup', () => {
  it('stops reporting stream errors once the stream has closed', async (): Promise<void> => {
    const { client, recorded } = await startSubscribed();

    client.stream.emit('error', new Error('before close'));
    client.stream.emit('close');
    client.stream.emit('error', new Error('after close'));

    expect(recorded.errors).toEqual(['stream error: before close']);
  });

  it('stops reporting client errors once the client has disconnected', async (): Promise<void> => {
    const { client, recorded } = await startSubscribed();

    client.emit('error', new Error('before disconnect'));
    client.emit('disconnected', false, true);
    client.emit('error', new Error('after disconnect'));

    expect(recorded.errors).toEqual(['client error: before disconnect']);
  });

  it('describes non-string, non-Error stream failures with String()', async (): Promise<void> => {
    const { client, recorded } = await startSubscribed();

    client.stream.emit('error', 1006);

    expect(recorded.errors).toEqual(['stream error: 1006']);
  });
});

describe('EventMeshAmqpListener message normalization', () => {
  it('reads the topic and message id from the AMQP message properties', async (): Promise<void> => {
    const { client, recorded } = await startSubscribed();
    const source = { deliveryTag: 'tag-1', properties: { to: 'topic:sap/orders/created', messageID: 'msg-42' } };

    client.stream.emit('data', { source, payload: { type: 'application/json', chunks: [Buffer.from('{"id":1}')] } });

    expect(recorded.messages).toEqual([
      {
        body: Buffer.from('{"id":1}'),
        contentType: 'application/json',
        topic: 'topic:sap/orders/created',
        messageId: 'msg-42',
        headers: { source, payloadProperties: {} },
      },
    ]);
  });

  it('falls back to a numeric delivery tag when the properties carry no message id', async (): Promise<void> => {
    const { client, recorded } = await startSubscribed();
    const source = { properties: { subject: 'orders/updated' }, deliveryTag: 7 };

    client.stream.emit('data', { source, payload: { data: { id: 7 } } });

    expect(recorded.messages).toEqual([
      {
        body: Buffer.from('{"id":7}'),
        contentType: 'application/json',
        topic: 'orders/updated',
        messageId: '7',
        headers: { source, payloadProperties: {} },
      },
    ]);
  });

  it('passes raw Buffer payloads through and leaves topic and id null without a source', async (): Promise<void> => {
    const { client, recorded } = await startSubscribed();

    client.stream.emit('data', { payload: Buffer.from('raw-bytes') });

    expect(recorded.messages).toEqual([
      {
        body: Buffer.from('raw-bytes'),
        contentType: 'application/octet-stream',
        topic: null,
        messageId: null,
        headers: { source: {}, payloadProperties: {} },
      },
    ]);
  });

  it('concatenates string, Uint8Array and Buffer chunks and exposes payload properties', async (): Promise<void> => {
    const { client, recorded } = await startSubscribed();
    const payloadProperties = { 'correlation-id': 'c-1' };

    client.stream.emit('data', {
      source: {},
      payload: { chunks: ['he', new Uint8Array([108, 108]), Buffer.from('o')], properties: payloadProperties },
    });

    expect(recorded.messages).toEqual([
      {
        body: Buffer.from('hello'),
        contentType: 'application/octet-stream',
        topic: null,
        messageId: null,
        headers: { source: {}, payloadProperties },
      },
    ]);
  });

  it.each([
    { label: 'typed payload whose data is null', payload: { type: 'text/plain', data: null }, contentType: 'text/plain' },
    { label: 'payload object without chunks or data', payload: {}, contentType: 'application/octet-stream' },
    { label: 'payload that is not an object', payload: 'unexpected', contentType: 'application/octet-stream' },
  ])('returns an empty body for a $label', async ({ payload, contentType }): Promise<void> => {
    const { client, recorded } = await startSubscribed();

    client.stream.emit('data', { source: {}, payload });

    expect(recorded.messages).toHaveLength(1);
    expect(recorded.messages[0]?.body).toEqual(Buffer.alloc(0));
    expect(recorded.messages[0]?.contentType).toBe(contentType);
  });

  it('reports a failing message handler and still acknowledges the message with autoAck', async (): Promise<void> => {
    const { client, recorded } = await startSubscribed({ autoAck: true }, () => {
      throw new Error('handler exploded');
    });
    const done = vi.fn();

    client.stream.emit('data', { source: {}, payload: Buffer.from('x'), done });

    expect(recorded.errors).toEqual(['message handling failed: handler exploded']);
    expect(done).toHaveBeenCalledTimes(1);
  });

  it('leaves messages unacknowledged when autoAck is not enabled', async (): Promise<void> => {
    const { client, recorded } = await startSubscribed();
    const done = vi.fn();

    client.stream.emit('data', { source: {}, payload: Buffer.from('x'), done });

    expect(recorded.messages).toHaveLength(1);
    expect(done).not.toHaveBeenCalled();
  });
});
