import type { FileRow } from '../../../../shared/coverage';
import { Decision, pathColumn, shownDecision, stripColumn, type FileColumn } from './FileList';
import { count, percent } from './words';

const planWords = (e: { dim: string; shard: number | null; bucket: string | null }) => `${e.dim} · ${e.shard ?? e.bucket ?? '–'}`;

/** The columns of one audit's files. Credit is the entry of the dimension that Plan shows. */
export function readsColumns(href: (file: FileRow) => string, dim: string | undefined): FileColumn[] {
  const credit = (f: FileRow) => {
    const shown = shownDecision(f.plan, dim).shown?.dim;
    const disposition = f.credit.find((c) => c.dim === shown)?.disposition;
    return disposition === undefined || disposition === null || disposition === 'absent' ? <span className="muted">–</span> : disposition;
  };
  return [
    pathColumn(href),
    stripColumn,
    { head: 'Lines', sort: 'lines', right: true, cell: (f) => (f.lines === null ? '–' : count(f.lines)) },
    { head: 'Coverage', sort: 'coverage', right: true, cell: (f) => <b>{percent(f.coverage, f.evidence === 'partial')}</b> },
    { head: 'Calls', sort: 'calls', right: true, cell: (f) => count(f.calls) },
    { head: 'Repeats', sort: 'repeats', right: true, cell: (f) => count(f.repeated) },
    { head: 'Plan', cell: (f) => <Decision entries={f.plan} dim={dim} words={planWords} tip={(e) => `${e.dim}: ${e.bucket ?? '–'}`} /> },
    { head: 'Credit', cell: credit },
    { head: 'Next', cell: (f) => <Decision entries={f.next} dim={dim} words={(e) => e.bucket ?? '–'} /> }
  ];
}
