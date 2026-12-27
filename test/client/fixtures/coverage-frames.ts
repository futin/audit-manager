import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { CoverageCurrent, CoverageFile, CoverageFiles, CoverageNext, CoverageSource, CoverageSummary } from '../../../shared/coverage';

/**
 * The data behind every frame of the Coverage mocks: `coverage-frames/<frame id>.json` holds the API answers the frame with that id draws in
 * docs/design/mockups/. A test or /ui-verify that serves a frame's answers must see that frame's numbers. A dark copy (`<id>-dark`) shares its daylight
 * frame's file.
 */
export type FrameResponses = {
  /** What has been read up to now: Coverage and the pages opened from it. */
  current?: CoverageCurrent;
  /** One audit: Run › Reads, the pages opened from it and the Run page's tile. */
  summary?: CoverageSummary;
  /** The list's loaded pages, in order. */
  files?: CoverageFiles[];
  file?: CoverageFile;
  /** `/file/source`: the code, or the typed state answered instead of it. */
  source?: CoverageSource | { text: string };
  next?: CoverageNext;
};

export type CoverageFrame = {
  frame: string;
  view: 'coverage' | 'reads' | 'file' | 'next' | 'run';
  board: 'Coverage' | 'RunReads' | 'CoverageFile' | 'CoverageNext' | 'Run';
  /** What the frame shows, control state included: an open menu or a hovered line is in the words, not in the answers. */
  shows: string;
  themes: ('daylight' | 'midnight')[];
  /** The run in the address; null on Coverage and the pages opened from it, which name no run. */
  run: string | null;
  /** The filters the hash carries. */
  query: string;
  /** Set when a later deep run exists, so the header's › is enabled. */
  newerRun?: string;
  /** `none`: the view asks for nothing. `unanswered`: the request is still open. `refused`: the answer is `error`. */
  request: 'answered' | 'none' | 'unanswered' | 'refused';
  error?: { status: number; body: { message: string; code: string } };
  responses: FrameResponses;
};

/** A frame as stored: with `extends`, `responses` holds only what differs from that frame's; an object answer lists only its changed fields and `null` drops one. */
type StoredFrame = Omit<CoverageFrame, 'responses'> & { extends?: string; responses: Record<string, unknown> };

export const FRAMES_DIR = join(__dirname, 'coverage-frames');

export const frameIds = (): string[] =>
  readdirSync(FRAMES_DIR)
    .filter((name) => name.endsWith('.json'))
    .map((name) => name.slice(0, -'.json'.length))
    .sort();

const isFields = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

export const loadFrame = (id: string): CoverageFrame => {
  const { extends: base, ...frame } = JSON.parse(readFileSync(join(FRAMES_DIR, `${id}.json`), 'utf8')) as StoredFrame;
  const responses: Record<string, unknown> = base ? { ...loadFrame(base).responses } : {};
  for (const [name, value] of Object.entries(frame.responses)) {
    const under = responses[name];
    // `source` is one answer or another, never a mix of two.
    if (value === null) delete responses[name];
    else responses[name] = name !== 'source' && isFields(under) && isFields(value) ? { ...under, ...value } : value;
  }
  return { ...frame, responses: responses as FrameResponses };
};

/** The repo's runs behind the header's run chip and ‹ ›, newest first. The newest one exists only for a frame with `newerRun`. */
export type FrameRun = { runId: string; day: string; tier: string; imported: boolean };

export const frameRuns = (frame: CoverageFrame): FrameRun[] => {
  const { runs } = JSON.parse(readFileSync(join(__dirname, 'coverage-runs.json'), 'utf8')) as { runs: FrameRun[] };
  return runs.filter((run) => frame.run !== null && (run !== runs[0] || run.runId === frame.newerRun));
};

/** The server's rule for `RunListItem.inCoverage`, for runs that are all of the registered scope. */
export const inCoverage = ({ tier, imported }: Pick<FrameRun, 'tier' | 'imported'>): boolean => tier === 'deep' && !imported;
