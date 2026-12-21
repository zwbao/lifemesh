import {expect,it} from 'vitest';
import {toolRange} from './trends.ts';

it('translates inclusive calendar and instant limits to half-open vault ranges',()=>{
  expect(toolRange('2024-02-29','2024-02-29')).toEqual({dateFrom:'2024-02-29',dateTo:'2024-03-01'});
  expect(toolRange('2026-03-08','2026-03-08',true)).toEqual({dateFrom:new Date(2026,2,8).toISOString(),dateTo:new Date(2026,2,9).toISOString()});
  expect(toolRange(undefined,'2026-07-01T00:01:00.000+08:00').dateTo).toBe('2026-06-30T16:01:00.001Z');
  expect(()=>toolRange('2026-02-29')).toThrow();
  expect(()=>toolRange('2026-02-01','2026-01-31')).toThrow();
});
