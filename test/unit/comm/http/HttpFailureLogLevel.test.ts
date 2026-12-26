import { afterEach, describe, expect, it, jest } from '@jest/globals';
import { RequestHandler } from '../../../../src/comm/http/RequestHandler';

/** A handler whose logger records the level of each call. */
function setup(respond: () => Promise<Response>) {
    const auth = { ensureSession: jest.fn(async () => undefined) };
    const handler = new RequestHandler(auth as never);
    handler.setSession({ instanceUrl: new URL('https://example.service-now.com'), userToken: 'token' });
    const logs: Array<{ level: string; message: unknown }> = [];
    (handler as unknown as { _logger: unknown })._logger = Object.fromEntries(['debug', 'info', 'warn', 'error']
        .map(level => [level, (message: unknown) => { logs.push({ level, message }); }]));
    jest.spyOn(globalThis, 'fetch').mockImplementation(respond);
    return { handler, logs };
}
const request = { path: '/api/now/table/incident/abc', query: null, headers: null, body: null, json: { assignment_group: 'x' } };
const REFUSAL = '{"error":{"message":"Operation Failed","detail":"Operation against file \'incident\' was aborted by Business Rule \'Abort changes on group\'"},"status":"failure"}';
afterEach(() => jest.restoreAllMocks());

describe('a status the instance answers with', () => {
    it('is thrown with its status and body, and logged at info: nothing at error', async () => {
        // Three lines used to go to stderr at error, each with the request and the response in it, ahead of the
        // error that is thrown anyway. Seen on a real instance when a business rule refused a write.
        const { handler, logs } = setup(async () => new Response(REFUSAL, { status: 403 }));
        await expect(handler.put({ ...request })).rejects.toThrow(`Error during request. Status: 403 Body: ${REFUSAL}`);
        expect(logs.filter(log => log.level === 'error')).toEqual([]);
        expect(logs.filter(log => log.level === 'info').map(log => log.message)).toEqual(
            expect.arrayContaining(['Error during request.', 'Response Details:', 'Error during PUT request.']));
    });

    it('a failure the instance did not answer is still logged at error', async () => {
        const { handler, logs } = setup(async () => { throw new TypeError('fetch failed'); });
        await expect(handler.put({ ...request })).rejects.toThrow('Could be a network issue or an invalid URL');
        expect(logs.filter(log => log.level === 'error').map(log => log.message)).toEqual(['Error during PUT request.']);
    });
});
