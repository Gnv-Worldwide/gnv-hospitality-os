'use client';

import React, { useState } from 'react';
import { ArrowLeft, ArrowRight, ImagePlus, Star, Trash2 } from 'lucide-react';
import { MAX_FILE_UPLOAD_LABEL, validateClientUploadFiles } from '@/lib/utils/format';

export function RoomImageManager({
  images,
  onChange,
}: {
  images: string[];
  onChange: (nextImages: string[]) => void;
}) {
  const [uploading, setUploading] = useState(false);
  const [error, setError] = useState('');

  const uploadFiles = async (fileList: FileList | null) => {
    if (!fileList || fileList.length === 0) return;
    const files = Array.from(fileList);
    if (images.length + files.length > 12) {
      setError('A maximum of 12 photographs is allowed per room.');
      return;
    }

    const clientError = validateClientUploadFiles(files, { allowPdf: false });
    if (clientError) {
      setError(clientError || `Each image must be <= ${MAX_FILE_UPLOAD_LABEL}.`);
      return;
    }

    setUploading(true);
    setError('');
    try {
      const uploadedUrls: string[] = [];
      for (const file of files) {
        const fd = new FormData();
        fd.append('purpose', 'room_image');
        fd.append('file', file);
        const res = await fetch('/api/upload', { method: 'POST', body: fd });
        const json = await res.json().catch(() => ({}));
        if (!res.ok || !json.url) {
          throw new Error(json.error || `Upload failed for "${file.name}"`);
        }
        uploadedUrls.push(String(json.url));
      }
      onChange([...images, ...uploadedUrls]);
    } catch (err) {
      setError((err as Error)?.message || 'Failed to upload room photograph.');
    } finally {
      setUploading(false);
    }
  };

  const setPrimaryCover = (idx: number) => {
    if (idx <= 0 || idx >= images.length) return;
    const chosen = images[idx]!;
    onChange([chosen, ...images.filter((_, i) => i !== idx)]);
  };

  const moveImage = (idx: number, delta: -1 | 1) => {
    const nextIdx = idx + delta;
    if (nextIdx < 0 || nextIdx >= images.length) return;
    const copy = [...images];
    const tmp = copy[idx]!;
    copy[idx] = copy[nextIdx]!;
    copy[nextIdx] = tmp;
    onChange(copy);
  };

  const removeImage = (idx: number) => {
    onChange(images.filter((_, i) => i !== idx));
  };

  return (
    <div className="space-y-2.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-app)] p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <div className="text-xs font-semibold text-white">Room Photographs ({images.length}/12)</div>
          <div className="text-[10px] text-[var(--text-secondary)]">
            PNG, JPEG, or WebP up to {MAX_FILE_UPLOAD_LABEL} each. First photo is the primary booking cover image.
          </div>
        </div>
        <label className="cursor-pointer px-3 py-1.5 rounded-lg bg-sky-600 hover:bg-sky-500 text-white text-[11px] font-semibold flex items-center gap-1.5">
          <ImagePlus className="w-3.5 h-3.5" />
          {uploading ? 'Uploading...' : 'Upload Photos'}
          <input
            type="file"
            accept="image/png,image/jpeg,image/webp"
            multiple
            disabled={uploading || images.length >= 12}
            onChange={(e) => {
              void uploadFiles(e.target.files);
              e.target.value = '';
            }}
            className="hidden"
          />
        </label>
      </div>

      {error && (
        <div className="rounded-lg border border-rose-500/40 bg-rose-500/10 px-2.5 py-1.5 text-[11px] text-rose-300">
          {error}
        </div>
      )}

      {images.length > 0 && (
        <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
          {images.map((url, idx) => (
            <div
              key={`${url}-${idx}`}
              className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] overflow-hidden relative group"
            >
              <img
                src={url}
                alt={`Room photo ${idx + 1}`}
                loading="lazy"
                decoding="async"
                onError={(e) => {
                  (e.currentTarget as HTMLImageElement).src = '/images/room-suite.svg';
                }}
                className="w-full h-24 object-cover"
              />
              {idx === 0 && (
                <span className="absolute top-1 left-1 px-1.5 py-0.5 rounded bg-emerald-600/90 text-white text-[9px] font-semibold flex items-center gap-0.5">
                  <Star className="w-2.5 h-2.5" /> Cover
                </span>
              )}
              <div className="p-1 flex items-center justify-between gap-1 bg-black/50">
                <div className="flex items-center gap-1">
                  <button
                    type="button"
                    title="Move left"
                    disabled={idx === 0}
                    onClick={() => moveImage(idx, -1)}
                    className="p-1 rounded hover:bg-white/10 disabled:opacity-30"
                  >
                    <ArrowLeft className="w-3 h-3" />
                  </button>
                  <button
                    type="button"
                    title="Move right"
                    disabled={idx === images.length - 1}
                    onClick={() => moveImage(idx, 1)}
                    className="p-1 rounded hover:bg-white/10 disabled:opacity-30"
                  >
                    <ArrowRight className="w-3 h-3" />
                  </button>
                </div>
                <div className="flex items-center gap-1">
                  {idx !== 0 && (
                    <button
                      type="button"
                      title="Set as primary cover"
                      onClick={() => setPrimaryCover(idx)}
                      className="px-1.5 py-0.5 rounded bg-sky-500/20 text-sky-300 text-[9px] font-semibold"
                    >
                      Cover
                    </button>
                  )}
                  <button
                    type="button"
                    title="Remove photo"
                    onClick={() => removeImage(idx)}
                    className="p-1 rounded text-rose-400 hover:bg-rose-500/20"
                  >
                    <Trash2 className="w-3 h-3" />
                  </button>
                </div>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
