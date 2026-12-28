import { afterEach, expect, it, vi } from 'vitest';
import { withPublishLock } from './publish-lock.mjs';

const aws = vi.hoisted(() => vi.fn());
vi.mock('node:child_process', () => ({ spawnSync: aws }));
const target = { bucket: 'test', endpoint: 'https://test.invalid' };
const response = { writeHead: vi.fn(), end: vi.fn() };
const idle = { status: 0, stdout: JSON.stringify({ ContentLength: 0, ETag: '"idle"' }) };
const conflict = { status: 1, stderr: 'PreconditionFailed' };

afterEach(() => {
  vi.restoreAllMocks();
  vi.resetAllMocks();
});

it.each([
  [{ status: 1, stderr: '404' }, '--if-none-match', '*'],
  [idle, '--if-match', '"idle"'],
] as const)(
  'rejects a dashboard writer that lost the race after HEAD %j',
  async (head, flag, value) => {
    aws.mockReturnValueOnce(head).mockReturnValueOnce(conflict);
    const write = vi.fn();
    await withPublishLock(target, response, write);
    expect(aws.mock.calls[1][1].slice(-2)).toEqual([flag, value]);
    expect(response.writeHead).toHaveBeenCalledWith(409, expect.anything());
    expect(write).not.toHaveBeenCalled();
    expect(aws).toHaveBeenCalledTimes(2);
  }
);

it('releases after a failed write without clearing a newer owner', async () => {
  const warning = vi.spyOn(console, 'error').mockImplementation(() => {});
  aws
    .mockReturnValueOnce(idle)
    .mockReturnValueOnce({ status: 0, stdout: JSON.stringify({ ETag: '"owner"' }) })
    .mockReturnValueOnce(conflict);
  await expect(
    withPublishLock(target, response, async () => {
      throw Error('upload failed');
    })
  ).rejects.toThrow('upload failed');
  expect(aws.mock.calls[2][1].slice(-2)).toEqual(['--if-match', '"owner"']);
  expect(aws).toHaveBeenCalledTimes(3);
  expect(warning).toHaveBeenCalledOnce();
});
