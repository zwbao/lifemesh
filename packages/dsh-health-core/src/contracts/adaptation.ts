import type { AdaptationCase } from '../catalog/adaptation.ts';
import type { Signal } from '../catalog/discovery.ts';

export type ModelRef = { provider:string; model:string };
export interface HostAdapter {
  selection(): ModelRef | undefined;
  solve(prompt:string,expected:ModelRef,cancel:AbortSignal):Promise<{text:string; tokens?:number; truncated?:boolean}>;
}
export type LocalResult = {
  id:string; title:string; method:string; unit:string; count:number; latest:number | string; recordedAs:string;
  device?:string; specimen?:string; windowSeconds?:number;
  recent:{observedAt:string; recordedAs:string; raw:string; rawUnit?:string; value:number|string}[];
};
export type TrialResult = LocalResult & {
  state:'trial'; token:string; signal:Signal; minimum:number; source:'host'|'peers'|'terms'; contribution:string; tokens?:number;
};
export type AdaptationResult = TrialResult |
  { state:'ask'; token:string; title:string; task:AdaptationCase; model?:ModelRef; enabled:boolean } |
  { state:'covered'|'unsupported'|'conflict'|'insufficient'|'needs_reader'|'invalid_proposal'|'incomplete'; task?:AdaptationCase; tokens?:number };
export interface AdaptationStatus {
  enabled:boolean; local: LocalResult[]; inactive?:{id:string;title:string}[]; installation?:string;
}
export interface AdaptationService {
  status(profile:string):AdaptationStatus;
  consent(profile:string,enabled:boolean,passphrase?:string):Promise<AdaptationStatus>;
  prepare(profile:string,model?:ModelRef):Promise<AdaptationResult>;
  solve(profile:string,token:string,host:HostAdapter):Promise<AdaptationResult>;
  use(profile:string,token:string):void;
  undo(profile:string,demand:string):void;
  cancel():void;
  synchronize(profile:string):Promise<void>;
}
