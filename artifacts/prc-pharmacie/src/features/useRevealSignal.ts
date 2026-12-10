import { useEffect, useState } from "react";
import { api } from "../app/api";

type Ticket = {
  url: string;
  apiKey: string;
  token: string;
  topic: string;
  expiresAt: number;
};

// A committed change is only a hint to read the authenticated results endpoint.
export function useRevealSignal(
  launchId: string | undefined,
  reconcile: () => Promise<unknown>,
) {
  const [connected, setConnected] = useState(false);
  useEffect(() => {
    if (!launchId) return;
    let disposed = false,
      running = false,
      pending = false;
    let retry: ReturnType<typeof setTimeout>;
    let renew: ReturnType<typeof setTimeout>;
    let safety: ReturnType<typeof setInterval>;
    let disconnect: (() => void) | undefined;
    const seen = new Set<string>();
    async function read() {
      pending = true;
      if (running) return;
      running = true;
      try {
        while (!disposed && pending) {
          pending = false;
          await reconcile();
        }
      } finally {
        running = false;
      }
    }
    async function connect() {
      try {
        const get = async () =>
          (
            await api<{ ticket: Ticket | null }>(
              "/api/participant/reveal-ticket?launch=" +
                encodeURIComponent(launchId!),
            )
          ).ticket;
        const ticket = await get();
        if (disposed || !ticket) return;
        const { RealtimeClient } = await import("@supabase/realtime-js");
        if (disposed) return;
        const client = new RealtimeClient(
          ticket.url.replace(/^http/, "ws") + "/realtime/v1",
          { params: { apikey: ticket.apiKey } },
        );
        disconnect = () => {
          client.disconnect();
        };
        await client.setAuth(ticket.token);
        if (disposed) return;
        const channel = client.channel(ticket.topic, {
          config: { private: true },
        });
        channel
          .on("broadcast", { event: "changed" }, ({ payload }) => {
            if (
              disposed ||
              typeof payload?.id !== "string" ||
              seen.has(payload.id)
            )
              return;
            if (seen.size >= 64) seen.clear();
            seen.add(payload.id);
            void read();
          })
          .subscribe((status) => {
            if (disposed) return;
            setConnected(status === "SUBSCRIBED");
            clearInterval(safety);
            if (status === "SUBSCRIBED") {
              void read();
              safety = setInterval(() => void read(), 30000);
            }
          });
        async function refresh() {
          try {
            const next = await get();
            if (disposed) return;
            if (!next || next.topic !== ticket!.topic) throw Error();
            await client.setAuth(next.token);
            if (!disposed)
              renew = setTimeout(
                refresh,
                Math.max(1000, next.expiresAt - Date.now() - 30000),
              );
          } catch {
            if (!disposed) {
              setConnected(false);
              client.disconnect();
              retry = setTimeout(connect, 30000);
            }
          }
        }
        renew = setTimeout(
          refresh,
          Math.max(1000, ticket.expiresAt - Date.now() - 30000),
        );
      } catch {
        if (!disposed) {
          setConnected(false);
          disconnect?.();
          retry = setTimeout(connect, 30000);
        }
      }
    }
    void connect();
    return () => {
      disposed = true;
      clearTimeout(retry);
      clearTimeout(renew);
      clearInterval(safety);
      disconnect?.();
      setConnected(false);
    };
  }, [launchId, reconcile]);
  return !!launchId && connected;
}
