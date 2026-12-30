import { describe, expect, it, vi } from 'vitest';
import {
  audit,
  inventory,
  issueBody,
  newestAllowed,
  probe,
  publish,
  versions,
} from '../compatibility.mjs';

it('sorts stable releases numerically, excluding yanked Python releases and the upper bound', () => {
  const available = versions({
    releases: {
      '0.18.2': [{}],
      '0.19.10': [{}],
      '0.20.0': [{}],
      '0.19.11': [{ yanked: true }],
      '0.19.12rc1': [{}],
    },
  });
  expect(available).toEqual(['0.18.2', '0.19.10', '0.20.0']);
  expect(newestAllowed(available, '0.17.11', '0.20')).toBe('0.19.10');
  expect(newestAllowed(available, '0.20.1', '1')).toBeUndefined();
  expect(versions({ versions: { '1.2.4': {}, '1.2.5-beta': {}, '1.2.30': {} } })).toEqual([
    '1.2.4',
    '1.2.30',
  ]);
});

it('collects each external major, including floors outside the SDK peer list', () => {
  const rows = inventory();
  for (const [name, version] of [
    ['vitest', '4.1.12'],
    ['vitest', '5.0.3'],
    ['jest', '29.0.0'],
    ['ai', '6.0.214'],
    ['openai', '4.87.0'],
    ['@anthropic-ai/sdk', '0.91.1'],
    ['pytest', '9.0.3'],
    ['ruamel.yaml', '0.17.11'],
    ['httpx2', '2.12.0'],
    ['@opentelemetry/sdk-trace-base', '2.8.0'],
    ['opentelemetry-api', '1.45.2'],
  ])
    expect(rows).toContainEqual(expect.objectContaining({ name, version }));
  expect(rows.some((item) => item.name.includes('evalmany'))).toBe(false);
});

const row = { name: 'demo', version: '1.0.0', ecosystem: 'npm' };
const advisory = { vulns: [{ id: 'GHSA-demo' }] };
describe('OSV', () => {
  it('checks actual releases after the floor and skips a second advisory', async () => {
    const query = vi
      .fn()
      .mockResolvedValueOnce({ results: [advisory] })
      .mockResolvedValueOnce({ results: [advisory, {}, {}] });
    expect(await audit(row, ['0.9.0', '1.0.0', '1.0.1', '1.0.3', '1.1.0'], query)).toContain(
      '1.0.3',
    );
    expect(query.mock.calls[1][0].map((q) => q.version)).toEqual(['1.0.1', '1.0.3', '1.1.0']);
  });
  it('does not mistake missing or malformed responses for clean', async () => {
    for (const results of [[], [null], [{ error: 'offline' }], [{ vulns: 'none' }]])
      await expect(audit(row, [], async () => ({ results }))).rejects.toThrow();
    expect(await audit(row, [], async () => ({ results: [{}] }))).toBeUndefined();
  });
});

it('retries infrastructure once but preserves compatibility failures', async () => {
  const transient = vi.fn().mockRejectedValueOnce(Error('network')).mockResolvedValue(undefined);
  expect(await probe('npm', transient)).toBeUndefined();
  const download = vi
    .fn()
    .mockRejectedValueOnce(Object.assign(Error('network'), { status: 1, stderr: 'ECONNRESET' }))
    .mockResolvedValue(undefined);
  expect(await probe('consumer', download, true)).toBeUndefined();
  expect(
    await probe('OSV', async () => {
      throw Error('network');
    }),
  ).toEqual(['could not check', 'OSV']);
  const fail = vi.fn().mockRejectedValue(Object.assign(Error('assertion'), { status: 1 }));
  expect(await probe('pytest', fail, true)).toEqual(['incompatible', 'pytest']);
  expect(fail).toHaveBeenCalledTimes(1);
});

it('limits untrusted issue text and rejects invalid reports', () => {
  const body = issueBody([['advisory', '@all\n[x](url)<tag>`' + 'x'.repeat(1000)]]);
  expect(body).not.toMatch(/@all|\[x\]|<tag>|`/);
  expect(body.length).toBeLessThan(500);
  for (const invalid of [
    null,
    {},
    [['unknown', 'x']],
    [['advisory', {}]],
    Array(101).fill(['advisory', 'x']),
  ])
    expect(() => issueBody(invalid)).toThrow();
});

it('updates only the bot issue, closes it on recovery and does nothing on a clean first run', async () => {
  const call = vi.fn().mockReturnValue([]);
  await publish([], call);
  expect(call).toHaveBeenCalledTimes(1);
  const report = [['could not check', 'OSV']];
  const marker = issueBody(report).split('\n')[0];
  const spoof = { body: marker, number: 7, user: { login: 'other' } };
  call.mockReturnValue([spoof]);
  await publish(report, call);
  expect(call).toHaveBeenLastCalledWith(
    'POST',
    '',
    expect.objectContaining({ body: issueBody(report) }),
  );
  call.mockReturnValue([spoof, { ...spoof, number: 8, user: { login: 'github-actions[bot]' } }]);
  await publish(report, call);
  expect(call).toHaveBeenLastCalledWith('PATCH', '/8', { body: issueBody(report) });
  await publish([], call);
  expect(call).toHaveBeenCalledWith('POST', '/8/comments', expect.anything());
  expect(call).toHaveBeenLastCalledWith('PATCH', '/8', { state: 'closed' });
});
