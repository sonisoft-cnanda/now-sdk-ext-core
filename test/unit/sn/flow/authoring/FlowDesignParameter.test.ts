/**
 * Unit tests for the FlowDesignParameter helper shared by action steps (NSE-116) and triggers
 * (NSE-117), and for the parameter narrowing it gives `verifyStepReadback`.
 */

import { describe, it, expect } from '@jest/globals';
import {
    FLOW_DESIGN_PARAMETER_FIELDS,
    attributesToString,
    flowDesignParameter
} from '../../../../../src/sn/flow/authoring/FlowDesignParameter';
import { verifyStepReadback } from '../../../../../src/sn/flow/authoring/FlowReadback';
import { FlowDefinitionReadResult } from '../../../../../src/sn/flow/authoring/FlowAuthoringModels';

describe('FlowDesignParameter', () => {
    it('allow_list_matches_recorded_list', () => {
        expect(FLOW_DESIGN_PARAMETER_FIELDS).toHaveLength(36);
        expect(FLOW_DESIGN_PARAMETER_FIELDS[0]).toBe('id');
        expect(FLOW_DESIGN_PARAMETER_FIELDS).toContain('attributes');
        expect(FLOW_DESIGN_PARAMETER_FIELDS).not.toContain('default');
        expect(FLOW_DESIGN_PARAMETER_FIELDS).not.toContain('scriptActive');
        expect(Object.isFrozen(FLOW_DESIGN_PARAMETER_FIELDS)).toBe(true);
    });

    describe('attributesToString', () => {
        it('converts_map_to_comma_joined_pairs', () => {
            expect(attributesToString({ a: '1', b: 2, c: true })).toBe('a=1,b=2,c=true');
        });

        it('passes_strings_and_blanks', () => {
            expect(attributesToString('a=1,b=2')).toBe('a=1,b=2');
            expect(attributesToString(undefined)).toBe('');
            expect(attributesToString(null)).toBe('');
            expect(attributesToString({})).toBe('');
        });

        it('refuses_arrays_and_scalars', () => {
            expect(() => attributesToString(['a'])).toThrow(/string or a flat object/);
            expect(() => attributesToString(5)).toThrow(/string or a flat object/);
        });
    });

    describe('flowDesignParameter', () => {
        it('keeps_allowed_keys_in_list_order_and_stringifies_attributes', () => {
            const parameter = flowDesignParameter({
                name: 'n', attributes: { x: 'y' }, id: 'i', help: 'dropped', default: 'dropped', dynamic: null, label: undefined
            });
            expect(Object.keys(parameter)).toEqual(['id', 'name', 'attributes', 'dynamic']);
            expect(parameter).toEqual({ id: 'i', name: 'n', attributes: 'x=y', dynamic: null });
        });

        it('appends_empty_attributes_when_absent', () => {
            expect(flowDesignParameter({ id: 'i' })).toEqual({ id: 'i', attributes: '' });
            expect(Object.keys(flowDesignParameter({ type: 't', id: 'i' }))).toEqual(['id', 'type', 'attributes']);
            expect(flowDesignParameter(undefined)).toEqual({ attributes: '' });
        });
    });

    describe('verifyStepReadback parameter narrowing', () => {
        const UI = '4285e9f2-538b-4bf2-8f0a-f1e411ec691a';

        function definition(savedParameter: Record<string, unknown>): FlowDefinitionReadResult {
            return {
                success: true,
                actionInstances: [{
                    id: '0b6bbfd593d51b10aacd7bfdfaba108f',
                    uiUniqueIdentifier: UI,
                    order: '1',
                    inputs: [{ name: 'log_level', value: 'info', parameter: savedParameter }]
                }]
            };
        }

        const requested = [{
            uiUniqueIdentifier: UI,
            order: '1',
            inputs: [{
                name: 'log_level',
                value: { schemaless: false, schemalessValue: '', value: 'info' },
                parameter: { id: 'p', label: 'Level', attributes: 'b=2,a=1', notSendable: 'ignored' }
            }]
        }];

        it('compares_only_sendable_parameter_keys', () => {
            expect(verifyStepReadback(definition({ id: 'p', label: 'Level', attributes: { a: '1', b: '2' }, extra: 'x' }), requested, 'action')).toEqual([]);
        });

        it('still_reports_a_changed_sendable_key', () => {
            const problems = verifyStepReadback(definition({ id: 'p', label: 'Other', attributes: { a: '1', b: '2' } }), requested, 'action');
            expect(problems).toEqual([`action ${UI}: input log_level metadata differs from the request.`]);
        });
    });
});
