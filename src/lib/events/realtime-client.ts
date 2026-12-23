'use client';

export interface RealtimeSignalPayload {
  type?: string;
  ts?: string;
  hasUpdate?: boolean;
}

/**
 * Lightweight Supabase Realtime Broadcast Phoenix WebSocket subscriber.
 * Subscribes only to server-issued HMAC-scoped topics (zero service keys exposed)
 * and cleans up sockets & timers automatically on unmount.
 */
export function subscribeRealtimeChannels(options: {
  departmentId?: string;
  onEvent: (payload: RealtimeSignalPayload) => void;
  onConnectionChange?: (connected: boolean) => void;
}): () => void {
  let closed = false;
  let ws: WebSocket | null = null;
  let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let refCounter = 1;
  const seenEvents = new Set<string>();

  const cleanupSocket = () => {
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
    if (ws) {
      try {
        ws.close();
      } catch {
        // ignore close failure
      }
      ws = null;
    }
  };

  const connect = async () => {
    if (closed) return;
    try {
      const qs = options.departmentId ? `?departmentId=${encodeURIComponent(options.departmentId)}` : '';
      const res = await fetch(`/api/realtime/token${qs}`);
      if (!res.ok || closed) {
        options.onConnectionChange?.(false);
        return;
      }
      const cfg = (await res.json()) as {
        enabled?: boolean;
        wsUrl?: string;
        anonKey?: string;
        topics?: string[];
      };
      if (!cfg.enabled || !cfg.wsUrl || !cfg.anonKey || !cfg.topics?.length || closed) {
        options.onConnectionChange?.(false);
        return;
      }

      const socketUrl = `${cfg.wsUrl}?apikey=${encodeURIComponent(cfg.anonKey)}&vsn=1.0.0`;
      ws = new WebSocket(socketUrl);

      ws.onopen = () => {
        if (closed || !ws) return;
        for (const topic of cfg.topics || []) {
          const joinRef = String(refCounter++);
          ws.send(
            JSON.stringify({
              topic: `realtime:${topic}`,
              event: 'phx_join',
              payload: {
                config: {
                  broadcast: { self: false },
                  presence: { key: '' },
                },
              },
              ref: joinRef,
            })
          );
        }
        options.onConnectionChange?.(true);
        heartbeatTimer = setInterval(() => {
          if (ws && ws.readyState === WebSocket.OPEN) {
            ws.send(
              JSON.stringify({
                topic: 'phoenix',
                event: 'heartbeat',
                payload: {},
                ref: String(refCounter++),
              })
            );
          }
        }, 25_000);
      };

      ws.onmessage = (msg) => {
        try {
          const parsed = JSON.parse(String(msg.data)) as {
            event?: string;
            payload?: { payload?: RealtimeSignalPayload };
          };
          if (parsed.event === 'broadcast' && parsed.payload?.payload) {
            const evt = parsed.payload.payload;
            const dedupeKey = evt.ts ? `${evt.type || ''}|${evt.ts}` : '';
            if (dedupeKey) {
              if (seenEvents.has(dedupeKey)) return;
              seenEvents.add(dedupeKey);
              if (seenEvents.size > 50) {
                const oldest = seenEvents.values().next().value;
                if (oldest) seenEvents.delete(oldest);
              }
            }
            options.onEvent(evt);
          }
        } catch {
          // ignore malformed heartbeat/system frame
        }
      };

      ws.onerror = () => {
        options.onConnectionChange?.(false);
      };

      ws.onclose = () => {
        options.onConnectionChange?.(false);
        if (heartbeatTimer) {
          clearInterval(heartbeatTimer);
          heartbeatTimer = null;
        }
        if (!closed) {
          reconnectTimer = setTimeout(connect, 10_000);
        }
      };
    } catch {
      options.onConnectionChange?.(false);
    }
  };

  void connect();

  return () => {
    closed = true;
    if (reconnectTimer) clearTimeout(reconnectTimer);
    cleanupSocket();
    options.onConnectionChange?.(false);
  };
}
