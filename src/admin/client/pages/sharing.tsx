/**
 * Sharing and reports. Sharing arrives in a later phase (plan §9); until then there are no shared
 * links or reports to moderate, and the page says so plainly.
 */
import { Alert, State } from "../ui/controls.tsx";
import { PageHeader, Panel } from "../ui/layout.tsx";

/** The sharing and reports page. */
export function SharingPage() {
  return (
    <div className="page">
      <PageHeader
        title="Sharing and reports"
        sub="Shared links and spaces by their metadata, and the queue of reported links."
      />
      <div className="grid">
        <Panel span={12} flush label="Shared links">
          <State icon="link" title="Sharing isn't available on this server yet">
            Shared links, shared spaces and the abuse report queue arrive with
            sharing. When people can share notes, the links and any reports
            about them show up here, and you can revoke a reported link.
          </State>
        </Panel>
        <div className="c12">
          <Alert tone="sealed" title="Shared notes stay encrypted">
            A shared link opens an encrypted note. The server stores it but
            can't read it, so there will never be a preview here. Reports are
            reviewed from their details and the link's metadata.
          </Alert>
        </div>
      </div>
    </div>
  );
}
