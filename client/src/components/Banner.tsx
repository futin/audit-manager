/** Shown above the page when `registry.json` exists but could not be read. */
export function Banner({ cause }: { cause: string }) {
  return (
    <div className="banner" role="alert">
      registry.json could not be read — {cause}
    </div>
  );
}
