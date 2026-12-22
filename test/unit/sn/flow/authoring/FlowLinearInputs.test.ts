import { describe, expect, it } from '@jest/globals';

import { exactMatchQueryProblem } from '../../../../../src/sn/flow/authoring/FlowAuthoringModels';
import { findPills, replacePills } from '../../../../../src/sn/flow/authoring/FlowDataPills';
import { stageValueFromLabel } from '../../../../../src/sn/flow/authoring/FlowStages';
import { parseSimpleCondition } from '../../../../../src/sn/flow/authoring/FlowTriggers';

/*
 * Inputs shaped to make a backtracking regular expression slow (code scanning: polynomial regular
 * expression on uncontrolled data). Each must finish quickly and give the same answer as before.
 */
const quick = (run: () => unknown): number => {
    const started = Date.now();
    run();
    return Date.now() - started;
};

describe('flow authoring parsers stay linear on crafted input', () => {
    it('a simple condition with a long run of "IN." is refused quickly', () => {
        const condition = 'A=' + 'IN.'.repeat(50_000) + ',';
        expect(quick(() => expect(() => parseSimpleCondition(condition)).toThrow(/unsupported encoded-query condition subset/))).toBeLessThan(1000);
    });

    it('simple conditions still split on the shortest field followed by an operator', () => {
        expect(parseSimpleCondition('short_descriptionSTARTSWITHINC')).toEqual({ field: 'short_description', operator: 'STARTSWITH', term: 'INC' });
        expect(parseSimpleCondition('stateNOT LIKE3')).toEqual({ field: 'state', operator: 'NOT LIKE', term: '3' });
        expect(parseSimpleCondition('priority!=1')).toEqual({ field: 'priority', operator: '!=', term: '1' });
        expect(parseSimpleCondition('assigned_toISEMPTY')).toEqual({ field: 'assigned_to', operator: 'ISEMPTY', term: '' });
        expect(parseSimpleCondition('categoryINa,b'.replace(',', ''))).toEqual({ field: 'category', operator: 'IN', term: 'ab' });
        expect(() => parseSimpleCondition('priority=1^state=2')).toThrow();
    });

    it('pills are found quickly in a long run of "{{"', () => {
        const value = '{{' + '{{|'.repeat(50_000);
        expect(quick(() => expect(findPills(value)).toEqual([]))).toBeLessThan(1000);
        expect(replacePills('a {{step_1.record}} b', pill => `<${pill}>`)).toBe('a <step_1.record> b');
    });

    it('a stage label made of underscores becomes an empty value quickly', () => {
        expect(quick(() => expect(stageValueFromLabel('_'.repeat(100_000) + 'x')).toBe('x'))).toBeLessThan(1000);
        expect(stageValueFromLabel('  Triage & Review!  ')).toBe('triage_review');
    });

    it('an exact-match value may not carry a javascript: expression', () => {
        for (const value of ['javascript:gs.getUserID()', 'My javascript:x', 'JAVASCRIPT :x']) expect(exactMatchQueryProblem(value)).toBe('it contains a javascript: expression');
        expect(exactMatchQueryProblem('Approve the request (JavaScript notes)')).toBeUndefined();
        expect(exactMatchQueryProblem('Log')).toBeUndefined();
    });
});
