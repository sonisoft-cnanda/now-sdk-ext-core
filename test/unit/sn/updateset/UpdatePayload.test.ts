import { describe, expect, it } from '@jest/globals';
import { diffPayloads, lineDiff, parseUpdatePayload } from '../../../../src/sn/updateset/UpdatePayload';

const wrap = (body: string): string => `<?xml version="1.0" encoding="UTF-8"?><record_update table="sys_script">${body}</record_update>`;
const record = (fields: string, action = 'INSERT_OR_UPDATE'): string => `<sys_script action="${action}">${fields}<sys_id>1</sys_id></sys_script>`;
const diff = (a: string, b: string) => diffPayloads(parseUpdatePayload(wrap(a)), parseUpdatePayload(wrap(b)));

describe('parseUpdatePayload', () => {
    it('reads values, entities, CDATA, empty fields and references', () => {
        const [row] = parseUpdatePayload(wrap(record('<active>true</active><script><![CDATA[if (a < b && c) { x(); }]]></script><name>a &lt;b&gt; &amp;amp; &#10;c</name><empty/><scope display_value="Global">global</scope>')));
        expect(row).toEqual({ table: 'sys_script', action: 'INSERT_OR_UPDATE', sysId: '1', fields: { active: 'true', script: 'if (a < b && c) { x(); }', name: 'a <b> &amp; \nc', empty: '', scope: 'global', sys_id: '1' } });
    });
    it('finds every record of a layout, also inside an element that is not one', () => {
        const rows = parseUpdatePayload('<record_update><sys_ui_list table="x"><sys_ui_list_element action="delete_multiple" query="a=b"/><sys_ui_list_element action="INSERT_OR_UPDATE"><element>name</element><sys_id>2</sys_id></sys_ui_list_element></sys_ui_list></record_update>');
        expect(rows.map(({ table, action, sysId }) => [table, action, sysId])).toEqual([['sys_ui_list_element', 'delete_multiple', ''], ['sys_ui_list_element', 'INSERT_OR_UPDATE', '2']]);
    });
    it.each([['', /empty/], ['<!DOCTYPE x [<!ENTITY a "b">]><x action="a"/>', /document type/], ['<a action="x"><b></a>', /well-formed/], ['<a><b>1</b></a>', /no record/]])('refuses %j', (xml, message) => {
        expect(() => parseUpdatePayload(xml)).toThrow(message);
    });
});

describe('diffPayloads', () => {
    it('ignores bookkeeping and line endings, and tells changed fields from those only one side holds', () => {
        expect(diff(record('<sys_mod_count>1</sys_mod_count><a>x&#13;\ny</a>'), record('<sys_mod_count>2</sys_mod_count><a>x\ny</a>'))).toEqual([]);
        expect(diff(record('<a>1</a><b>1</b>'), record('<a>2</a><c>3</c>'))).toEqual([{ table: 'sys_script', sysId: '1', label: '1', status: 'changed', fields: [
            { field: 'a', status: 'changed', before: '1', after: '2' }, { field: 'b', status: 'removed', before: '1', after: null }, { field: 'c', status: 'added', before: null, after: '3' }] }]);
    });
    it('reports records that come and go with a label, and a changed action', () => {
        const other = '<sys_script action="INSERT_OR_UPDATE"><name>Second</name><sys_id>2</sys_id></sys_script>';
        expect(diff(record(''), record('') + other)).toEqual([{ table: 'sys_script', sysId: '2', label: 'Second', status: 'added', fields: [] }]);
        expect(diff(record('') + other, record(''))[0].status).toBe('removed');
        expect(diff(record(''), record('', 'DELETE'))[0].fields).toEqual([{ field: '(action)', status: 'changed', before: 'INSERT_OR_UPDATE', after: 'DELETE' }]);
    });
});

describe('lineDiff', () => {
    it.each([
        ['a\nb\nc', 'a\nc', ['-2 b']], ['a\nc', 'a\nb\nc', ['+2 b']], ['a\nb\nc\nd', 'a\nx\nc\ny\nd', ['-2 b', '+2 x', '+4 y']], ['a\r\nb', 'a\nb', []], ['', 'a', ['-1 ', '+1 a']], ['x\na\nb', 'a\nb\nx', ['-1 x', '+3 x']]
    ])('%j to %j', (before, after, expected) => expect(lineDiff(before, after).changes.map(({ op, line, text }) => `${op}${line} ${text}`)).toEqual(expected));
    it('gives up line matching for very different long texts, but still lists every line', () => {
        const text = (prefix: string): string => Array.from({ length: 2100 }, (_, index) => `${prefix}${index}`).join('\n');
        const result = lineDiff(`same\n${text('a')}`, `same\n${text('b')}`);
        expect(result.coarse).toBe(true);
        expect(result.changes).toHaveLength(4200);
        expect(result.changes[0]).toEqual({ op: '-', line: 2, text: 'a0' });
    });
});
