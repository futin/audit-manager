import { ReleasesDrawer as KitReleasesDrawer, type ReleasesResponse } from 'ui-kit';
import { useNarrow } from '../hooks/useNarrow';

/**
 * The What's new drawer behind the rail's version chip: every release this checkout carries,
 * newest first. The drawer — scrim, panel, ✕, entries, notes rendering — is ui-kit's, shared with backlog-manager; this wrapper only supplies the phone
 * shape, which ui-kit leaves to the host because its CSS has no media queries.
 *
 * Escape stays ui-kit's (its default `closeOnEscape`): this app has no dialog stack that could also claim the key, so one listener closes one drawer.
 */
export function ReleasesDrawer({ data, onClose }: { data: ReleasesResponse; onClose: () => void }) {
  const narrow = useNarrow();
  return <KitReleasesDrawer data={data} onClose={onClose} narrow={narrow} />;
}
