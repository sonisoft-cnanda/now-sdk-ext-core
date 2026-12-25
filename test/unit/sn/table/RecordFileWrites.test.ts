/**
 * RecordFile when the disk itself refuses, and how much of an existing file it reads. node:fs is replaced by a copy
 * whose reads and writes are watched, which has to happen before the module is loaded.
 */
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import * as os from 'node:os';
import * as path from 'node:path';

const actual = jest.requireActual<typeof import('node:fs')>('node:fs');
/** Bytes the disk still takes; undefined for no limit. */
let room: number | undefined;
let bytesRead = 0;
jest.unstable_mockModule('node:fs', () => ({
    ...actual,
    readFileSync: () => { throw new Error('The whole file was read.'); },
    readSync: (fd: number, buffer: Buffer, offset: number, length: number, position: number) => {
        bytesRead += length;
        return actual.readSync(fd, buffer, offset, length, position);
    },
    writeSync: (fd: number, data: Buffer, offset: number, length: number) => {
        if (room === 0) throw Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' });
        const written = actual.writeSync(fd, data, offset, Math.min(length, room ?? length));
        if (room !== undefined) room -= written;
        return written;
    }
}));
const { RecordFile, recordFileFormat } = await import('../../../../src/sn/table/RecordPages');

let dir: string;
beforeEach(() => {
    room = undefined;
    bytesRead = 0;
    dir = actual.mkdtempSync(path.join(os.tmpdir(), 'core-record-file-'));
});
afterEach(() => actual.rmSync(dir, { force: true, recursive: true }));

describe('RecordFile and the disk', () => {
    it('takes back a page that was written in part, so that the count is what the file holds', () => {
        const file = path.join(dir, 'full.json');
        const out = new RecordFile(file, 'json', false);
        out.write([{ a: 1 }]);
        room = 4;
        expect(() => out.write([{ a: 2 }, { a: 3 }])).toThrow('ENOSPC');
        room = undefined;
        out.abort();
        expect(out.count).toBe(1);
        expect(JSON.parse(actual.readFileSync(file, 'utf8'))).toEqual([{ a: 1 }]);
    });

    it('goes on after a write that took only part of the data', () => {
        const file = path.join(dir, 'short.jsonl');
        const out = new RecordFile(file, 'jsonl', false);
        room = 3;
        const write = jest.fn(() => out.write([{ a: 1 }]));
        expect(write).toThrow('ENOSPC');
        room = undefined;
        out.write([{ a: 2 }]);
        out.close();
        expect(actual.readFileSync(file, 'utf8')).toBe('{"a":2}\n');
    });

    it('writes the header with the next page when the first write failed', () => {
        const file = path.join(dir, 'short.csv');
        const out = new RecordFile(file, 'csv', false);
        room = 3;
        expect(() => out.write([{ a: '1' }])).toThrow('ENOSPC');
        room = undefined;
        out.write([{ a: '2' }]);
        out.close();
        expect(actual.readFileSync(file, 'utf8')).toBe('a\n2\n');
    });

    it('writes what a reference shows: its value, or its display value when only that came', () => {
        const file = path.join(dir, 'display.csv');
        const out = new RecordFile(file, 'csv', false);
        out.write([{ caller_id: { display_value: 'Abel Tuter', link: 'https://x' }, group: { value: 'abc', link: 'https://x' }, none: null }]);
        out.close();
        expect(actual.readFileSync(file, 'utf8')).toBe('caller_id,group,none\nAbel Tuter,abc,\n');
    });

    it('creates a file that only this user can read, and does not add to a JSON array', () => {
        const file = path.join(dir, 'own.json');
        const out = new RecordFile(file, 'json', false);
        out.write([{ a: 1 }]);
        out.close();
        expect(actual.statSync(file).mode & 0o077).toBe(0);
        expect(() => new RecordFile(file, 'json', true).write([{ a: 2 }])).toThrow('A JSON array cannot be added to');
        expect(JSON.parse(actual.readFileSync(file, 'utf8'))).toEqual([{ a: 1 }]);
    });

    it('closes the file also when its end cannot be written', () => {
        const before = actual.readdirSync('/proc/self/fd').length;
        const out = new RecordFile(path.join(dir, 'end.json'), 'json', false);
        out.write([{ a: 1 }]);
        room = 0;
        expect(() => out.close()).toThrow('ENOSPC');
        expect(actual.readdirSync('/proc/self/fd').length).toBe(before);
    });

    it('reads no more of an existing CSV than its header would take', () => {
        const file = path.join(dir, 'large.csv');
        actual.writeFileSync(file, `number\n${'INC0\n'.repeat(100000)}`);
        const out = new RecordFile(file, 'csv', true);
        out.write([{ number: 'INC1' }]);
        out.close();
        expect(bytesRead).toBeLessThan(20);
    });
});

describe('recordFileFormat', () => {
    it('refuses a format it cannot write', () => {
        expect(recordFileFormat('a.csv')).toBe('csv');
        expect(recordFileFormat('a.txt', 'json')).toBe('json');
        expect(() => recordFileFormat('a.xml', 'xml')).toThrow('"xml" is not a file format. Use one of: jsonl, json, csv.');
    });
});
