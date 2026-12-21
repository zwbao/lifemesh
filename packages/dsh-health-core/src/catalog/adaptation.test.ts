import { describe, expect, it } from 'vitest';
import { ADAPT, parseAdaptation, taskText, type AdaptationCase } from './adaptation.ts';

describe('public, data-only table mapping', () => {
  const common = { time:'timestamp', column:'counts', unitColumn:'uom', methodColumn:'procedure' };
  const variants = [
    { target:'wearable', extra:{deviceColumn:'instrument'} },
    { target:'lab', extra:{specimenColumn:'matrix',qualityColumn:'flag'} },
    { target:'feature', extra:{} },
  ] as const;
  for (const { target, extra } of variants) {
    const mapping = {...common,...extra};
    const problem: AdaptationCase = {format:ADAPT,kind:'table.problem',target,fields:Object.values(mapping).reverse(),
      device:'deviceColumn' in mapping, specimen:'specimenColumn' in mapping, quality:'qualityColumn' in mapping};
    const answer = (m:unknown) => JSON.stringify({format:ADAPT,kind:'table.bind',mapping:m});
    it('keeps the complete template and validation aligned for '+target, () => {
      const template = taskText(problem).split('\n').map(line=>{
        try { return JSON.parse(line); } catch { return null; }
      }).find(json=>json?.kind==='table.bind');
      expect(Object.keys(template.mapping).sort()).toEqual(Object.keys(mapping).sort());
      expect(parseAdaptation(problem,answer(mapping))).toMatchObject({mapping});
      for (const role of Object.keys(mapping)) {
        const partial = Object.fromEntries(Object.entries(mapping).filter(([key])=>key!==role));
        expect(()=>parseAdaptation(problem,answer(partial))).toThrow();
      }
      expect(()=>parseAdaptation(problem,answer({...mapping,methodColumn:mapping.column}))).toThrow();
      expect(()=>parseAdaptation(problem,answer({...mapping,methodColumn:'extra'}))).toThrow();
      expect(()=>parseAdaptation(problem,answer(template.mapping))).toThrow();
      expect(parseAdaptation(problem, JSON.stringify({format:ADAPT,kind:'insufficient'})).kind).toBe('insufficient');
    });
  }
});
