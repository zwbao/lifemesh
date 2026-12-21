/**
 * Provenance tiers (docs/01 §6): decides how much a freshly ingested file can
 * be trusted and records the technical evidence behind that decision.
 *
 *   Tier 1 — SMART Health Card (issuer JWKS), CA-signed PDF, SMART on FHIR
 *            OAuth pull, sequencing-lab signed manifest (JWS).
 *   Tier 2 — original hospital document / photo with corroborating structure,
 *            or a raw VCF whose QC profile looks like real sequencing.
 *   Tier 3 — self-reported text, manual entry, consumer wearables.
 */
import { verifySequencingManifest, verifySmartHealthCard } from './shc.ts';
import type { AttestationInput, OcrBlock, ProvenanceTier, SidecarService } from '@lifemesh/dsh-health-core/contracts';

export type VerificationMethod = AttestationInput['verificationMethod'];

export interface ProvenanceAssessment {
  tier: ProvenanceTier;
  method: VerificationMethod;
  issuerName?: string;
  issuerDidOrUrl?: string;
  rawProof?: Record<string, unknown>;
  reasons: string[];
}

const LETTERHEAD = /(医院|卫生院|医学中心|医疗中心|体检中心|检验中心|检验科|病理科|laboratory|hospital|medical centre|medical center|clinic|diagnostics|pathology|imaging centre|health system)/i;
const REPORT_NUMBER = /(报告单号|报告编号|病历号|门诊号|住院号|样本号|标本号|条码|申请单号|体检号|report\s*(no|number|#)|accession|specimen\s*(no|id)|patient\s*(no|id)|mrn|order\s*(no|id)|barcode)\s*[:：#]?\s*[A-Za-z0-9-]{4,}/i;
const LAB_STRUCTURE = /(参考范围|参考值|参考区间|正常值|reference\s*(range|interval)|normal\s*(range|value)|检验者|审核者|检验师|审核医师|reviewed\s*by|checked\s*by|检验科室|科室[:：]|采集时间|采样时间|collected|specimen)/i;

export function assessDocumentStructure(text: string, pages: number): { corroborated: boolean; signals: string[] } {
  const signals: string[] = [];
  if (LETTERHEAD.test(text)) signals.push('institution letterhead');
  if (REPORT_NUMBER.test(text)) signals.push('report / specimen number');
  if (LAB_STRUCTURE.test(text)) signals.push('laboratory report structure');
  if (pages >= 2) signals.push('multi-page document');
  return { corroborated: signals.filter((s) => s !== 'multi-page document').length >= 2, signals };
}

export async function assessProvenance(input: {
  hintType: string;
  mimeType: string;
  ocr?: { text: string; pages: number; blocks: OcrBlock[] };
  sidecar?: SidecarService;
  range?: { url: string; token: string };
  shcPayload?: string | string[];
  sequencingManifestJws?: string;
  plaintextSha256?: string;
}): Promise<ProvenanceAssessment> {
  const reasons: string[] = [];
  // 1. SMART Health Card: the strongest evidence when present.
  if (input.shcPayload) {
    const shc = await verifySmartHealthCard(input.shcPayload);
    if (shc.ok) {
      reasons.push(`SMART Health Card verified: issuer ${shc.issuer}`);
      return { tier: 'Tier1', method: 'shc_jws_signature', issuerName: shc.issuerName ?? shc.issuer, issuerDidOrUrl: shc.issuer, rawProof: { type: 'shc', iss: shc.issuer, iat: shc.issuedAt, jwkThumbprint: shc.jwkThumbprint, resources: shc.resourceCount }, reasons };
    }
    reasons.push(`SMART Health Card not accepted: ${shc.reasons.join('; ')}`);
  }
  // 2. Sequencing lab manifest (JWS listing file digests).
  if (input.sequencingManifestJws && input.plaintextSha256) {
    const manifest = await verifySequencingManifest(input.sequencingManifestJws, input.plaintextSha256);
    if (manifest.ok) {
      reasons.push(`sequencing manifest signed by ${manifest.issuer}; digest listed`);
      return { tier: 'Tier1', method: 'sequencing_lab_signed_manifest', issuerName: manifest.issuerName ?? manifest.issuer, issuerDidOrUrl: manifest.issuer, rawProof: { type: 'sequencing_manifest', iss: manifest.issuer, files: manifest.files, jwkThumbprint: manifest.jwkThumbprint }, reasons };
    }
    reasons.push(`sequencing manifest not accepted: ${manifest.reasons.join('; ')}`);
  }
  // 3. CA-signed PDF (PKCS#7 signature chain, untouched digest).
  if (input.hintType === 'pdf' && input.sidecar && input.range) {
    try {
      const pdf = await input.sidecar.call('provenance.verify_pdf_signature', { range_url: input.range.url, token: input.range.token }, { timeoutMs: 120_000 });
      if (pdf.signed) {
        const proof: Record<string, unknown> = { type: 'pdf_signature', signatureCount: pdf.signatureCount, digestMatches: pdf.digestMatches, chainTrusted: pdf.chainTrusted, signerCn: pdf.signerCn, issuerCn: pdf.issuerCn };
        if (pdf.valid && pdf.chainTrusted) {
          reasons.push(`PDF carries ${pdf.signatureCount} valid CA-signed signature(s): ${pdf.signerCn ?? 'unknown signer'}`);
          return { tier: 'Tier1', method: 'pdf_ca_digital_signature', issuerName: pdf.signerCn ?? pdf.issuerCn, issuerDidOrUrl: pdf.issuerCn, rawProof: proof, reasons };
        }
        reasons.push(`PDF is signed but the chain is not trusted or the document changed (${pdf.reason ?? 'untrusted chain'})`);
        return { tier: 'Tier2', method: 'original_scan_corroborated', issuerName: pdf.signerCn, rawProof: proof, reasons };
      }
      reasons.push('PDF is not digitally signed');
    } catch (error) {
      reasons.push(`PDF signature check unavailable: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  // 4. Original hospital document with corroborating structure.
  if (input.ocr) {
    const structure = assessDocumentStructure(input.ocr.text, input.ocr.pages);
    reasons.push(...structure.signals.map((s) => `found ${s}`));
    if (structure.corroborated) return { tier: 'Tier2', method: 'original_scan_corroborated', rawProof: { type: 'document_structure', signals: structure.signals, pages: input.ocr.pages }, reasons };
  }
  reasons.push('no cryptographic or structural evidence of institutional origin');
  return { tier: 'Tier3', method: 'self_reported_manual', reasons };
}

/** VCF authenticity (docs/01 §6 Tier 2): Ti/Tv, het/hom, depth, quality distribution. */
export async function assessVariantProvenance(sidecar: SidecarService, range: { url: string; token: string }): Promise<ProvenanceAssessment> {
  const reasons: string[] = [];
  try {
    const result = await sidecar.call('provenance.vcf_authenticity', { range_url: range.url, token: range.token }, { timeoutMs: 600_000 });
    reasons.push(...result.qc.reasons);
    if (result.plausible) return { tier: 'Tier2', method: 'original_scan_corroborated', rawProof: { type: 'vcf_qc', ...result.qc }, reasons };
    return { tier: 'Tier3', method: 'self_reported_manual', rawProof: { type: 'vcf_qc', ...result.qc }, reasons };
  } catch (error) {
    reasons.push(`VCF QC unavailable: ${error instanceof Error ? error.message : String(error)}`);
    return { tier: 'Tier3', method: 'self_reported_manual', reasons };
  }
}
