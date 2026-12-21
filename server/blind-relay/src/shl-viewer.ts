/**
 * Static SHL viewer page: the doctor scans the QR code, optionally types the
 * 6-digit passcode, and the browser decrypts the FHIR summary locally with the
 * key carried in the link's URL fragment. The relay serves this HTML and the
 * ciphertext only — it never sees the key or the plaintext.
 *
 * JWE format (core `encryptShlFile`): compact serialization, `alg: dir`,
 * `enc: A256GCM`, optional `zip: DEF` (raw DEFLATE).
 */
export const SHL_VIEWER_HTML = String.raw`<!doctype html>
<html lang="zh">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<meta name="robots" content="noindex, nostore">
<title>LifeMesh · SMART Health Link</title>
<style>
  :root { color-scheme: light; --ink:#1d1d1f; --muted:#6e6e73; --line:#e5e5ea; --accent:#0b66c3; --bg:#f5f5f7; }
  * { box-sizing: border-box; }
  body { margin:0; font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", "Helvetica Neue", sans-serif; color:var(--ink); background:var(--bg); }
  main { max-width: 860px; margin: 0 auto; padding: 32px 20px 64px; }
  .card { background:#fff; border:1px solid var(--line); border-radius: 14px; padding: 24px; box-shadow: 0 1px 2px rgba(0,0,0,.04); }
  h1 { font-size: 22px; margin: 0 0 6px; }
  p.sub { color: var(--muted); margin: 0 0 20px; }
  label { display:block; font-size: 14px; color: var(--muted); margin-bottom: 8px; }
  .row { display:flex; gap: 12px; align-items:center; flex-wrap: wrap; }
  input { font-size: 20px; letter-spacing: 6px; padding: 10px 12px; width: 180px; border: 1px solid var(--line); border-radius: 10px; }
  button { font-size: 15px; padding: 11px 18px; border-radius: 10px; border: 0; background: var(--accent); color:#fff; cursor:pointer; }
  button[disabled] { opacity:.5; cursor: default; }
  .status { margin-top: 18px; font-size: 14px; color: var(--muted); min-height: 20px; }
  .error { color: #b3261e; }
  .summary { margin-top: 18px; border-top: 1px solid var(--line); padding-top: 16px; }
  .summary h2 { font-size: 16px; margin: 0 0 10px; }
  .chips { display:flex; flex-wrap:wrap; gap: 8px; }
  .chip { background: var(--bg); border: 1px solid var(--line); border-radius: 999px; padding: 4px 10px; font-size: 13px; }
  table { width:100%; border-collapse: collapse; margin-top: 12px; font-size: 14px; }
  th, td { text-align: left; padding: 8px 6px; border-bottom: 1px solid var(--line); vertical-align: top; }
  th { color: var(--muted); font-weight: 500; }
  details { margin-top: 14px; }
  summary { cursor:pointer; color: var(--accent); font-size: 14px; }
  pre { background: var(--bg); padding: 14px; border-radius: 10px; font-size: 12px; max-height: 480px; overflow: auto; }
  .lock { font-size: 28px; }
</style>
</head>
<body>
<main>
  <div class="card">
    <div class="lock">🔐</div>
    <h1>SMART Health Link</h1>
    <p class="sub">内容只在你当前的浏览器中用链接里的密钥解密。服务器只保存密文，看不到密钥，也看不到明文。</p>
    <div class="row" id="passRow" hidden>
      <div><label for="pass">6 位访问口令（由患者告知）</label><input id="pass" inputmode="numeric" autocomplete="one-time-code" maxlength="6" placeholder="······"></div>
      <button id="go" type="button">解密并查看</button>
    </div>
    <div class="status" id="status" aria-live="polite"></div>
    <div id="out"></div>
  </div>
</main>
<script type="module">
const b64u = (s) => { s = s.replace(/-/g, '+').replace(/_/g, '/'); while (s.length % 4) s += '='; return Uint8Array.from(atob(s), (c) => c.charCodeAt(0)); };
const status = document.getElementById('status');
const out = document.getElementById('out');
const say = (text, error = false) => { status.textContent = text; status.className = 'status' + (error ? ' error' : ''); };

async function decrypt(jwe, keyBytes) {
  const [protectedB64, ivB64, cipherB64, tagB64] = jwe.trim().split('.');
  const header = JSON.parse(new TextDecoder().decode(b64u(protectedB64)));
  if (header.alg !== 'dir' || header.enc !== 'A256GCM') throw new Error('不支持的 JWE 格式');
  const key = await crypto.subtle.importKey('raw', keyBytes, 'AES-GCM', false, ['decrypt']);
  const data = new Uint8Array([...b64u(cipherB64), ...b64u(tagB64)]);
  let plain = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: b64u(ivB64), additionalData: new TextEncoder().encode(protectedB64) }, key, data));
  if (header.zip === 'DEF') {
    const ds = new DecompressionStream('deflate-raw');
    const stream = new Blob([plain]).stream().pipeThrough(ds);
    plain = new Uint8Array(await new Response(stream).arrayBuffer());
  }
  return { plain, contentType: header.cty };
}

function render(contentType, text) {
  let parsed;
  try { parsed = JSON.parse(text); } catch { parsed = undefined; }
  if (!parsed) { out.innerHTML = '<details open><summary>内容</summary><pre></pre></details>'; out.querySelector('pre').textContent = text; return; }
  const entries = parsed.resourceType === 'Bundle' ? (parsed.entry ?? []).map((e) => e.resource ?? e) : [parsed];
  const counts = {};
  for (const r of entries) counts[r.resourceType] = (counts[r.resourceType] ?? 0) + 1;
  const chips = Object.entries(counts).map(([t, n]) => '<span class="chip">' + t + ' × ' + n + '</span>').join('');
  const patient = entries.find((r) => r.resourceType === 'Patient');
  const rows = [];
  if (patient) {
    const years = patient.birthDate ? new Date().getFullYear() - Number(patient.birthDate.slice(0, 4)) : null;
    if (years !== null) rows.push(['年龄', years > 89 ? '90+' : years + ' 岁']);
    if (patient.gender) rows.push(['性别', { male: '男', female: '女', other: '其他' }[patient.gender] ?? patient.gender]);
  }
  const obs = entries.filter((r) => r.resourceType === 'Observation');
  const obsRows = obs.slice(0, 50).map((o) => {
    const coding = o.code?.coding?.[0] ?? {};
    const v = o.valueQuantity ? (o.valueQuantity.value + ' ' + (o.valueQuantity.unit ?? '')) : o.valueString ?? (o.valueCodeableConcept?.coding?.[0]?.display ?? '');
    const flag = o.interpretation?.coding?.[0]?.code ? ' <span class="chip">' + o.interpretation.coding[0].code + '</span>' : '';
    return [(coding.display ?? coding.code ?? ''), v + flag, o.effectiveDateTime ? o.effectiveDateTime.slice(0, 10) : ''];
  });
  const conds = entries.filter((r) => r.resourceType === 'Condition').map((c) => [c.code?.coding?.[0]?.display ?? c.code?.text ?? '', c.onsetDateTime ? c.onsetDateTime.slice(0, 10) : '', c.clinicalStatus?.coding?.[0]?.code ?? '']);
  const meds = entries.filter((r) => r.resourceType === 'MedicationStatement' || r.resourceType === 'MedicationRequest').map((m) => [m.medicationCodeableConcept?.coding?.[0]?.display ?? m.medicationReference?.display ?? '', m.dosage?.[0]?.text ?? m.dosageInstruction?.[0]?.text ?? '']);
  const table = (title, head, body) => body.length ? '<h2>' + title + '</h2><table><thead><tr>' + head.map((h) => '<th>' + h + '</th>').join('') + '</tr></thead><tbody>' + body.map((r) => '<tr>' + r.map((c) => '<td>' + String(c) + '</td>').join('') + '</tr>').join('') + '</tbody></table>' : '';
  out.innerHTML = '<div class="summary"><div class="chips">' + chips + '</div>' +
    (rows.length ? table('基本信息', ['项目', '值'], rows) : '') +
    table('诊断', ['诊断', '记录日期', '状态'], conds) +
    table('检验', ['项目', '结果', '日期'], obsRows) +
    table('用药', ['药物', '用法'], meds) +
    '<details><summary>完整 JSON 明文（' + (contentType ?? 'application/json') + '）</summary><pre></pre></details></div>';
  out.querySelector('pre').textContent = JSON.stringify(parsed, null, 2);
}

async function run() {
  try {
    const hash = location.hash.replace(/^#/, '');
    const at = hash.indexOf('shlink:/');
    if (at < 0) throw new Error('链接不完整：缺少 shlink:/ 片段');
    const payload = JSON.parse(new TextDecoder().decode(b64u(hash.slice(at + 'shlink:/'.length))));
    if (payload.v !== '1') throw new Error('不支持的 SHL 版本');
    if (payload.exp && payload.exp * 1000 < Date.now()) throw new Error('链接已过期');
    const passRow = document.getElementById('passRow');
    passRow.hidden = !payload.flag?.includes('P');
    if (!passRow.hidden) { document.getElementById('pass').focus(); }
    const go = async () => {
      say('正在获取密文…');
      const headers = {};
      const pass = document.getElementById('pass').value.trim();
      if (!passRow.hidden) { if (!/^\d{6}$/.test(pass)) { say('请输入 6 位口令', true); return; } headers['x-shl-passcode'] = pass; }
      const manifestRes = await fetch(payload.url, { headers, cache: 'no-store' });
      if (manifestRes.status === 410) throw new Error('链接已被撤销或已失效（410 Gone）');
      if (manifestRes.status === 401) throw new Error('口令错误');
      if (!manifestRes.ok) throw new Error('读取清单失败：HTTP ' + manifestRes.status);
      const manifest = await manifestRes.json();
      const file = manifest.files?.[0];
      if (!file) throw new Error('清单为空');
      const res = await fetch(file.location, { headers, cache: 'no-store' });
      if (!res.ok) throw new Error('读取密文失败：HTTP ' + res.status);
      const { plain, contentType } = await decrypt(await res.text(), b64u(payload.key));
      say('已在本机解密 · ' + new Date(payload.exp * 1000).toLocaleString() + ' 过期' + (res.headers.get('x-shl-reads-left') !== null ? ' · 剩余可读次数 ' + res.headers.get('x-shl-reads-left') : ''));
      render(contentType, new TextDecoder().decode(plain));
    };
    document.getElementById('go').onclick = go;
    document.getElementById('pass').addEventListener('keydown', (e) => { if (e.key === 'Enter') go(); });
    if (passRow.hidden) await go(); else say('请输入口令后查看');
  } catch (e) { say('无法打开链接：' + e.message, true); }
}
run();
</script>
</body>
</html>
`;
