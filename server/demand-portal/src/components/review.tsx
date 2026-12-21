/** The six-rule review report as the relay returned it. */
import { Badge, Card, Empty } from './ui.tsx';
import { OUTCOME_LABEL, RULE_LABEL } from '../lib/formats.ts';
import type { ReviewReport } from '@lifemesh/blind-relay/types';

const TONE: Record<string, 'ok' | 'warn' | 'bad' | 'info' | 'neutral'> = { pass: 'ok', not_applicable: 'neutral', manual: 'info', return_for_edit: 'warn', suspend: 'warn', freeze: 'bad', reject: 'bad' };

export function ReviewReportView({ review }: { review: ReviewReport | null | undefined }) {
  if (!review) return <Empty>尚无审查记录。</Empty>;
  return (
    <div className="stack" style={{ gap: 10 }}>
      {review.manual_flags.length > 0 && (
        <div className="notice notice--info">
          <strong>需人工确认：</strong>
          <ul style={{ margin: '4px 0 0', paddingLeft: 18 }}>
            {review.manual_flags.map((flag, index) => (
              <li key={index}>{flag}</li>
            ))}
          </ul>
        </div>
      )}
      {review.decisions.map((decision) => (
        <div key={decision.rule} className={`decision decision--${decision.outcome}`}>
          <div className="decision__rule">
            <span>{RULE_LABEL[decision.rule] ?? decision.rule}</span>
            <Badge tone={TONE[decision.outcome] ?? 'neutral'}>{OUTCOME_LABEL[decision.outcome] ?? decision.outcome}</Badge>
          </div>
          <div>
            {decision.reasons.length ? (
              <ul className="decision__reasons">
                {decision.reasons.map((reason, index) => (
                  <li key={index}>{reason}</li>
                ))}
              </ul>
            ) : (
              <span style={{ color: 'var(--muted)', fontSize: 13 }}>
                {decision.outcome === 'not_applicable' ? '未执行到或对本需求不适用' : '无问题'}
              </span>
            )}
            {decision.details && Object.keys(decision.details).length > 0 && (
              <pre className="json" style={{ marginTop: 8, maxHeight: 180, borderRadius: 8 }}>
                {JSON.stringify(decision.details, null, 2)}
              </pre>
            )}
          </div>
        </div>
      ))}
      {review.risk_points_added > 0 && <div className="notice notice--warn">本次审查计入风险分 +{review.risk_points_added}</div>}
    </div>
  );
}

export function ReviewCard({ review }: { review: ReviewReport | null | undefined }) {
  return (
    <Card title="风控报告" subtitle="中继的六项自动化审查，逐项给出结论与理由；被拒的需求在中继不留任何明文">
      <ReviewReportView review={review} />
    </Card>
  );
}
