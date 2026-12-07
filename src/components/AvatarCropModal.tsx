/**
 * Interactive Circular Avatar Cropper Modal
 *
 * Allows users to pan (drag) and zoom (slider, +/- buttons, mouse wheel, or two-finger pinch)
 * an uploaded photo within a circular aperture, then exports a crisp 1:1 cropped JPEG File.
 */

import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Check, Minus, Plus, RotateCcw, X } from 'lucide-react';

interface AvatarCropModalProps {
  file: File;
  onCancel: () => void;
  onConfirm: (croppedFile: File) => void;
}

const STAGE_SIZE = 280;
const CROP_DIAMETER = 232;
const MIN_ZOOM = 1;
const MAX_ZOOM = 3.5;

function clamp(val: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, val));
}

export const AvatarCropModal: React.FC<AvatarCropModalProps> = ({
  file,
  onCancel,
  onConfirm,
}) => {
  const [objectUrl, setObjectUrl] = useState<string>('');
  const [naturalSize, setNaturalSize] = useState<{ w: number; h: number } | null>(null);
  const [zoom, setZoom] = useState<number>(1);
  const [offset, setOffset] = useState<{ x: number; y: number }>({ x: 0, y: 0 });
  const [isDragging, setIsDragging] = useState<boolean>(false);
  const [exporting, setExporting] = useState<boolean>(false);
  const [loadError, setLoadError] = useState<string | null>(null);

  const imgRef = useRef<HTMLImageElement | null>(null);
  const activePointersRef = useRef<Map<number, { x: number; y: number }>>(new Map());
  const dragOriginRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    origOffsetX: number;
    origOffsetY: number;
  } | null>(null);
  const pinchOriginRef = useRef<{
    distance: number;
    startZoom: number;
  } | null>(null);

  useEffect(() => {
    const url = URL.createObjectURL(file);
    setObjectUrl(url);
    setNaturalSize(null);
    setZoom(1);
    setOffset({ x: 0, y: 0 });
    setLoadError(null);
    return () => {
      URL.revokeObjectURL(url);
    };
  }, [file]);

  const baseScale = naturalSize
    ? CROP_DIAMETER / Math.min(naturalSize.w, naturalSize.h)
    : 1;

  const clampOffsetForZoom = useCallback(
    (rawX: number, rawY: number, targetZoom: number) => {
      if (!naturalSize) return { x: 0, y: 0 };
      const scale = (CROP_DIAMETER / Math.min(naturalSize.w, naturalSize.h)) * targetZoom;
      const dispW = naturalSize.w * scale;
      const dispH = naturalSize.h * scale;
      const maxX = Math.max(0, (dispW - CROP_DIAMETER) / 2);
      const maxY = Math.max(0, (dispH - CROP_DIAMETER) / 2);
      return {
        x: clamp(rawX, -maxX, maxX),
        y: clamp(rawY, -maxY, maxY),
      };
    },
    [naturalSize]
  );

  const applyZoom = useCallback(
    (nextZoomRaw: number) => {
      const nextZoom = clamp(Number(nextZoomRaw.toFixed(3)), MIN_ZOOM, MAX_ZOOM);
      setZoom((prevZoom) => {
        const ratio = prevZoom > 0 ? nextZoom / prevZoom : 1;
        setOffset((prevOff) =>
          clampOffsetForZoom(prevOff.x * ratio, prevOff.y * ratio, nextZoom)
        );
        return nextZoom;
      });
    },
    [clampOffsetForZoom]
  );

  const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!naturalSize || exporting) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    activePointersRef.current.set(e.pointerId, { x: e.clientX, y: e.clientY });

    if (activePointersRef.current.size === 1) {
      setIsDragging(true);
      dragOriginRef.current = {
        pointerId: e.pointerId,
        startX: e.clientX,
        startY: e.clientY,
        origOffsetX: offset.x,
        origOffsetY: offset.y,
      };
      pinchOriginRef.current = null;
    } else if (activePointersRef.current.size === 2) {
      const pts = Array.from(activePointersRef.current.values()) as Array<{
        x: number;
        y: number;
      }>;
      const dist = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y);
      pinchOriginRef.current = {
        distance: Math.max(10, dist),
        startZoom: zoom,
      };
      dragOriginRef.current = null;
    }
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!activePointersRef.current.has(e.pointerId)) return;
    activePointersRef.current.set(e.pointerId, { x: e.clientX, y: e.clientY });

    if (activePointersRef.current.size === 2 && pinchOriginRef.current) {
      const pts = Array.from(activePointersRef.current.values()) as Array<{
        x: number;
        y: number;
      }>;
      const dist = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y);
      const scaleRatio = dist / pinchOriginRef.current.distance;
      applyZoom(pinchOriginRef.current.startZoom * scaleRatio);
      return;
    }

    if (
      activePointersRef.current.size === 1 &&
      dragOriginRef.current &&
      dragOriginRef.current.pointerId === e.pointerId
    ) {
      const dx = e.clientX - dragOriginRef.current.startX;
      const dy = e.clientY - dragOriginRef.current.startY;
      setOffset(
        clampOffsetForZoom(
          dragOriginRef.current.origOffsetX + dx,
          dragOriginRef.current.origOffsetY + dy,
          zoom
        )
      );
    }
  };

  const handlePointerUpOrCancel = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
    activePointersRef.current.delete(e.pointerId);
    if (activePointersRef.current.size < 2) {
      pinchOriginRef.current = null;
    }
    if (activePointersRef.current.size === 0) {
      setIsDragging(false);
      dragOriginRef.current = null;
    }
  };

  const handleWheel = (e: React.WheelEvent<HTMLDivElement>) => {
    if (!naturalSize || exporting) return;
    e.preventDefault();
    const delta = -e.deltaY * 0.002;
    applyZoom(zoom + delta);
  };

  const handleReset = () => {
    setZoom(1);
    setOffset({ x: 0, y: 0 });
  };

  const handleConfirmCrop = async () => {
    const imgEl = imgRef.current;
    if (!imgEl || !naturalSize || exporting) return;
    setExporting(true);
    try {
      const totalScale = baseScale * zoom;
      const cropSizeSrc = CROP_DIAMETER / totalScale;
      const centerSrcX = naturalSize.w / 2 - offset.x / totalScale;
      const centerSrcY = naturalSize.h / 2 - offset.y / totalScale;
      const sx = clamp(centerSrcX - cropSizeSrc / 2, 0, Math.max(0, naturalSize.w - cropSizeSrc));
      const sy = clamp(centerSrcY - cropSizeSrc / 2, 0, Math.max(0, naturalSize.h - cropSizeSrc));

      const outSize = 512;
      const canvas = document.createElement('canvas');
      canvas.width = outSize;
      canvas.height = outSize;
      const ctx = canvas.getContext('2d');
      if (!ctx) {
        throw new Error('浏览器 Canvas 不可用，无法裁切头像');
      }
      ctx.fillStyle = '#FFFFFF';
      ctx.fillRect(0, 0, outSize, outSize);
      ctx.drawImage(imgEl, sx, sy, cropSizeSrc, cropSizeSrc, 0, 0, outSize, outSize);

      const croppedBlob = await new Promise<Blob>((resolve, reject) => {
        canvas.toBlob(
          (b) => (b ? resolve(b) : reject(new Error('裁切图片导出失败'))),
          'image/jpeg',
          0.92
        );
      });

      const croppedFile = new File([croppedBlob], `avatar_crop_${Date.now()}.jpg`, {
        type: 'image/jpeg',
      });
      onConfirm(croppedFile);
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : '裁切失败，请重试');
      setExporting(false);
    }
  };

  const displayW = naturalSize ? naturalSize.w * baseScale * zoom : 0;
  const displayH = naturalSize ? naturalSize.h * baseScale * zoom : 0;
  const maskCenter = STAGE_SIZE / 2;
  const maskRadius = CROP_DIAMETER / 2;

  return (
    <div
      className="fixed inset-0 z-[70] flex items-end sm:items-center justify-center bg-slate-950/75 backdrop-blur-xs p-0 sm:p-4"
      role="dialog"
      aria-modal="true"
      aria-label="裁切圆形头像"
    >
      <div className="w-full max-w-md bg-white dark:bg-slate-900 rounded-t-3xl sm:rounded-3xl shadow-2xl border border-slate-200/80 dark:border-slate-800 p-5 space-y-4">
        {/* Header */}
        <div className="flex items-center justify-between">
          <div>
            <h3 className="text-base font-bold text-slate-950 dark:text-white">
              裁切圆形头像
            </h3>
            <p className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
              拖动图片调整位置，缩放选取圆形区域
            </p>
          </div>
          <button
            type="button"
            onClick={onCancel}
            disabled={exporting}
            aria-label="取消裁切"
            className="min-w-[44px] min-h-[44px] -mr-2 rounded-full flex items-center justify-center text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Interactive Circular Crop Stage */}
        <div className="flex flex-col items-center">
          <div
            onPointerDown={handlePointerDown}
            onPointerMove={handlePointerMove}
            onPointerUp={handlePointerUpOrCancel}
            onPointerCancel={handlePointerUpOrCancel}
            onWheel={handleWheel}
            style={{ width: STAGE_SIZE, height: STAGE_SIZE }}
            className={`relative rounded-2xl overflow-hidden bg-slate-950 select-none touch-none ${
              isDragging ? 'cursor-grabbing' : 'cursor-grab'
            }`}
          >
            {objectUrl && (
              <img
                ref={imgRef}
                src={objectUrl}
                alt="待裁切头像"
                draggable={false}
                onLoad={(e) => {
                  const el = e.currentTarget;
                  if (el.naturalWidth > 0 && el.naturalHeight > 0) {
                    setNaturalSize({ w: el.naturalWidth, h: el.naturalHeight });
                    setLoadError(null);
                  }
                }}
                onError={() => {
                  setLoadError('无法读取所选图片，请更换有效的 JPG、PNG 或 WebP 图片');
                }}
                style={
                  naturalSize
                    ? {
                        width: `${displayW}px`,
                        height: `${displayH}px`,
                        left: `${maskCenter - displayW / 2 + offset.x}px`,
                        top: `${maskCenter - displayH / 2 + offset.y}px`,
                      }
                    : { opacity: 0 }
                }
                className="absolute max-w-none pointer-events-none select-none"
              />
            )}

            {/* Circular Vignette Mask + Guide Ring */}
            <svg
              viewBox={`0 0 ${STAGE_SIZE} ${STAGE_SIZE}`}
              width={STAGE_SIZE}
              height={STAGE_SIZE}
              className="absolute inset-0 pointer-events-none"
              aria-hidden="true"
            >
              <path
                d={`M0 0 H${STAGE_SIZE} V${STAGE_SIZE} H0 Z M${maskCenter} ${
                  maskCenter - maskRadius
                } a${maskRadius} ${maskRadius} 0 1 0 0 ${CROP_DIAMETER} a${maskRadius} ${maskRadius} 0 1 0 0 -${CROP_DIAMETER} Z`}
                fill="rgba(2, 6, 23, 0.64)"
                fillRule="evenodd"
              />
              {isDragging && (
                <g stroke="rgba(255,255,255,0.32)" strokeWidth="1" strokeDasharray="3 3">
                  <line
                    x1={maskCenter - maskRadius}
                    y1={maskCenter}
                    x2={maskCenter + maskRadius}
                    y2={maskCenter}
                  />
                  <line
                    x1={maskCenter}
                    y1={maskCenter - maskRadius}
                    x2={maskCenter}
                    y2={maskCenter + maskRadius}
                  />
                </g>
              )}
              <circle
                cx={maskCenter}
                cy={maskCenter}
                r={maskRadius}
                fill="none"
                stroke="rgba(255, 255, 255, 0.92)"
                strokeWidth="1.75"
              />
            </svg>
          </div>
        </div>

        {/* Zoom Controls */}
        <div className="space-y-2">
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => applyZoom(zoom - 0.15)}
              disabled={!naturalSize || zoom <= MIN_ZOOM || exporting}
              aria-label="缩小"
              className="min-w-[44px] min-h-[44px] rounded-xl bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-200 flex items-center justify-center disabled:opacity-40 cursor-pointer shrink-0"
            >
              <Minus className="w-4 h-4" />
            </button>

            <input
              type="range"
              min={MIN_ZOOM}
              max={MAX_ZOOM}
              step={0.02}
              value={zoom}
              disabled={!naturalSize || exporting}
              onChange={(e) => applyZoom(Number(e.target.value))}
              aria-label="缩放比例"
              className="flex-1 h-2 bg-slate-200 dark:bg-slate-700 rounded-lg appearance-none cursor-pointer accent-[#FF6B2C]"
            />

            <button
              type="button"
              onClick={() => applyZoom(zoom + 0.15)}
              disabled={!naturalSize || zoom >= MAX_ZOOM || exporting}
              aria-label="放大"
              className="min-w-[44px] min-h-[44px] rounded-xl bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-200 flex items-center justify-center disabled:opacity-40 cursor-pointer shrink-0"
            >
              <Plus className="w-4 h-4" />
            </button>

            <button
              type="button"
              onClick={handleReset}
              disabled={!naturalSize || exporting}
              aria-label="重置位置和缩放"
              className="min-w-[44px] min-h-[44px] px-2.5 rounded-xl border border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800 text-slate-600 dark:text-slate-300 flex items-center justify-center gap-1 text-xs font-semibold cursor-pointer shrink-0 whitespace-nowrap"
            >
              <RotateCcw className="w-3.5 h-3.5" />
              <span>重置</span>
            </button>
          </div>
          <div className="text-center text-xs text-slate-500 dark:text-slate-400 font-mono tabular-nums">
            缩放 {Math.round(zoom * 100)}%
          </div>
        </div>

        {loadError && (
          <div className="px-3 py-2 rounded-xl bg-red-50 dark:bg-red-950/40 border border-red-200 dark:border-red-800 text-xs text-red-700 dark:text-red-300 font-semibold">
            {loadError}
          </div>
        )}

        {/* Action Buttons */}
        <div className="flex items-center justify-end gap-2.5 pt-1">
          <button
            type="button"
            onClick={onCancel}
            disabled={exporting}
            className="min-h-[44px] px-5 py-2.5 rounded-xl text-xs font-semibold text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 cursor-pointer whitespace-nowrap"
          >
            取消
          </button>
          <button
            type="button"
            onClick={handleConfirmCrop}
            disabled={!naturalSize || exporting || Boolean(loadError)}
            className="min-h-[44px] px-5 py-2.5 rounded-xl bg-[#FF6B2C] hover:bg-[#E85A1E] text-white text-xs font-bold flex items-center gap-1.5 cursor-pointer disabled:opacity-50 whitespace-nowrap"
          >
            <Check className="w-4 h-4" />
            <span>{exporting ? '裁切上传中...' : '确认裁切'}</span>
          </button>
        </div>
      </div>
    </div>
  );
};
