import { describe, expect, it } from '@jest/globals';
import { UpdateSetXmlError, inspectUpdateSetXml } from '../../../../src/sn/updateset/UpdateSetXml';
import { updateSetXml, updateXml } from '../../../test_utils/update_set_xml';

const hex = (digit: string): string => digit.repeat(32);
const set = { sysId: hex('a'), remoteSysId: hex('b'), name: 'My set' };
const update = (digit: string, extra: object = {}) => ({ sysId: hex(digit), name: `sys_script_${hex(digit)}`, table: 'sys_script', recordSysId: hex(digit), body: '<name>x</name>', ...extra });

describe('inspectUpdateSetXml', () => {
    it('says what a set holds', () => {
        expect(inspectUpdateSetXml(updateSetXml(set, [update('1'), update('2', { action: 'DELETE' }), update('3')]))).toEqual({
            name: 'My set', sysId: hex('a'), remoteSysId: hex('b'), application: 'Global',
            members: expect.arrayContaining([{ sysId: hex('2'), name: `sys_script_${hex('2')}`, targetName: `sys_script_${hex('2')}`, action: 'DELETE', table: 'sys_script' }]),
            summary: [{ table: 'sys_script', action: 'INSERT_OR_UPDATE', count: 2 }, { table: 'sys_script', action: 'DELETE', count: 1 }]
        });
    });
    it.each<[string, string, RegExp]>([
        ['empty', ' ', /empty/], ['a document type', `<!DOCTYPE x>${updateSetXml(set, [update('1')])}`, /document type/], ['broken XML', '<unload><a></unload>', /well-formed/], ['another export', '<xml/>', /not an XML export/],
        ['another record', updateSetXml(set, [update('1')], '<sys_user action="INSERT_OR_UPDATE"/>'), /more than an update set: sys_user/],
        ['a record to delete', updateSetXml(set, [update('1')]).replace('<sys_update_xml action="INSERT_OR_UPDATE">', '<sys_update_xml action="DELETE">'), /action DELETE/],
        ['no set', '<unload/>', /no update set/], ['a previewed set', updateSetXml({ ...set, state: 'previewed' }, [update('1')]), /not in state loaded \(previewed\)/],
        ['no updates', updateSetXml(set, []), /no updates/], ['the same update twice', updateSetXml(set, [update('1'), update('1')]), /sys_id of its own/],
        ['an update of another set', updateSetXml(set, [update('1', { remoteSet: hex('f') })]), /another update set/], ['no usable id', updateSetXml({ ...set, sysId: 'x' }, []), /name or sys_id/],
        ['a nested value', updateSetXml(set, [update('1')]).replace('<comments/>', '<comments><b/></comments>'), /not one plain value/],
        ['an unreadable payload', updateSetXml(set, [update('1', { body: '<name>' })]), /cannot be read/], ['another action', updateSetXml(set, [update('1', { action: 'UPDATE' })]), /name or action/]
    ])('refuses %s', (_name, xml, message) => {
        expect(() => inspectUpdateSetXml(xml)).toThrow(message);
        expect(() => inspectUpdateSetXml(xml)).toThrow(UpdateSetXmlError);
    });
    it('names a batch as such', () => {
        const xml = updateSetXml(set, [update('1')]), second = /<sys_remote_update_set .*<\/sys_remote_update_set>/.exec(xml)![0];
        const error = (() => { try { inspectUpdateSetXml(updateSetXml(set, [update('1')], second)); } catch (e) { return e; } })() as UpdateSetXmlError;
        expect(error.batch).toBe(true);
        expect(updateXml(update('1'), 'x')).toContain('x');
    });
});
