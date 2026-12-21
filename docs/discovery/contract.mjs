/** Export directly from the runtime types. Check the checked-in schemas and a real in-memory exchange offline. */
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { adaptationSchema, caseSchema, parseAdaptation, publicColumn, taskText } from '../../packages/dsh-health-core/src/catalog/adaptation.ts';
import { CATALOG_TYPE, MAX_CATALOG_BYTES, releaseSchema, signCatalog } from '../../packages/dsh-health-core/src/catalog/index.ts';
import { fingerprint, reportSchema, REPORT_TYPE, signVocabulary, VOCAB_TYPE, vocabularySchema } from '../../packages/dsh-health-core/src/catalog/discovery.ts';
import { attest, demandKey, envelopeSchema, PEER_CHECK_TYPE, poolSchema, receiptSchema, recipeKey, utcDay } from '../../packages/dsh-health-core/src/catalog/peers.ts';
import { collector, Counter, loadVocabulary } from '../../server/measurement-discovery/src/collector.ts';
import { checkOnTable, fromModel, problemFor } from '../../packages/dsh-health-vault/src/catalog/trial.ts';
import { loadBase } from '../../server/measurement-discovery/src/consensus.ts';

// Use the same JSON Schema engine as the relay. No schema downloads or developer-specific paths.
const require = createRequire(new URL('../../server/blind-relay/package.json',import.meta.url));
const Ajv = require('ajv/dist/2020').default;
const ajv = new Ajv({strict:true});
require('ajv-formats')(ajv);
const dir = new URL('./v1/',import.meta.url);
const example = async name=>JSON.parse(await readFile(new URL('../../examples/'+name+'.json',import.meta.url),'utf8'));
const shapes = {
  TableProblem:caseSchema, HostAnswer:adaptationSchema, Catalog:releaseSchema, Vocabulary:vocabularySchema,
  CandidatePool:poolSchema, Receipt:receiptSchema, CheckEnvelope:envelopeSchema, Report:reportSchema,
};
// JSON Schema regex dialects vary across code generators. Keep the exact Unicode test available
// as a format and an annotation instead of requiring every language to parse JavaScript \p{L}.
const columnFormat = 'lifemesh-public-column';
const columnPattern = publicColumn.toJSONSchema().pattern;
const columnRegex = new RegExp(columnPattern,'u');
ajv.addKeyword({keyword:'x-ecmascript-unicode-pattern',schemaType:'string'});
ajv.addFormat(columnFormat,columnRegex);
const portable = (key,item) => {
  if (!item || typeof item!=='object' || item.pattern!==columnPattern) return item;
  const {pattern,...rest} = item;
  return {...rest,format:columnFormat,'x-ecmascript-unicode-pattern':pattern,
    description:'Unicode letters and numbers, underscore, space, dot, percent, parentheses, brackets, slash and hyphen. Must also be in the applicable public vocabulary.'};
};
const schemas = {}, validators = {};
for (const [name,type] of Object.entries(shapes)) {
  const schema = JSON.parse(JSON.stringify(type.toJSONSchema({target:'draft-2020-12',io:'input'}),portable));
  // The report endpoint additionally prohibits layouts, which are reserved for signed checks.
  if (name==='Report') schema.properties.signal.properties.layout = false;
  validators[name] = ajv.compile(schema);
  schemas[name] = schema;
}
const ref = name=>({$ref:'#/components/schemas/'+name});
const content = (type,schema)=>({content:{[type]:{schema}}});
const error = description=>({description});
const keyed = (type,name)=>({type:'string',maxLength:MAX_CATALOG_BYTES,
  description:'Compact JWS. Verify before decoding the JSON payload.',
  'x-protected-header':{alg:'EdDSA',typ:type},'x-verified-payload':ref(name)});
const unavailable = error('Unavailable, expired or unconfigured authority.');
const invalid = error('Invalid input, unsupported request or rejected proof.');
const discovery = [{url:'https://discovery.invalid',description:'Replace with the pinned discovery origin.'}];
const get = (operationId,body)=>({get:{operationId,servers:discovery,responses:{
  200:{description:'Public response shared by all clients.',...body},400:invalid,404:error('Capability disabled.'),503:unavailable,
}}});
function post(operationId,name,maxBytes,description,extra={}) {
  return {post:{operationId,description,servers:discovery,requestBody:{required:true,
    'x-max-bytes':maxBytes,...content('application/json',ref(name))},
    responses:{204:error('Accepted or duplicate. No release is implied.'),400:invalid,413:error('Request too large.'),503:unavailable,...extra}}};
}
const document = {
  openapi:'3.1.0',jsonSchemaDialect:'https://json-schema.org/draft/2020-12/schema',
  info:{title:'LifeMesh measurement compatibility',version:'1.0.0',
    description:'Data-only protocol. The host model is local to the host integration, never a discovery endpoint. No query parameters, cookies, browser Origin, Authorization or Content-Encoding on discovery requests. Configure and pin authorities independently. Structural schemas do not replace signature, policy, vocabulary, clock or reader checks.'},
  'x-host-contract':{request:ref('TableProblem'),response:ref('HostAnswer'),maxResponseBytes:4096},
  'x-check-proof':{field:'CheckEnvelope.proof',header:{alg:'EdDSA',typ:PEER_CHECK_TYPE},payload:ref('Receipt')},
  paths:{
    '/v1/vocabulary.jws':get('readVocabulary',content('application/jose',keyed(VOCAB_TYPE,'Vocabulary'))),
    '/v1/candidates':get('readCandidates',content('application/json',ref('CandidatePool'))),
    '/v1/checks':post('recordCheck','CheckEnvelope',5200,'Signed result for a single public mapping after opt-in. Use exactly application/json.',{404:error('Checks disabled.')}),
    '/v1/reports':post('recordDemand','Report',768,'One explicitly selected public demand without a layout. Never counted as a check.',{
      409:error('Vocabulary has changed.'),415:error('Unsupported media type or encoding.'),429:error('Report limit reached.')}),
    '/v1/measurements/catalog.jws':{get:{operationId:'readCatalog',
      servers:[{url:'https://catalog.invalid',description:'Replace with the independent configured relay origin.'}],
      responses:{200:{description:'Full signed release.',...content('application/jose',keyed(CATALOG_TYPE,'Catalog'))},
        404:error('Catalog disabled.'),503:unavailable}}},
  },
  components:{schemas},
};

function check(name,input) {
  const validate = validators[name];
  assert.ok(validate(input),name+' '+ajv.errorsText(validate.errors));
  assert.deepEqual(shapes[name].parse(input),input);
}
const problem = await example('discovery/host/problem');
const answer = await example('discovery/host/flash-output');
check('TableProblem',problem);
const translated = {...problem,fields:['计步数','Größe','計測時刻','Model [2]','Δvalue']};
check('TableProblem',translated);
for (const bad of ['name@email','<script>','line\nbreak','🔥']) {
  const input = {...problem,fields:[...problem.fields,bad]};
  assert.equal(caseSchema.safeParse(input).success,false);
  assert.equal(validators.TableProblem(input),false);
}
check('HostAnswer',answer);
assert.equal(fingerprint(taskText(problem)),'81686cf0b1289ea0d2bbe47af42e647aa7f47cf66ab2343457801291bfe8a71b');
assert.deepEqual(parseAdaptation(problem,JSON.stringify(answer)),answer);
for (const kind of ['insufficient','needs_reader']) check('HostAnswer',{format:problem.format,kind});
for (const extra of ['rows','file','prompt','identity']) assert.equal(validators.TableProblem({...problem,[extra]:'private'}),false);
assert.equal(validators.HostAnswer({...answer,code:'x'}),false);
assert.throws(()=>parseAdaptation(problem,JSON.stringify({...answer,mapping:{...answer.mapping,time:'private'}})),/unbound_column/);

const now = new Date('2026-07-03T00:00:00Z');
const signer = ()=>generateKeyPairSync('ed25519');
const pub = key=>key.publicKey.export({format:'jwk'}).x;
const author = signer(), publisher = signer(), installation = signer();
const terms = await example('discovery/vocabulary'), catalog = await example('measurements/catalog');
const v = await loadVocabulary(await signVocabulary(terms,author.privateKey),pub(author),'pilot',now);
const base = await loadBase(await signCatalog(catalog,publisher.privateKey),pub(publisher),'pilot',now);
check('Catalog',base.catalog);
check('Vocabulary',v.body);
const signal = {marker:'steps',context:'clip.60s',source:'table',unit:'{steps}'};
const csv = async name=>readFile(new URL('../../examples/discovery/host/'+name+'.csv',import.meta.url));
const first = await csv('first');
const local = problemFor(first,v.body);
assert.deepEqual(local.task,problem);
const binding = fromModel(local,JSON.stringify(answer));
const vectors = {problem,answer,examples:[signal,binding].map(s=>({signal:s,demand:demandKey(s),recipe:recipeKey(s)}))};
for (const [name,values] of [['first',[41,68]],['next',[97]]]) {
  const input = await csv(name);
  const proposal = problemFor(input,v.body);
  assert.deepEqual(proposal.task,problem);
  assert.deepEqual(checkOnTable(base.catalog,v.body,proposal,binding,input).points.map(p=>p.value),values);
}
assert.doesNotMatch(JSON.stringify(vectors),/private_note|PRIVATE|demo-clip|[.]csv|2026-0[78]/);
const report = {format:REPORT_TYPE,nonce:randomUUID(),vocabulary:v.digest,signal};
const receipt = {schema:1,reader:1,base:base.digest,vocabulary:v.digest,signal,day:utcDay(now),verdict:'pass'};
const envelope = {installation:pub(installation),proof:await attest(receipt,installation.privateKey)};
check('Report',report);
assert.equal(validators.Report({...report,signal:binding}),false);
check('Receipt',receipt);
check('CheckEnvelope',envelope);
assert.equal(validators.Receipt({...receipt,measurements:[1]}),false);
const db = new Counter(':memory:');
try {
  const app = collector(db,v,()=>now,async()=>base);
  const postJson = (path,body)=>app.request(path,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)});
  assert.equal(await (await app.request('/v1/vocabulary.jws')).text(),v.text);
  assert.equal((await postJson('/v1/reports',report)).status,204);
  assert.equal((await postJson('/v1/checks',report)).status,400);
  assert.equal((await postJson('/v1/reports',{...report,signal:binding})).status,400);
  assert.equal((await postJson('/v1/checks',envelope)).status,204);
  const pool = await (await app.request('/v1/candidates')).json();
  check('CandidatePool',pool);
  assert.deepEqual(pool.candidates,[signal]);
  for(const path of ['/v1/reports','/v1/checks']) {
    const limit=document.paths[path].post.requestBody['x-max-bytes'];
    assert.equal((await postJson(path,{data:'x'.repeat(limit)})).status,413);
  }
} finally { db.close(); }

const artifacts = {'openapi.json':document,'vectors.json':vectors,'table.problem.schema.json':schemas.TableProblem,'host.answer.schema.json':schemas.HostAnswer};
const write = process.argv.includes('--write');
if (write) await mkdir(dir,{recursive:true});
for(const [file,obj] of Object.entries(artifacts)) {
  const text = JSON.stringify(obj,null,2)+'\n';
  const path = new URL(file,dir);
  if (write) await writeFile(path,text);
  assert((await readFile(path,'utf8'))===text,file+' differs from runtime schemas. Use pnpm run protocol:export.');
}
console.log(JSON.stringify({ok:true,schemas:Object.keys(schemas).length,paths:Object.keys(document.paths).length,
  hostExamples:3,localTables:2,liveModelCalls:0,externalRequests:0,files:Object.keys(artifacts)}));
