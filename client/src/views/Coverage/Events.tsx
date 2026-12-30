import type { CoverageFile, FileEvent } from '../../../../shared/coverage';
import type { RunListItem } from '../../../../shared/types';
import { LoadError } from '../../components/LoadError';
import { isReadable, useCoverage, type CoverageLoad, type CoverageParams } from '../../hooks/useCoverage';
import { ShowMore } from './FileList';
import type { Selection } from './lines';
import { count, planReasonText, runName } from './words';

const EVIDENCE_HEADS = ['Reader', 'Role', 'Lines', 'Evidence', 'Run', 'Why it had the file'];

type EventsProps = {
  rowId: string;
  runId: string | null;
  filters: CoverageParams;
  v: string;
  selection: Selection;
  partial: boolean;
  runs: RunListItem[];
  refresh: string;
  /** The `snapshot` of the page's summary (`useCoverage`). */
  evidence?: string;
  today: string;
  onClear(): void;
};

/** A verification agent is given findings to check, never a shard's files. */
const why = ({ role, reason }: FileEvent) => (role === 'skeptic' ? '–' : reason === null ? 'not assigned to this shard' : `assigned · ${planReasonText(reason)}`);

/** The reads behind the selected lines, asked for only now, in the server's order: audit by audit from the oldest, each agent's calls in turn. */
export function Events({ rowId, runId, filters, v, selection, partial, runs, refresh, evidence, today, onClear }: EventsProps) {
  const { lo, hi } = selection;
  const load: CoverageLoad<CoverageFile> = useCoverage('file', rowId, runId, { ...filters, file: v, lo, hi }, { refresh, evidence });
  // A typed state in place of the answer has no events to speak of: its empty list is not “no reads”.
  const refused = load.data && !isReadable(load.data.status) ? load.data : null;
  const events = refused ? undefined : load.data?.events;
  const run = (ev: FileEvent) => {
    const found = runs.find((r) => r.runId === ev.runId);
    return found ? runName(found.runDay, found.runId, found.imported, today) : ev.runId;
  };
  return (
    <section className="pane cv-pane" aria-label="Reads of the selected lines">
      <div className="cv-title">
        <span className="cv-pt">{lo === hi ? `Reads of line ${count(lo)}` : `Reads of lines ${count(lo)}–${count(hi)}`}</span>
        {events && (
          <span className="sm muted">
            {count(events.total)} {events.total === 1 ? 'read' : 'reads'}
          </span>
        )}
        <span className="cv-sp" />
        <button type="button" className="chip cv-chip" onClick={onClear}>
          Clear selection
        </button>
      </div>
      {load.error && <LoadError inline error={load.error} onRetry={load.retry} />}
      {refused && (
        <p className="sm" role="alert">
          These reads could not be read (<code className="cv-code">{refused.code ?? refused.status}</code>).{' '}
          <button type="button" className="cv-link u" onClick={load.retry}>
            Retry
          </button>
        </p>
      )}
      {events && events.total === 0 && <p className="sm muted">{partial ? 'No read of these lines is known.' : 'No read of these lines.'}</p>}
      {events && events.items.length > 0 && (
        <div className="cv-scroll">
          <table className="cv-table" aria-label="Reads">
            <thead>
              <tr>
                {EVIDENCE_HEADS.map((h) => (
                  <th key={h}>{h}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {events.items.map((ev, i) => (
                <tr key={i}>
                  <td>{ev.reader}</td>
                  <td>{ev.role ?? '–'}</td>
                  <td>{ev.lo === null || ev.hi === null ? '–' : `${count(ev.lo)}–${count(ev.hi)}`}</td>
                  <td>{ev.confidence ?? '–'}</td>
                  <td>{run(ev)}</td>
                  <td className={ev.reason === null ? 'muted' : undefined}>{why(ev)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {events && <ShowMore left={events.total - events.items.length} loading={load.loadingMore} onMore={load.loadMore} />}
    </section>
  );
}
