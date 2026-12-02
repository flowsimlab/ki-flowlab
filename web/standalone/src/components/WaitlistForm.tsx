import { ExternalLink } from "lucide-react";
import { LANDING_URL } from "@/lib/config";

/**
 * Ki-Flow: early-access call to action on the standalone home page.
 *
 * Upstream this was an email form that cross-posted to the upstream project's
 * landing site. Ki-Flow has no anonymous email endpoint, so instead of
 * collecting addresses here it links to FlowSimLab's sign-up page
 * (VITE_LANDING_URL + /signup) and never sends anything itself.
 */
export function WaitlistForm(_props: { source?: string }) {
  const signup = `${LANDING_URL}/signup`;
  return (
    <section className="mb-10 rounded-lg border bg-card p-5">
      <h2 className="mb-1 text-lg font-medium">Get early-access invites</h2>
      <p className="mb-4 text-sm text-muted-foreground">
        Ki-Flow is part of FlowSimLab. Join the waitlist for product updates and your invite.
      </p>
      <a
        href={signup}
        target="_blank"
        rel="noopener noreferrer"
        className="inline-flex items-center gap-1.5 rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:opacity-90"
      >
        Join the waitlist <ExternalLink size={14} />
      </a>
    </section>
  );
}
