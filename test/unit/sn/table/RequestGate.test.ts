import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { IHttpResponse } from '../../../../src/comm/http/IHttpResponse';
import { TableAPIRequest } from '../../../../src/comm/http/TableAPIRequest';
import { ServiceNowInstance } from '../../../../src/sn/ServiceNowInstance';
import { gatedRead, REQUEST_GATE } from '../../../../src/sn/table/internal/RequestGate';
import { TableReader } from '../../../../src/sn/table/internal/TableReader';

const settings = { ...REQUEST_GATE, retryDelays: [...REQUEST_GATE.retryDelays] };
const ok = { status: 200, bodyObject: { result: [{ sys_id: 'a' }] } } as unknown as IHttpResponse<{ result: unknown }>;
const putOff = { status: 202, bodyObject: {} } as unknown as IHttpResponse<{ result: unknown }>;
const tick = (): Promise<void> => new Promise(resolve => setImmediate(resolve));

beforeEach(() => {
    jest.restoreAllMocks();
    REQUEST_GATE.limit = 4;
    REQUEST_GATE.retryDelays = [0, 0, 0];
});
afterEach(() => Object.assign(REQUEST_GATE, settings));

describe('the request gate', () => {
    it('ships with a limit of four and three retries', () => {
        expect(settings.limit).toBe(4);
        expect(settings.retryDelays).toHaveLength(3);
    });

    it('lets four reads of an instance run at once and holds the rest until one finishes', async () => {
        const instance = {};
        const release: Array<() => void> = [];
        let running = 0;
        let most = 0;
        const read = (): Promise<IHttpResponse<{ result: unknown }>> => new Promise(resolve => {
            running++;
            most = Math.max(most, running);
            release.push(() => { running--; resolve(ok); });
        });
        const all = Promise.all(Array.from({ length: 10 }, () => gatedRead(instance, read)));
        await tick();
        expect(release).toHaveLength(4);
        while (release.length) {
            release.shift()!();
            await tick();
        }
        expect(await all).toHaveLength(10);
        expect(most).toBe(4);
    });

    it('does not go over the limit when a call arrives as a place is handed on', async () => {
        REQUEST_GATE.limit = 1;
        const instance = {};
        let running = 0;
        let most = 0;
        const read = (after?: () => void) => gatedRead(instance as ServiceNowInstance, async () => {
            most = Math.max(most, ++running);
            await tick();
            running--;
            after?.();
            return ok;
        });
        let late: Promise<unknown> | undefined;
        // Started in the microtasks around the first one's end, before the waiter runs.
        const first = read(() => { late = Promise.resolve().then(() => undefined).then(() => read()); });
        const second = read();
        await Promise.all([first, second]);
        await late;
        expect(most).toBe(1);
    });

    it('keeps a gate per instance: a busy instance does not hold up another', async () => {
        const busy = {};
        const never = (): Promise<IHttpResponse<{ result: unknown }>> => new Promise(() => undefined);
        for (let index = 0; index < 4; index++) void gatedRead(busy, never);
        await expect(gatedRead({}, () => Promise.resolve(ok))).resolves.toBe(ok);
    });

    it('frees its place when a read throws', async () => {
        const instance = {};
        REQUEST_GATE.limit = 1;
        await expect(gatedRead(instance, () => Promise.reject(new Error('socket hang up')))).rejects.toThrow('socket hang up');
        await expect(gatedRead(instance, () => Promise.resolve(ok))).resolves.toBe(ok);
    });

    it('asks again when the instance puts a read off with 202, and returns the answer when it comes', async () => {
        const read = jest.fn<() => Promise<IHttpResponse<{ result: unknown }>>>().mockResolvedValueOnce(putOff).mockResolvedValueOnce(putOff).mockResolvedValue(ok);
        await expect(gatedRead({}, read)).resolves.toBe(ok);
        expect(read).toHaveBeenCalledTimes(3);
    });

    it('gives up after the retries and returns the 202 for the caller to report', async () => {
        const read = jest.fn<() => Promise<IHttpResponse<{ result: unknown }>>>().mockResolvedValue(putOff);
        await expect(gatedRead({}, read)).resolves.toBe(putOff);
        expect(read).toHaveBeenCalledTimes(4);
    });

    it('does not retry any other status', async () => {
        const denied = { status: 403, bodyObject: {} } as unknown as IHttpResponse<{ result: unknown }>;
        const read = jest.fn<() => Promise<IHttpResponse<{ result: unknown }>>>().mockResolvedValue(denied);
        await gatedRead({}, read);
        expect(read).toHaveBeenCalledTimes(1);
    });
});

describe('TableReader behind the gate', () => {
    it('reads through a 202 as if it had not happened', async () => {
        const get = jest.spyOn(TableAPIRequest.prototype, 'get').mockResolvedValueOnce(putOff as never).mockResolvedValue(ok as never);
        const rows = await new TableReader({} as ServiceNowInstance).read('sys_script', 'active=true', ['sys_id'], 10);
        expect(rows).toEqual([{ sys_id: 'a' }]);
        expect(get).toHaveBeenCalledTimes(2);
    });

    it('says the instance put the read off, and to ask again, when it never completes', async () => {
        jest.spyOn(TableAPIRequest.prototype, 'get').mockResolvedValue(putOff as never);
        await expect(new TableReader({} as ServiceNowInstance).read('sys_script', '', ['sys_id'], 1)).rejects.toMatchObject({
            warning: { code: 'request_failed', sourceTable: 'sys_script', message: expect.stringMatching(/put off by the instance \(HTTP 202\).*ask again/) }
        });
    });
});
