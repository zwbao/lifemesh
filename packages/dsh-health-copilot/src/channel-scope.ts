import type { ContentBlock, GenerateOptions, ToolSchema } from '@deepseek-ai/dsh-llm';
import type { WearableMetricType } from '@lifemesh/dsh-health-core/contracts';

/** Only compiled metric keys are exported. The marker is useful on both
 * versions of the host, without sending any more health observations. */
export function channelMarker(keys: WearableMetricType[]) {
  return '[D] channels=[' + [...new Set(keys)].join(',') + ']';
}

type Call = {turn:number;name:string};
type Schema = Record<string,unknown>;
const record=(value:unknown):value is Schema=>!!value && typeof value==='object' && !Array.isArray(value);

/** A compact inventory can only REMOVE choices already declared by this
 * specific tool. This is a single-turn model hint and never an access check.
 * No new reads, registry mutation, new credentials, or persistent cache. */
export function scopeHistoryChannels(options: GenerateOptions, calls: Map<string,Call>, turn:number, tools?:ToolSchema[]) {
  if(!tools?.some(t=>t.name==='health_explore_history'))return tools;
  let available:Set<string>|undefined;
  function collect(id:string,blocks:ContentBlock[]) {
    const call=calls.get(id);
    if(call?.turn!==turn || call.name!=='health_explore_history')return;
    for (const b of blocks) {
      if (b.type!=='text' || !b.text.startsWith('lifemesh.history.v1'))continue;
      const marker=/^\[D\] channels=\[([a-z0-9_,]{0,800})\]/m.exec(b.text);
      if(marker)available=new Set(marker[1]!.split(',').filter(Boolean));
    }
  }
  for (const m of options.messages) {
    if (String(m.role)==='tool' && m.source?.kind==='tool') collect(m.source.callId,m.content);
    for(const b of m.content)if(b.type==='tool-result' && !b.isError)collect(b.toolCallId,b.content);
  }
  const keys=available;
  if(!keys)return tools;
  const narrow=(property:unknown,anchor=false)=>{
    if(!record(property) || !Array.isArray(property.enum))return property;
    const values=property.enum.filter(v=>keys.has(v)||(anchor && v==='sleep_main_min'));
    return values.length?{...property,enum:values}:undefined;
  };
  return tools.map(t=>{
    if(t.name!=='health_explore_history' || !record(t.parameters.properties))return t;
    const fields={...t.parameters.properties};
    if(!keys.size) {
      for (const key of ['metrics','pair_by','lag_days','after_sleep','adjust_time','adjust_for','split_day','local_rows'])delete fields[key];
    } else {
      for (const key of ['pair_by','adjust_for']) {
        const next=narrow(fields[key],key==='pair_by');
        if(next)fields[key]=next;
        else delete fields[key];
      }
      if(record(fields.metrics)) {
        const items=narrow(fields.metrics.items);
        if(items)fields.metrics={...fields.metrics,items};
        else delete fields.metrics;
      }
    }
    return {...t,parameters:{...t.parameters,properties:fields},
      description:'All recorded channels and historical coverage are already in this turn. Answer from that result. Only call again for a distinct comparison the user actually requested and that the result does not contain. Never try to pair lab dates as continuous device data.'};
  });
}
