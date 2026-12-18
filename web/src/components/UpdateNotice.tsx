import { Button } from "./controls/Button";
import { RefreshCw } from "./nucleo-icons";
import { useStaleBuild } from "../stale-build";

/**
 * A tab opened before a manual replacement can reload when its old assets are missing.
 */
export function UpdateNotice() {
  const stale = useStaleBuild();
  if (!stale) return null;
  return (
    <div className="update-notice" role="status">
      <span>OpenHack changed. Reload to use the latest files.</span>
      <Button className="button primary" onClick={() => window.location.reload()}>
        <RefreshCw size={12} />
        Reload
      </Button>
    </div>
  );
}
