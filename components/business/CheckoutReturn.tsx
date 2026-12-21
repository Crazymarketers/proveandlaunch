/**
 * Coming back from the payment partner's page with ?checkout=<session>. The server asks Stripe what
 * happened (the webhook may already have done it), then the address is cleaned so a refresh does nothing.
 */
"use client";
import { usePathname, useRouter } from "next/navigation";
import { useEffect, useRef } from "react";
import { useToast } from "@/components/ui/Toast";
import { confirmCheckout } from "@/app/app/actions";

/** Finishes a return from the payment partner's checkout: asks the server what happened, then cleans the address. */
export function CheckoutReturn({ sessionId }: { sessionId: string | null }) {
  const toast = useToast();
  const router = useRouter();
  const path = usePathname();
  const done = useRef(false);
  useEffect(() => {
    if (!sessionId || done.current) return;
    done.current = true;
    confirmCheckout({ sessionId })
      .then((r) => toast(r.ok ? r.message : r.error))
      .catch(() => toast("We couldn’t check that payment. Refresh the page in a minute."))
      .finally(() => router.replace(path));
  }, [sessionId, toast, router, path]);
  return null;
}
