'use client';

import React, { useEffect, useState } from 'react';
import QRCode from 'qrcode';
import { Printer, QrCode } from 'lucide-react';

export function QrCodeCard({
  title,
  subtitle,
  qrToken,
  baseUrl,
}: {
  title: string;
  subtitle: string;
  qrToken: string;
  baseUrl?: string | null;
}) {
  const [dataUrl, setDataUrl] = useState<string>('');
  const [scanUrl, setScanUrl] = useState<string>('');

  useEffect(() => {
    const cleanBase = baseUrl ? baseUrl.replace(/\/+$/, '') : '';
    const origin = cleanBase || (typeof window !== 'undefined' ? window.location.origin : '');
    const url = `${origin}/q/${qrToken}`;
    setScanUrl(url);
    QRCode.toDataURL(url, { width: 220, margin: 2 }).then(setDataUrl).catch(() => undefined);
  }, [qrToken, baseUrl]);

  const printQr = () => {
    const w = window.open('', '_blank', 'width=420,height=520');
    if (!w) return;
    w.document.write(`
      <html><head><title>${title}</title></head>
      <body style="font-family:sans-serif;text-align:center;padding:32px;">
        <h2>${title}</h2>
        <p style="color:#475569;font-size:13px;">${subtitle}</p>
        <img src="${dataUrl}" style="width:220px;height:220px;margin:16px auto;" />
        <p style="font-size:12px;">Scan to view menu &amp; order directly</p>
        <p style="font-size:10px;color:#64748b;">${scanUrl}</p>
        <script>window.onload=function(){window.print();}</script>
      </body></html>
    `);
    w.document.close();
  };

  return (
    <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-elevated)]/50 p-3 flex items-center gap-3">
      {dataUrl ? (
        <img src={dataUrl} alt={title} className="w-20 h-20 rounded-lg bg-white p-1 shrink-0" />
      ) : (
        <div className="w-20 h-20 rounded-lg bg-white/10 flex items-center justify-center shrink-0">
          <QrCode className="w-6 h-6 text-[var(--text-secondary)]" />
        </div>
      )}
      <div className="min-w-0 flex-1 space-y-1">
        <div className="font-bold text-xs truncate">{title}</div>
        <div className="text-[11px] text-[var(--text-secondary)] truncate">{subtitle}</div>
        <div className="font-mono text-[10px] text-sky-400 truncate">/q/{qrToken}</div>
        <div className="flex gap-2 pt-0.5">
          <button
            type="button"
            onClick={printQr}
            className="inline-flex items-center gap-1 px-2 py-1 rounded-md border border-[var(--border-subtle)] text-[10px] hover:bg-[var(--bg-surface)]"
          >
            <Printer className="w-3 h-3" /> Print QR
          </button>
          <a
            href={`/q/${qrToken}`}
            target="_blank"
            rel="noreferrer"
            className="inline-flex items-center px-2 py-1 rounded-md bg-sky-600/20 text-sky-400 text-[10px] font-semibold"
          >
            Test Scan ↗
          </a>
        </div>
      </div>
    </div>
  );
}
