import { describe, expect, it } from '@jest/globals';

import { ALLOWED_ALIASES, expectedHost, preflight } from '../../integration/sn/flow/authoring/guard';
import { CreatedRegistry, MARKER_PATTERN, runAll, runMarker } from '../../integration/sn/flow/authoring/markers';

const ID = (n: number): string => n.toString(16).padStart(32, '0');

describe('flow authoring live suite guard (NSE-144)', () => {
    it('skips without the opt-in flag', () => {
        expect(preflight({}, 'dev528548')).toEqual({ run: false, reason: 'FLOW_AUTHORING_LIVE is not 1' });
    });

    it('skips an alias outside the allow-list even when opted in', () => {
        const decision = preflight({ FLOW_AUTHORING_LIVE: '1' }, 'strongtie');
        expect(decision.run).toBe(false);
        expect(decision.reason).toContain('not in the allow-list');
    });

    it('runs only for an allow-listed alias with the flag', () => {
        for (const alias of ALLOWED_ALIASES) expect(preflight({ FLOW_AUTHORING_LIVE: '1' }, alias).run).toBe(true);
        expect(preflight({ FLOW_AUTHORING_LIVE: 'true' }, ALLOWED_ALIASES[0]).run).toBe(false);
    });

    it('derives the host an alias must resolve to', () => {
        expect(expectedHost('dev528548')).toBe('https://dev528548.service-now.com');
    });
});

describe('flow authoring live suite markers', () => {
    it('makes a marker in the documented format', () => {
        const marker = runMarker(new Date('2026-12-21T04:12:30Z'));
        expect(marker).toMatch(MARKER_PATTERN);
        expect(marker.startsWith('nexit-flow-20261221041230-')).toBe(true);
    });

    it('refuses a record without a sys_id and ignores a duplicate', () => {
        const registry = new CreatedRegistry();
        expect(() => registry.add('incident', '', 'incident')).toThrow('no valid sys_id');
        registry.add('incident', ID(1), 'a');
        registry.add('incident', ID(1), 'a again');
        expect(registry.records).toHaveLength(1);
    });

    it('orders deletion: contexts and records before flows, flows before snapshots', () => {
        const registry = new CreatedRegistry();
        registry.add('sys_hub_flow', ID(1), 'flow');
        registry.add('sys_hub_flow_snapshot', ID(2), 'snapshot');
        registry.add('incident', ID(3), 'incident');
        registry.add('sys_flow_context', ID(4), 'context');
        registry.add('u_other', ID(5), 'other');
        expect(registry.inDeleteOrder().map(record => record.table))
            .toEqual(['sys_flow_context', 'incident', 'sys_hub_flow', 'sys_hub_flow_snapshot', 'u_other']);
    });

    it('deletes the newest record of a table first, so a caller goes before the subflow it calls', () => {
        const registry = new CreatedRegistry();
        registry.add('sys_hub_flow', ID(1), 'subflow');
        registry.add('sys_hub_flow', ID(2), 'caller');
        expect(registry.inDeleteOrder().map(record => record.label)).toEqual(['caller', 'subflow']);
    });

    it('cleanup continues after one failure and rethrows the first error', async () => {
        const ran: number[] = [];
        await expect(runAll([
            async () => { ran.push(1); throw new Error('first'); },
            async () => { ran.push(2); },
            async () => { ran.push(3); throw new Error('second'); },
        ])).rejects.toThrow('first (and 1 more cleanup failure(s))');
        expect(ran).toEqual([1, 2, 3]);
    });
});
