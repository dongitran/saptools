import { beforeEach, describe, expect, it, vi } from 'vitest';

import { getAppGuid, getEventMeshBindingsForApp } from '../../src/cfClient.js';

interface ExecFileOutput {
  readonly stdout: string;
  readonly stderr: string;
}

// Node's real execFile carries a util.promisify.custom implementation that resolves { stdout, stderr }.
const execFileAsync = vi.hoisted(() => vi.fn<(file: string, args: readonly string[]) => Promise<ExecFileOutput>>());

vi.mock('node:child_process', async () => {
  const { promisify } = await import('node:util');
  return { execFile: Object.assign(() => undefined, { [promisify.custom]: execFileAsync }) };
});

const oauth = { clientid: 'c', clientsecret: 's', tokenendpoint: 'https://auth.example.com/oauth/token' };

describe('cfClient with the promisified execFile result shape', () => {
  beforeEach(() => {
    execFileAsync.mockReset();
  });

  it('reads and trims the app GUID from stdout', async (): Promise<void> => {
    execFileAsync.mockResolvedValueOnce({ stdout: 'app-guid-123\n', stderr: '' });

    await expect(getAppGuid('orders-srv')).resolves.toBe('app-guid-123');
    expect(execFileAsync).toHaveBeenCalledWith('cf', ['app', 'orders-srv', '--guid']);
  });

  it('fetches the app env for the resolved GUID and extracts its Event Mesh bindings', async (): Promise<void> => {
    const env = {
      system_env_json: {
        VCAP_SERVICES: {
          'enterprise-messaging': [
            {
              name: 'orders-em',
              credentials: {
                namespace: 'sap/orders',
                management: [{ uri: 'https://management.example.com', oa2: oauth }],
                messaging: [
                  { protocol: ['httprest'], uri: 'https://messaging.example.com', oa2: oauth },
                  { protocol: ['amqp10ws'], uri: 'wss://amqp.example.com', oa2: oauth },
                ],
              },
            },
          ],
        },
      },
    };
    execFileAsync
      .mockResolvedValueOnce({ stdout: 'app-guid-123\n', stderr: '' })
      .mockResolvedValueOnce({ stdout: JSON.stringify(env), stderr: '' });

    const bindings = await getEventMeshBindingsForApp('orders-srv');

    expect(execFileAsync).toHaveBeenNthCalledWith(2, 'cf', ['curl', '/v3/apps/app-guid-123/env']);
    expect(bindings.map((binding) => [binding.name, binding.namespace, binding.amqp.uri])).toEqual([
      ['orders-em', 'sap/orders', 'wss://amqp.example.com'],
    ]);
  });
});
