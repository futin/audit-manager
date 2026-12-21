import type { Meta } from '../../../../shared/types';
import type { useBoardSettings } from '../../hooks/useBoardSettings';
import { BoardPane } from './BoardPane';
import { DisplayPane } from './DisplayPane';
import { ReposPane } from './ReposPane';
import './Settings.css';

/** Settings (Settings.dc.html): Display (this browser), Board (the database) and the registered repos. `board` is the shell's instance. */
export function SettingsView({ board, meta, onRegistryChanged }: { board: ReturnType<typeof useBoardSettings>; meta: Meta; onRegistryChanged: () => void | Promise<void> }) {
  return (
    <div className="settings">
      <div>
        <div className="st-page-title">Settings</div>
        <div className="sm muted">
          Display saves in this browser · Board saves in the database · repos save in <span className="mono">~/.audit-manager/</span> · nothing is written into a repo
        </div>
      </div>
      <div className="st-two">
        <DisplayPane />
        <BoardPane board={board} meta={meta} />
      </div>
      <ReposPane onChanged={onRegistryChanged} />
    </div>
  );
}
