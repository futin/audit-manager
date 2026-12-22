/** A link to a session on the agents dashboard, in the tab the Run box uses. Nothing without the dashboard's address or a session. */
export function SessionLink({ base, id, children }: { base?: string; id: string | null | undefined; children: string }) {
  if (!base || !id) return null;
  return (
    <a className="cv-link u sm" href={`${base.replace(/\/+$/, '')}/?session=${encodeURIComponent(id)}`} target="claude-agents-dashboard">
      {children}
    </a>
  );
}
