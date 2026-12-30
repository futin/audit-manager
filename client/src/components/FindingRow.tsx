import type { ReactNode } from 'react';

import { formatDay } from '../lib/dates';
import { filesText, isCoverageRow, type Row, statusShort, VERDICT, verdictOf } from '../lib/findings';
import { CodeText } from './CodeText';
import { LocationChip } from './LocationChip';
import { SeverityChip } from './Severity';
import { Tag } from './Tag';

type Props = { row: Row; today: string; lead?: ReactNode; onOpen(): void };

/**
 * One finding as a full-width button: severity chip, claim, then location, dimensions, status, verdict, first seen
 * and `›`. `lead` is a slot before the severity chip (Trends' age chip). An unparsed auditor line shows the `unparsed` tag and its text.
 */
export function FindingRow({ row, today, lead, onOpen }: Props) {
  if (row.kind === 'unparsed') {
    return (
      <button type="button" className="frow" title="Open the finding" onClick={onOpen}>
        {lead}
        <Tag>unparsed</Tag>
        <span className="fr-body">
          <span className="fr-mono">{row.text}</span>
        </span>
        <span className="fr-go">›</span>
      </button>
    );
  }
  const f = row.finding;
  const verdict = VERDICT[verdictOf(f)];
  return (
    <button type="button" className="frow" title="Open the finding" onClick={onOpen}>
      {lead}
      <SeverityChip severity={f.severity} />
      <span className="fr-body">
        <CodeText className="fr-claim" text={f.claim || f.id} />
        <span className="fr-meta">
          {f.file && <LocationChip file={f.file} line={f.line} />}
          {f.dimensions.map((d) => (
            <Tag key={d}>{d}</Tag>
          ))}
          {isCoverageRow(f) && <Tag>coverage</Tag>}
          {filesText(f) && <Tag>{filesText(f)}</Tag>}
          <Tag>{statusShort(f)}</Tag>
          {verdict.chip && <span className={`vf ${verdict.tone === 'green' ? 'up' : verdict.tone === 'red' ? 'ref' : ''}`}>{verdict.chip}</span>}
          {f.firstSeen && <span className="fr-seen">first seen {formatDay(f.firstSeen, today)}</span>}
        </span>
      </span>
      <span className="fr-go">›</span>
    </button>
  );
}
